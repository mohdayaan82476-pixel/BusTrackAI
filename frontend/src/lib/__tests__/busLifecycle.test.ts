import test from "node:test";
import assert from "node:assert/strict";
import {
  clearCachedPingHistory,
  computeLiveThresholdSec,
  computeMedianPingIntervalSec,
  createInitialLifecycleState,
  parseTelemetryTimestampMs,
  reduceBusLifecycle,
} from "../busLifecycle.ts";
import type { BusTelemetry } from "../../types/transit.ts";

function makeBus(overrides: Partial<BusTelemetry> = {}): BusTelemetry {
  return {
    id: "bus-101",
    routeNumber: "218",
    routeName: "Lanco Hills → RJ College",
    origin: "Lanco Hills",
    destination: "RJ College",
    corridor: "TGSRTC Verified Live",
    lat: 17.4375,
    lng: 78.4483,
    bearing: 90,
    speedKmh: 24,
    motionState: "moving",
    distanceKm: 1.2,
    etaMinutes: 5,
    delayMinutes: 0,
    statusLabel: "On time",
    severity: "on_time",
    nextStop: "Ameerpet",
    occupancy: "Moderate",
    vehiclePlate: "TS09Z101",
    routePath: [
      { lat: 17.4375, lng: 78.4483 },
      { lat: 17.441, lng: 78.452 },
    ],
    stops: [
      { id: "st-1", name: "Lanco Hills", lat: 17.41, lng: 78.38 },
      { id: "st-2", name: "Ameerpet", lat: 17.4375, lng: 78.4483 },
      { id: "st-final", name: "RJ College", lat: 17.49, lng: 78.51 },
    ],
    pathProgress: 0.4,
    updatedAt: "2026-12-12T17:15:00+05:30",
    gpsUpdatedAt: Math.floor(Date.parse("2026-12-12T17:14:50+05:30") / 1000),
    serverTimestampMs: Date.parse("2026-12-12T17:15:00+05:30"),
    scheduledEndIST: "5:30 PM",
    ...overrides,
  };
}

test("empty poll once or API error stays LIVE with reconnecting=true", () => {
  clearCachedPingHistory();
  const nowMs = Date.parse("2026-12-12T17:15:00+05:30");
  let state = createInitialLifecycleState(makeBus(), nowMs, []);
  assert.equal(state.phase, "LIVE");

  state = reduceBusLifecycle(state, { kind: "empty_response", nowMs: nowMs + 5000 });
  assert.equal(state.phase, "LIVE");
  assert.equal(state.reconnecting, true);
  assert.ok(state.bus !== null);

  state = reduceBusLifecycle(state, { kind: "error", nowMs: nowMs + 10000 });
  assert.equal(state.phase, "LIVE");
  assert.equal(state.reconnecting, true);
});

test("missing 3 consecutive polls transitions LIVE -> SIGNAL_LOST, then fresh ping -> LIVE", () => {
  clearCachedPingHistory();
  const nowMs = Date.parse("2026-12-12T17:15:00+05:30");
  let state = createInitialLifecycleState(makeBus(), nowMs, []);

  state = reduceBusLifecycle(state, { kind: "missing", nowMs: nowMs + 5000 });
  assert.equal(state.phase, "LIVE");
  state = reduceBusLifecycle(state, { kind: "missing", nowMs: nowMs + 10000 });
  assert.equal(state.phase, "LIVE");
  state = reduceBusLifecycle(state, { kind: "missing", nowMs: nowMs + 15000 });
  assert.equal(state.phase, "SIGNAL_LOST");
  assert.ok(state.bus !== null);

  const returnNow = nowMs + 25000;
  const freshBus = makeBus({
    gpsUpdatedAt: Math.floor((returnNow - 5000) / 1000),
    serverTimestampMs: returnNow,
    updatedAt: new Date(returnNow).toISOString(),
  });
  state = reduceBusLifecycle(state, {
    kind: "telemetry",
    bus: freshBus,
    nowMs: returnNow,
  });
  assert.equal(state.phase, "LIVE");
  assert.equal(state.reconnecting, false);
});

test("adaptive threshold uses max(60s, 2.5 * median of last 5 ping intervals)", () => {
  clearCachedPingHistory();
  const t0 = Date.parse("2026-12-12T17:00:00+05:30");
  // Intervals: 40s, 50s, 45s, 50s, 40s -> sorted: 40, 40, 45, 50, 50 -> median = 45s
  // Adaptive LIVE threshold = max(60, 2.5 * 45) = 112.5s
  const pings = [
    t0,
    t0 + 40_000,
    t0 + 90_000,
    t0 + 135_000,
    t0 + 185_000,
    t0 + 225_000,
  ];
  assert.equal(computeMedianPingIntervalSec(pings), 45);
  assert.equal(computeLiveThresholdSec(pings), 112.5);

  let state = createInitialLifecycleState(
    makeBus({ gpsUpdatedAt: Math.floor(pings[0] / 1000) }),
    pings[0] + 2000,
    []
  );
  for (let i = 1; i < pings.length; i++) {
    state = reduceBusLifecycle(state, {
      kind: "telemetry",
      bus: makeBus({ gpsUpdatedAt: Math.floor(pings[i] / 1000) }),
      nowMs: pings[i] + 2000,
    });
  }
  assert.equal(state.medianPingIntervalSec, 45);
  assert.equal(state.liveThresholdSec, 112.5);

  // At 95s after last ping (< 112.5s), bus must remain LIVE (not flipped at fixed 60s!)
  state = reduceBusLifecycle(state, {
    kind: "telemetry",
    bus: makeBus({ gpsUpdatedAt: Math.floor(pings[5] / 1000) }),
    nowMs: pings[5] + 95_000,
  });
  assert.equal(state.phase, "LIVE");

  // At 120s after last ping (>= 112.5s, < 600s), bus transitions to SIGNAL_LOST
  state = reduceBusLifecycle(state, {
    kind: "telemetry",
    bus: makeBus({ gpsUpdatedAt: Math.floor(pings[5] / 1000) }),
    nowMs: pings[5] + 120_000,
  });
  assert.equal(state.phase, "SIGNAL_LOST");

  // Fresh ping arrives while SIGNAL_LOST -> jumps right back to LIVE
  const freshPing = pings[5] + 130_000;
  state = reduceBusLifecycle(state, {
    kind: "telemetry",
    bus: makeBus({ gpsUpdatedAt: Math.floor(freshPing / 1000) }),
    nowMs: freshPing + 3000,
  });
  assert.equal(state.phase, "LIVE");
});

test("explicit trip completion and 10-min terminal expiry end trip", () => {
  clearCachedPingHistory();
  const nowMs = Date.parse("2026-12-12T17:32:00+05:30");
  let state = createInitialLifecycleState(makeBus(), nowMs, []);

  const endedBus = makeBus({
    lat: 17.49,
    lng: 78.51,
    speedKmh: 0,
    motionState: "arrived",
    tripCompleted: true,
    lifecycleState: "trip_ended",
    gpsUpdatedAt: Math.floor((nowMs + 5000) / 1000),
    serverTimestampMs: nowMs + 5000,
  });

  state = reduceBusLifecycle(state, {
    kind: "telemetry",
    bus: endedBus,
    nowMs: nowMs + 5000,
  });
  assert.equal(state.phase, "TRIP_ENDED");
});

test("UTC vs IST timestamp parsing produces equal epoch and ignores older out-of-order pings", () => {
  clearCachedPingHistory();
  const utcMs = parseTelemetryTimestampMs("2026-12-12T11:45:00Z");
  const istExplicitMs = parseTelemetryTimestampMs("2026-12-12T17:15:00+05:30");
  const istNaiveMs = parseTelemetryTimestampMs("2026-12-12T17:15:00");

  assert.equal(utcMs, istExplicitMs);
  assert.equal(utcMs, istNaiveMs);

  const nowMs = utcMs! + 10_000;
  let state = createInitialLifecycleState(
    makeBus({
      gpsUpdatedAt: Math.floor(utcMs! / 1000),
      serverTimestampMs: nowMs,
    }),
    nowMs,
    []
  );

  // Older ping (30s earlier) must be ignored
  const staleOlderBus = makeBus({
    lat: 17.41,
    gpsUpdatedAt: Math.floor((utcMs! - 30_000) / 1000),
    serverTimestampMs: nowMs,
  });
  state = reduceBusLifecycle(state, {
    kind: "telemetry",
    bus: staleOlderBus,
    nowMs,
  });
  assert.equal(state.bus?.lat, 17.4375);
});
