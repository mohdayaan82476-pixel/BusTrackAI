import { describe, expect, test, beforeEach } from "bun:test";
import {
  COAST_SPEED_MAX_KMH,
  COAST_SPEED_MIN_KMH,
  GLIDE_MAX_MS,
  GLIDE_MIN_MS,
  MAX_COAST_SEC,
  MAX_PAST_NEXT_STOP_METERS,
  computeMedianCoastSpeedKmh,
  haversineMeters,
  ingestBusTelemetry,
  isBusEligibleToCoast,
  stepSmoothMotionEntry,
} from "../smoothMotionEngine";
import {
  computeLocalCountdownEta,
  reconcileServerEta,
} from "../localEta";
import {
  clearLatencyStore,
  formatTickingAge,
  getVehicleLatencyRecords,
  recordClientReceivedBuses,
  recordMapDrawnPing,
} from "../liveLatency";
import type { BusTelemetry } from "@/types/transit";

function makeBus(overrides: Partial<BusTelemetry> = {}): BusTelemetry {
  return {
    id: "TS09Z1234",
    routeNumber: "218",
    routeName: "Patancheru - Koti",
    serviceType: "Metro Express",
    status: "on_time",
    delayMinutes: 0,
    etaMinutes: 8,
    lat: 17.44,
    lng: 78.38,
    bearing: 90,
    speedKmh: 28,
    nextStop: "Ameerpet",
    nextStopDistanceKm: 0.4,
    occupancy: "standing",
    crowdSource: "gtfs",
    stops: [
      { id: "s1", name: "Miyapur", lat: 17.44, lng: 78.38, sequence: 1, etaMinutes: 0 },
      { id: "s2", name: "Ameerpet", lat: 17.44, lng: 78.385, sequence: 2, etaMinutes: 4 },
      { id: "s3", name: "Koti", lat: 17.44, lng: 78.41, sequence: 3, etaMinutes: 15 },
    ],
    routePath: [
      { lat: 17.44, lng: 78.38 },
      { lat: 17.44, lng: 78.395 },
      { lat: 17.44, lng: 78.41 },
    ],
    updatedAt: new Date(1_760_000_000_000).toISOString(),
    gpsUpdatedAt: 1_760_000_000,
    gpsAgeSeconds: 5,
    motionState: "moving",
    serviceStatus: "live_on_route",
    verificationCategory: "scheduled_in_service",
    tripMatchMethod: "exact_trip_id",
    isParked: false,
    isOutOfService: false,
    ...overrides,
  };
}

describe("smoothMotionEngine", () => {
  test("glides smoothly over 8-12s with ease-in-out instead of teleporting across 900m", () => {
    const t0Wall = 1_760_000_000_000;
    const bus1 = makeBus({ lat: 17.44, lng: 78.38, gpsUpdatedAt: t0Wall / 1000 });
    const entry0 = ingestBusTelemetry({
      existing: undefined,
      bus: bus1,
      nowPerfMs: 1_000,
      nowWallMs: t0Wall,
    });

    // Next ping is ~900 m further east (previously snapped by old 500m JUMP_SNAP_KM)
    const t1Wall = t0Wall + 60_000;
    const bus2 = makeBus({
      lat: 17.44,
      lng: 78.3885,
      gpsUpdatedAt: t1Wall / 1000,
    });
    const entry1 = ingestBusTelemetry({
      existing: entry0,
      bus: bus2,
      nowPerfMs: 61_000,
      nowWallMs: t1Wall,
    });

    expect(entry1.glideDurationMs).toBeGreaterThanOrEqual(GLIDE_MIN_MS);
    expect(entry1.glideDurationMs).toBeLessThanOrEqual(GLIDE_MAX_MS);
    expect(entry1.followRouteShape).toBe(true);

    // At 100ms into glide, marker should barely have moved (ease-in-out, zero jump)
    const early = stepSmoothMotionEntry(entry1, 61_100, t1Wall + 100);
    expect(early.isCoasting).toBe(false);
    expect(early.lng).toBeCloseTo(78.38, 4);

    // Mid-glide should be halfway
    const mid = stepSmoothMotionEntry(
      entry1,
      61_000 + entry1.glideDurationMs / 2,
      t1Wall + entry1.glideDurationMs / 2
    );
    expect(mid.lng).toBeGreaterThan(78.383);
    expect(mid.lng).toBeLessThan(78.386);
    expect(mid.isCoasting).toBe(false);

    // End of glide reaches exact real ping
    const done = stepSmoothMotionEntry(
      entry1,
      61_000 + entry1.glideDurationMs,
      t1Wall + entry1.glideDurationMs
    );
    expect(done.lng).toBeCloseTo(78.3885, 4);
  });

  test("unmatched buses glide in a straight line (not snapped to route shape)", () => {
    const t0Wall = 1_760_000_000_000;
    const bus1 = makeBus({
      tripMatchMethod: "unmatched",
      verificationCategory: "moving_gps_only",
      lat: 17.44,
      lng: 78.38,
      gpsUpdatedAt: t0Wall / 1000,
    });
    const entry0 = ingestBusTelemetry({
      existing: undefined,
      bus: bus1,
      nowPerfMs: 1_000,
      nowWallMs: t0Wall,
    });
    expect(entry0.followRouteShape).toBe(false);

    const t1Wall = t0Wall + 30_000;
    const bus2 = makeBus({
      tripMatchMethod: "unmatched",
      verificationCategory: "moving_gps_only",
      lat: 17.442,
      lng: 78.382,
      gpsUpdatedAt: t1Wall / 1000,
    });
    const entry1 = ingestBusTelemetry({
      existing: entry0,
      bus: bus2,
      nowPerfMs: 31_000,
      nowWallMs: t1Wall,
    });
    expect(entry1.followRouteShape).toBe(false);
    const mid = stepSmoothMotionEntry(
      entry1,
      31_000 + entry1.glideDurationMs / 2,
      t1Wall + entry1.glideDurationMs / 2
    );
    expect(mid.lat).toBeCloseTo(17.441, 4);
    expect(mid.lng).toBeCloseTo(78.381, 4);
  });

  test("computes median of last 3 moving speeds clamped strictly to [10, 40] km/h", () => {
    expect(computeMedianCoastSpeedKmh([6, 8, 7])).toBe(COAST_SPEED_MIN_KMH);
    expect(computeMedianCoastSpeedKmh([55, 62, 48])).toBe(COAST_SPEED_MAX_KMH);
    expect(computeMedianCoastSpeedKmh([15, 30, 24])).toBe(24);
    // Uses only last 3 values
    expect(computeMedianCoastSpeedKmh([90, 90, 12, 18, 15])).toBe(15);
    expect(computeMedianCoastSpeedKmh([0, 1])).toBe(0);
  });

  test("coasts up to 120s clamped <= 100m past next stop and stops on Signal lost / Parked / Unverified", () => {
    const t0Wall = 1_760_000_000_000;
    // Route runs east along lat 17.44; nextStop Ameerpet is at lng 78.385 (~530m east of 78.38)
    const bus = makeBus({
      lat: 17.44,
      lng: 78.38,
      speedKmh: 36, // 10 m/s
      gpsUpdatedAt: t0Wall / 1000,
    });

    const entry = ingestBusTelemetry({
      existing: undefined,
      bus,
      nowPerfMs: 10_000,
      nowWallMs: t0Wall,
    });

    // 40s after mount (30s past settled glide): coasting forward at ~10 m/s
    const coasting = stepSmoothMotionEntry(entry, 50_000, t0Wall + 40_000);
    expect(coasting.isCoasting).toBe(true);
    expect(coasting.lng).toBeGreaterThan(78.382);

    // 100s after ping: raw advance 1000m, MUST be capped <= 100m past next stop (78.385)
    const capped = stepSmoothMotionEntry(entry, 110_000, t0Wall + 100_000);
    const distPastNextStop = haversineMeters(
      { lat: 17.44, lng: 78.385 },
      { lat: capped.lat, lng: capped.lng }
    );
    expect(distPastNextStop).toBeLessThanOrEqual(MAX_PAST_NEXT_STOP_METERS + 2);

    // Past MAX_COAST_SEC (125s): coasting flag turns false
    const expired = stepSmoothMotionEntry(
      entry,
      10_000 + (MAX_COAST_SEC + 5) * 1000,
      t0Wall + (MAX_COAST_SEC + 5) * 1000
    );
    expect(expired.isCoasting).toBe(false);

    // Immediately ineligible on signal_lost, parked, unverified, out_of_service
    expect(isBusEligibleToCoast(makeBus({ serviceStatus: "signal_lost" }))).toBe(false);
    expect(isBusEligibleToCoast(makeBus({ isParked: true, verificationCategory: "parked" }))).toBe(false);
    expect(isBusEligibleToCoast(makeBus({ verificationCategory: "unverified" }))).toBe(false);
    expect(isBusEligibleToCoast(makeBus({ isOutOfService: true, verificationCategory: "out_of_service" }))).toBe(false);
  });

  test("glides smoothly from coasted position when a real ping arrives", () => {
    const t0Wall = 1_760_000_000_000;
    const entry = ingestBusTelemetry({
      existing: undefined,
      bus: makeBus({ lat: 17.44, lng: 78.38, speedKmh: 24, gpsUpdatedAt: t0Wall / 1000 }),
      nowPerfMs: 10_000,
      nowWallMs: t0Wall,
    });

    const coasted = stepSmoothMotionEntry(entry, 40_000, t0Wall + 30_000);
    expect(coasted.isCoasting).toBe(true);
    const coastedLng = coasted.lng;

    // Real ping arrives slightly ahead of coasted position
    const nextBus = makeBus({
      lat: 17.44,
      lng: coastedLng + 0.002,
      speedKmh: 24,
      gpsUpdatedAt: (t0Wall + 35_000) / 1000,
    });
    const nextEntry = ingestBusTelemetry({
      existing: entry,
      bus: nextBus,
      nowPerfMs: 45_000,
      nowWallMs: t0Wall + 35_000,
    });
    // Glide origin must be the coasted position (no backward jump!)
    expect(nextEntry.startLng).toBeCloseTo(coastedLng, 6);
    expect(nextEntry.isCoasting).toBe(false);
  });
});

describe("localEta", () => {
  test("counts down locally in 30s steps between polls", () => {
    const t0 = 1_760_000_000_000;
    const state = reconcileServerEta({
      prev: null,
      serverEtaMins: 10,
      speedKmh: 25,
      nowMs: t0,
    });
    expect(computeLocalCountdownEta(state, t0 + 15_000)).toBe(10);
    expect(computeLocalCountdownEta(state, t0 + 30_000)).toBe(9.5);
    expect(computeLocalCountdownEta(state, t0 + 60_000)).toBe(9);
  });

  test("caps upward ETA jumps at +2 min unless the bus truly slowed", () => {
    const t0 = 1_760_000_000_000;
    const initial = reconcileServerEta({
      prev: null,
      serverEtaMins: 8,
      speedKmh: 26,
      nowMs: t0,
    });

    // Server suddenly jumps from 8 -> 14 while speed stayed 24 km/h (noisy ETA, did NOT slow)
    const damped = reconcileServerEta({
      prev: initial,
      serverEtaMins: 14,
      speedKmh: 24,
      nowMs: t0 + 10_000,
    });
    expect(damped.smoothedBaseEtaMins).toBeLessThanOrEqual(10);

    // If bus truly slowed to 4 km/h, allow full jump
    const slowed = reconcileServerEta({
      prev: initial,
      serverEtaMins: 14,
      speedKmh: 4,
      nowMs: t0 + 10_000,
    });
    expect(slowed.smoothedBaseEtaMins).toBe(14);
  });
});

describe("liveLatency", () => {
  beforeEach(() => {
    clearLatencyStore();
  });

  test("records 4 latency timestamps and preserves first observation without overwriting", () => {
    const pingTsMs = 1_760_000_000_000;
    const serverSeenAtMs = pingTsMs + 4_500;
    const clientReceivedAtMs = serverSeenAtMs + 2_000;
    const mapDrawnAtMs = clientReceivedAtMs + 120;

    const bus = makeBus({
      id: "BUS-LAT-1",
      gpsUpdatedAt: pingTsMs / 1000,
      serverFirstSeenPingMs: serverSeenAtMs,
    });

    recordClientReceivedBuses([bus], clientReceivedAtMs);
    recordMapDrawnPing("BUS-LAT-1", pingTsMs, mapDrawnAtMs);

    // Second poll with same ping must NOT overwrite earlier clientReceivedAtMs or mapDrawnAtMs
    recordClientReceivedBuses([bus], clientReceivedAtMs + 10_000);
    recordMapDrawnPing("BUS-LAT-1", pingTsMs, mapDrawnAtMs + 10_000);

    const rows = getVehicleLatencyRecords("BUS-LAT-1");
    expect(rows.length).toBe(1);
    expect(rows[0].feedToServerSec).toBe(4.5);
    expect(rows[0].serverToClientSec).toBe(2);
    expect(rows[0].clientToMapSec).toBe(0.12);
    expect(rows[0].totalSec).toBe(6.62);
  });

  test("formats ticking age strictly as '12s ago' and '2 min 10s ago'", () => {
    expect(formatTickingAge(12)).toBe("12s ago");
    expect(formatTickingAge(130)).toBe("2 min 10s ago");
    expect(formatTickingAge(60)).toBe("1 min ago");
  });
});
