import test from "node:test";
import assert from "node:assert/strict";
import {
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
  const nowMs = Date.parse("2026-12-12T17:15:00+05:30");
  let state = createInitialLifecycleState(makeBus(), nowMs);
  assert.equal(state.phase, "LIVE");

  state = reduceBusLifecycle(state, { kind: "empty_response", nowMs: nowMs + 5000 });
  assert.equal(state.phase, "LIVE");
  assert.equal(state.reconnecting, true);
  assert.ok(state.bus !== null);

  state = reduceBusLifecycle(state, { kind: "error", nowMs: nowMs + 10000 });
  assert.equal(state.phase, "LIVE");
  assert.equal(state.reconnecting, true);
});

test("missing 3 consecutive polls transitions LIVE -> SIGNAL_LOST, then bus return -> LIVE", () => {
  const nowMs = Date.parse("2026-12-12T17:15:00+05:30");
  let state = createInitialLifecycleState(makeBus(), nowMs);

  state = reduceBusLifecycle(state, { kind: "missing", nowMs: nowMs + 5000 });
  assert.equal(state.phase, "LIVE");
  state = reduceBusLifecycle(state, { kind: "missing", nowMs: nowMs + 10000 });
  assert.equal(state.phase, "LIVE");
  state = reduceBusLifecycle(state, { kind: "missing", nowMs: nowMs + 15000 });
  assert.equal(state.phase, "SIGNAL_LOST");
  assert.ok(state.bus !== null);

  // Bus returns with fresh telemetry -> instant LIVE recovery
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

test("explicit trip completion ends trip", () => {
  const nowMs = Date.parse("2026-12-12T17:32:00+05:30");
  let state = createInitialLifecycleState(makeBus(), nowMs);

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
  // 11:45:00Z UTC == 17:15:00+05:30 IST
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
    nowMs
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
