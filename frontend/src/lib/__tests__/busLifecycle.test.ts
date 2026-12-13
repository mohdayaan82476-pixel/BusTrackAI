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
    actualDelayMins: 0,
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
    serviceStatus: "live",
    tripMatchMethod: "exact_trip_id",
    isOutOfService: false,
    isParked: false,
    fleetMedianPingIntervalSec: 150,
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

test("3-minute-old ping stays LIVE; transitions to SIGNAL_LOST only past max(300s, 2.5*median)", () => {
  clearCachedPingHistory();
  const pingTimeMs = Date.parse("2026-12-12T17:15:00+05:30");
  const pingSec = Math.floor(pingTimeMs / 1000);

  // Only 1 ping available -> uses fleet median (150s) -> threshold = max(300, 375) = 375s
  const bus = makeBus({
    gpsUpdatedAt: pingSec,
    fleetMedianPingIntervalSec: 150,
    pingTimestampsSec: [pingSec],
  });

  // 3 minutes (180s) old must stay LIVE
  let state = createInitialLifecycleState(bus, pingTimeMs + 180_000, []);
  assert.equal(state.liveThresholdSec, 375);
  assert.equal(state.phase, "LIVE");

  // Even at 5.5 minutes (330s < 375s) stays LIVE
  state = reduceBusLifecycle(state, {
    kind: "telemetry",
    bus,
    nowMs: pingTimeMs + 330_000,
  });
  assert.equal(state.phase, "LIVE");

  // At 380s (>= 375s) transitions to SIGNAL_LOST
  state = reduceBusLifecycle(state, {
    kind: "telemetry",
    bus,
    nowMs: pingTimeMs + 380_000,
  });
  assert.equal(state.phase, "SIGNAL_LOST");

  // Fresh ping arrives while SIGNAL_LOST -> jumps right back to LIVE
  const freshPingMs = pingTimeMs + 390_000;
  state = reduceBusLifecycle(state, {
    kind: "telemetry",
    bus: makeBus({
      gpsUpdatedAt: Math.floor(freshPingMs / 1000),
      fleetMedianPingIntervalSec: 150,
    }),
    nowMs: freshPingMs + 5_000,
  });
  assert.equal(state.phase, "LIVE");
  assert.equal(state.reconnecting, false);
});

test("adaptive threshold enforces 300s minimum floor even for fast-pinging buses and uses 2.5x median for slower buses", () => {
  clearCachedPingHistory();
  const t0 = Date.parse("2026-12-12T17:00:00+05:30");

  // Fast bus: 45s median -> max(300, 112.5) = 300s (never signal_lost under 5 min)
  const fastPings = [
    t0,
    t0 + 40_000,
    t0 + 90_000,
    t0 + 135_000,
    t0 + 185_000,
    t0 + 225_000,
  ];
  assert.equal(computeMedianPingIntervalSec(fastPings), 45);
  assert.equal(computeLiveThresholdSec(fastPings, 150), 300);

  // Slow bus: 180s median -> max(300, 450) = 450s
  const slowPings = [t0, t0 + 180_000, t0 + 360_000, t0 + 540_000];
  assert.equal(computeMedianPingIntervalSec(slowPings), 180);
  assert.equal(computeLiveThresholdSec(slowPings, 150), 450);

  // Bus with < 3 pings falls back to fleet median (160s -> 400s)
  assert.equal(computeMedianPingIntervalSec([t0, t0 + 60_000]), null);
  assert.equal(computeLiveThresholdSec([t0, t0 + 60_000], 160), 400);
});

test("out-of-service and parked states resolve to NOT_IN_SERVICE and PARKED phases", () => {
  clearCachedPingHistory();
  const nowMs = Date.parse("2026-12-12T23:24:00+05:30");

  const stale3k = makeBus({
    routeNumber: "3K",
    serviceStatus: "not_in_service",
    isOutOfService: true,
    isParked: true,
    gpsUpdatedAt: Math.floor((nowMs - 180_000) / 1000),
    scheduledEndIST: null,
    actualDelayMins: null,
    etaMinutes: null,
    nextStop: "",
  });
  const staleState = createInitialLifecycleState(stale3k, nowMs, []);
  assert.equal(staleState.phase, "NOT_IN_SERVICE");

  const parkedBus = makeBus({
    speedKmh: 0,
    serviceStatus: "parked",
    isParked: true,
    isOutOfService: false,
    gpsUpdatedAt: Math.floor((nowMs - 60_000) / 1000),
    etaMinutes: null,
    nextStop: "",
  });
  const parkedState = createInitialLifecycleState(parkedBus, nowMs, []);
  assert.equal(parkedState.phase, "PARKED");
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
