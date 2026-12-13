import test from "node:test";
import assert from "node:assert/strict";
import {
  applyBusHysteresis,
  createEmptyBreakdownBuckets,
  detectStationaryClusters,
  evaluateStrictGpsOnlyMoving,
  recordBreakdownEntry,
  selectTripUpdatesWithFallback,
  shouldAcceptClientDrop,
  TRIP_UPDATES_MAX_STALE_MS,
  validateIncomingSnapshot,
  type HysteresisEntry,
} from "../snapshotStability.ts";
import type { BusTelemetry } from "../../types/transit.ts";

function makeTestBus(id: string, gpsUpdatedAt = 1_700_000_000): BusTelemetry {
  return {
    id,
    routeNumber: "218",
    routeName: "Patancheru → Koti",
    origin: "Patancheru",
    destination: "Koti",
    corridor: "NH-65",
    lat: 17.44,
    lng: 78.38,
    bearing: 90,
    speedKmh: 28,
    distanceKm: 2.1,
    etaMinutes: null,
    delayMinutes: 0,
    statusLabel: "Moving (GPS only)",
    severity: "on_time",
    nextStop: "",
    occupancy: "Moderate",
    vehiclePlate: id,
    routePath: [],
    stops: [],
    pathProgress: 0,
    updatedAt: new Date(gpsUpdatedAt * 1000).toISOString(),
    gpsUpdatedAt,
    gpsAgeSeconds: 10,
    scheduleUnavailable: true,
    verificationCategory: "moving_gps_only",
    missedPollCount: 0,
  };
}

test("1) trip_updates timing out reuses last good trip_updates up to 5 min and never wipes within TTL", () => {
  const cachedTu = new Map<string, { delaySec: number }>([
    ["trip-101", { delaySec: 120 }],
  ]);
  const lastFetchedAt = 1_000_000;

  const withinWindow = selectTripUpdatesWithFallback({
    freshTripUpdates: null,
    lastGoodTripUpdates: cachedTu,
    lastGoodFetchedAtMs: lastFetchedAt,
    nowMs: lastFetchedAt + 2 * 60_000,
  });
  assert.equal(withinWindow.usedFallback, true);
  assert.equal(withinWindow.expired, false);
  assert.equal(withinWindow.tripUpdates.get("trip-101")?.delaySec, 120);

  const pastWindow = selectTripUpdatesWithFallback({
    freshTripUpdates: null,
    lastGoodTripUpdates: cachedTu,
    lastGoodFetchedAtMs: lastFetchedAt,
    nowMs: lastFetchedAt + TRIP_UPDATES_MAX_STALE_MS + 1000,
  });
  assert.equal(pastWindow.usedFallback, false);
  assert.equal(pastWindow.expired, true);
  assert.equal(pastWindow.tripUpdates.size, 0);
});

test("2) Partial upstream response of 5 vehicles vs 100 previous is rejected by snapshot validator", () => {
  const verdict = validateIncomingSnapshot({
    httpStatus: 200,
    rawVehicleCount: 5,
    hyderabadVehicleCount: 3,
    feedHeaderTimestampSec: 1_700_000_020,
    prevRawVehicleCount: 100,
    prevHyderabadVehicleCount: 60,
    prevFeedHeaderTimestampSec: 1_700_000_010,
  });
  assert.equal(verdict.valid, false);
  assert.match(verdict.reason ?? "", /partial_raw_drop/);

  const okVerdict = validateIncomingSnapshot({
    httpStatus: 200,
    rawVehicleCount: 95,
    hyderabadVehicleCount: 58,
    feedHeaderTimestampSec: 1_700_000_020,
    prevRawVehicleCount: 100,
    prevHyderabadVehicleCount: 60,
    prevFeedHeaderTimestampSec: 1_700_000_010,
  });
  assert.equal(okVerdict.valid, true);
  assert.equal(okVerdict.reason, null);
});

test("3) Out-of-order feed header timestamp is rejected so stale upstream snapshots cannot overwrite", () => {
  const verdict = validateIncomingSnapshot({
    httpStatus: 200,
    rawVehicleCount: 100,
    hyderabadVehicleCount: 60,
    feedHeaderTimestampSec: 1_700_000_005,
    prevRawVehicleCount: 100,
    prevHyderabadVehicleCount: 60,
    prevFeedHeaderTimestampSec: 1_700_000_020,
  });
  assert.equal(verdict.valid, false);
  assert.match(verdict.reason ?? "", /stale_header_timestamp/);
});

test("4) Hysteresis: bus missing for 1 or 2 polls stays in the active list", () => {
  const nowUnix = 1_700_000_100;
  const busA = makeTestBus("TS09Z0001", nowUnix - 20);
  const busB = makeTestBus("TS09Z0002", nowUnix - 25);

  const prev = new Map<string, HysteresisEntry>([
    [busA.id, { bus: busA, missedPolls: 0 }],
    [busB.id, { bus: busB, missedPolls: 0 }],
  ]);

  const poll1 = applyBusHysteresis({
    previous: prev,
    incoming: [busA],
    nowUnix: nowUnix + 10,
  });
  assert.equal(poll1.buses.length, 2);
  assert.equal(poll1.buses.find((b) => b.id === busB.id)?.missedPollCount, 1);

  const poll2 = applyBusHysteresis({
    previous: poll1.nextMap,
    incoming: [busA],
    nowUnix: nowUnix + 20,
  });
  assert.equal(poll2.buses.length, 2);
  assert.equal(poll2.buses.find((b) => b.id === busB.id)?.missedPollCount, 2);
});

test("5) Hysteresis: bus missing for 3 consecutive polls is removed on the 3rd missed poll", () => {
  const nowUnix = 1_700_000_100;
  const busA = makeTestBus("TS09Z0001", nowUnix - 20);
  const busB = makeTestBus("TS09Z0002", nowUnix - 25);

  let state = new Map<string, HysteresisEntry>([
    [busA.id, { bus: busA, missedPolls: 0 }],
    [busB.id, { bus: busB, missedPolls: 0 }],
  ]);

  state = applyBusHysteresis({ previous: state, incoming: [busA], nowUnix: nowUnix + 10 }).nextMap;
  state = applyBusHysteresis({ previous: state, incoming: [busA], nowUnix: nowUnix + 20 }).nextMap;
  const poll3 = applyBusHysteresis({ previous: state, incoming: [busA], nowUnix: nowUnix + 30 });
  assert.equal(poll3.nextMap.has(busB.id), false);
  assert.equal(poll3.buses.length, 1);
});

test("6) Client completeness guard ignores single < 50% drop and accepts only after 2 consecutive low polls", () => {
  const firstDrop = shouldAcceptClientDrop({
    previousCount: 24,
    incomingCount: 2,
    pendingLowCountConfirmed: false,
  });
  assert.equal(firstDrop.accept, false);
  assert.equal(firstDrop.nextPendingLowCount, true);

  const secondDrop = shouldAcceptClientDrop({
    previousCount: 24,
    incomingCount: 2,
    pendingLowCountConfirmed: firstDrop.nextPendingLowCount,
  });
  assert.equal(secondDrop.accept, true);
  assert.equal(secondDrop.nextPendingLowCount, false);
});

test("7) Strict GPS-only Moving rule rejects single speed reading / <5m span / <=250m disp / stationary cluster, accepts verified >250m over >=5m", () => {
  // Single ping with high speed (35 km/h) -> MUST be rejected (no speed shortcut!)
  const singlePingFast = evaluateStrictGpsOnlyMoving({
    gpsAgeSeconds: 20,
    busMedianPingIntervalSec: null,
    speedKmh: 35,
    inStationaryCluster: false,
    pings: [{ tsUnix: 1000, lat: 17.385, lng: 78.4867, speedKmh: 35 }],
  });
  assert.equal(singlePingFast.isStrictMoving, false);
  assert.match(singlePingFast.reason, /<5m required/);

  // 6-minute span, moved ~450m, ping age 45s < 2.5 * 60s (150s), outside cluster -> ACCEPTED
  const verifiedMoving = evaluateStrictGpsOnlyMoving({
    gpsAgeSeconds: 45,
    busMedianPingIntervalSec: 60,
    speedKmh: 22,
    inStationaryCluster: false,
    pings: [
      { tsUnix: 1000, lat: 17.385, lng: 78.4867, speedKmh: 20 },
      { tsUnix: 1180, lat: 17.387, lng: 78.4875, speedKmh: 24 },
      { tsUnix: 1360, lat: 17.389, lng: 78.4883, speedKmh: 22 },
    ],
  });
  assert.equal(verifiedMoving.isStrictMoving, true);
  assert.ok((verifiedMoving.displacement10mMeters ?? 0) > 250);

  // Same 6-min verified motion, but ping age 160s >= 2.5 * 60s -> REJECTED
  const staleAge = evaluateStrictGpsOnlyMoving({
    gpsAgeSeconds: 160,
    busMedianPingIntervalSec: 60,
    speedKmh: 22,
    inStationaryCluster: false,
    pings: [
      { tsUnix: 1000, lat: 17.385, lng: 78.4867, speedKmh: 20 },
      { tsUnix: 1180, lat: 17.387, lng: 78.4875, speedKmh: 24 },
      { tsUnix: 1360, lat: 17.389, lng: 78.4883, speedKmh: 22 },
    ],
  });
  assert.equal(staleAge.isStrictMoving, false);
  assert.match(staleAge.reason, /2\.5x median/);

  // Same 6-min motion, but inside a stationary depot cluster -> REJECTED
  const inDepot = evaluateStrictGpsOnlyMoving({
    gpsAgeSeconds: 45,
    busMedianPingIntervalSec: 60,
    speedKmh: 22,
    inStationaryCluster: true,
    nearbyStationaryCount: 12,
    pings: [
      { tsUnix: 1000, lat: 17.385, lng: 78.4867, speedKmh: 20 },
      { tsUnix: 1360, lat: 17.389, lng: 78.4883, speedKmh: 22 },
    ],
  });
  assert.equal(inDepot.isStrictMoving, false);
  assert.match(inDepot.reason, /stationary cluster/);

  // 6-min span but only 150m displacement (<= 250m) -> REJECTED
  const smallDisp = evaluateStrictGpsOnlyMoving({
    gpsAgeSeconds: 45,
    busMedianPingIntervalSec: 60,
    speedKmh: 12,
    inStationaryCluster: false,
    pings: [
      { tsUnix: 1000, lat: 17.385, lng: 78.4867, speedKmh: 10 },
      { tsUnix: 1360, lat: 17.386, lng: 78.4867, speedKmh: 12 },
    ],
  });
  assert.equal(smallDisp.isStrictMoving, false);
  assert.match(smallDisp.reason, /<=250m/);
});

test("8) Stationary cluster detector flags vehicles within 150m of >=5 other stationary buses and breakdown buckets count accurately", () => {
  const cluster = detectStationaryClusters([
    { vehicleId: "D1", lat: 17.45, lng: 78.5, isStationary: true },
    { vehicleId: "D2", lat: 17.4501, lng: 78.5001, isStationary: true },
    { vehicleId: "D3", lat: 17.4502, lng: 78.5002, isStationary: true },
    { vehicleId: "D4", lat: 17.4499, lng: 78.4999, isStationary: true },
    { vehicleId: "D5", lat: 17.4498, lng: 78.5001, isStationary: true },
    { vehicleId: "D6", lat: 17.4503, lng: 78.4998, isStationary: true },
    { vehicleId: "FAR", lat: 17.385, lng: 78.4867, isStationary: false },
  ]);

  assert.equal(cluster.get("D1")?.inStationaryCluster, true);
  assert.equal(cluster.get("D1")?.nearbyStationaryCount, 5);
  assert.equal(cluster.get("FAR")?.inStationaryCluster, false);
  assert.equal(cluster.get("FAR")?.nearbyStationaryCount, 0);

  const buckets = createEmptyBreakdownBuckets();
  recordBreakdownEntry(buckets, {
    gpsAgeSeconds: 90,
    speedKmh: 25,
    displacement10mMeters: 420,
    inStationaryCluster: false,
  });
  recordBreakdownEntry(buckets, {
    gpsAgeSeconds: 1000,
    speedKmh: 0,
    displacement10mMeters: 10,
    inStationaryCluster: true,
  });
  assert.equal(buckets.total, 2);
  assert.equal(buckets.pingAge.under2m, 1);
  assert.equal(buckets.pingAge.over15m, 1);
  assert.equal(buckets.speedKmh.over20, 1);
  assert.equal(buckets.speedKmh.zero, 1);
  assert.equal(buckets.displacement10m.over300m, 1);
  assert.equal(buckets.displacement10m.under50m, 1);
  assert.equal(buckets.inStationaryCluster, 1);
});
