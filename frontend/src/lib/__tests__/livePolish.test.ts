import { describe, expect, it } from "bun:test";
import {
  buildPolylineMetrics,
  extractRouteTrailSubpath,
  isBusEligibleToCoast,
} from "../smoothMotionEngine";
import { createStablePollScheduler } from "../livePolling";
import {
  findNearestStaticStopWithinMeters,
  type GtfsStaticData,
} from "../server/gtfsStatic";
import type { BusTelemetry } from "../../types/transit";

function makeBus(overrides: Partial<BusTelemetry> = {}): BusTelemetry {
  return {
    id: "veh-1",
    routeNumber: "210",
    routeName: "Secunderabad - Mehdipatnam",
    origin: "Secunderabad",
    destination: "Mehdipatnam",
    corridor: "Secunderabad – Mehdipatnam",
    lat: 17.4399,
    lng: 78.4983,
    bearing: 90,
    speedKmh: 28,
    distanceKm: 1.2,
    etaMinutes: 5,
    delayMinutes: 0,
    statusLabel: "Scheduled in service",
    severity: "on_time",
    nextStop: "Paradise",
    occupancy: "Moderate",
    vehiclePlate: "TS09Z1234",
    routePath: [],
    stops: [],
    pathProgress: 0.2,
    updatedAt: new Date().toISOString(),
    gpsUpdatedAt: Math.floor(Date.now() / 1000) - 20,
    gpsAgeSeconds: 20,
    verificationCategory: "scheduled_in_service",
    tripMatchMethod: "exact_trip_id",
    serviceStatus: "live",
    ...overrides,
  };
}

describe("Route-aligned ping trail (extractRouteTrailSubpath)", () => {
  it("follows intermediate curved GTFS shape vertices instead of a straight line between pings", () => {
    // L-shaped / curved road going North then East
    const shape = [
      { lat: 17.400, lng: 78.480 },
      { lat: 17.404, lng: 78.480 }, // corner vertex
      { lat: 17.404, lng: 78.485 },
    ];
    const metrics = buildPolylineMetrics(shape);
    expect(metrics).not.toBeNull();

    const pings = [
      { lat: 17.401, lng: 78.4801 }, // on first leg
      { lat: 17.4041, lng: 78.484 }, // on second leg
    ];

    const subpath = extractRouteTrailSubpath(pings, metrics);
    expect(subpath).not.toBeNull();
    // Must contain start, the intermediate corner vertex (17.404, 78.480), and end!
    expect(subpath!.length).toBeGreaterThanOrEqual(3);
    expect(
      subpath!.some(
        (p) => Math.abs(p.lat - 17.404) < 0.0002 && Math.abs(p.lng - 78.48) < 0.0002
      )
    ).toBe(true);
  });

  it("returns null for unmatched/off-route pings so callers fall back to dots only", () => {
    const shape = [
      { lat: 17.400, lng: 78.480 },
      { lat: 17.410, lng: 78.480 },
    ];
    const metrics = buildPolylineMetrics(shape);

    // 2 km away from the route shape
    const offRoutePings = [
      { lat: 17.400, lng: 78.505 },
      { lat: 17.405, lng: 78.505 },
    ];
    expect(extractRouteTrailSubpath(offRoutePings, metrics)).toBeNull();
    expect(extractRouteTrailSubpath(offRoutePings, null)).toBeNull();
  });
});

describe("Backoff reset on recovery & manual check (createStablePollScheduler)", () => {
  it("resets error backoff to 0 BEFORE firing an immediate fetch on triggerNow({ resetBackoff: true })", async () => {
    let pollCalls = 0;
    let shouldSucceed = false;
    const backoffAtPollStart: number[] = [];

    const timers: Array<{ id: number; cb: () => void; ms: number }> = [];
    let nextId = 1;

    const scheduler = createStablePollScheduler({
      baseIntervalMs: 10_000,
      maxBackoffMs: 30_000,
      attachBrowserListeners: false,
      isHiddenFn: () => false,
      setTimeoutFn: (cb, ms) => {
        const id = nextId++;
        timers.push({ id, cb, ms });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: (id) => {
        const idx = timers.findIndex((t) => t.id === (id as unknown as number));
        if (idx >= 0) timers.splice(idx, 1);
      },
      pollFn: async () => {
        pollCalls++;
        backoffAtPollStart.push(scheduler.getState().backoffDelayMs);
        return shouldSucceed;
      },
    });

    scheduler.start({ immediate: true });
    await Promise.resolve();
    await Promise.resolve();

    // First poll failed -> consecutiveErrors = 1, backoffDelayMs = 10_000
    expect(pollCalls).toBe(1);
    expect(scheduler.getState().consecutiveErrors).toBe(1);
    expect(scheduler.getState().backoffDelayMs).toBe(10_000);

    // Trigger recovery with backoff reset -> backoff MUST already be 0 when pollFn runs
    shouldSucceed = true;
    await scheduler.triggerNow({ resetBackoff: true });

    expect(pollCalls).toBe(2);
    expect(backoffAtPollStart[1]).toBe(0);
    expect(scheduler.getState().consecutiveErrors).toBe(0);
    expect(scheduler.getState().backoffDelayMs).toBe(0);

    scheduler.stop();
  });
});

describe("Nearest static GTFS stop within 300 m (findNearestStaticStopWithinMeters)", () => {
  const mockGtfs = {
    hyderabadStops: [
      { id: "S1", name: "AMEERPET METRO", lat: 17.4375, lng: 78.4482 },
      { id: "S2", name: "PANJAGUTTA", lat: 17.4259, lng: 78.4512 },
    ],
  } as unknown as GtfsStaticData;

  it("returns nearest stop when within 300 m", () => {
    // ~111 m north of Ameerpet Metro
    const res = findNearestStaticStopWithinMeters(mockGtfs, 17.4385, 78.4482, 300);
    expect(res).not.toBeNull();
    expect(res!.name).toBe("AMEERPET METRO");
    expect(res!.distanceM).toBeLessThanOrEqual(300);
  });

  it("returns null when all static GTFS stops are > 300 m away", () => {
    // ~450 m north of Ameerpet Metro
    const res = findNearestStaticStopWithinMeters(mockGtfs, 17.4416, 78.4482, 300);
    expect(res).toBeNull();
  });
});

describe("Unverified vehicles never coast / predict position", () => {
  it("blocks coasting for unknown_identity, moving_gps_only, and unverified vehicles", () => {
    expect(
      isBusEligibleToCoast(
        makeBus({ verificationCategory: "unknown_identity", tripMatchMethod: "unmatched" }),
        28,
        10
      )
    ).toBe(false);
    expect(
      isBusEligibleToCoast(
        makeBus({ verificationCategory: "moving_gps_only", tripMatchMethod: "unmatched" }),
        28,
        10
      )
    ).toBe(false);
    expect(
      isBusEligibleToCoast(
        makeBus({ verificationCategory: "unverified", tripMatchMethod: "unmatched" }),
        28,
        10
      )
    ).toBe(false);
    expect(
      isBusEligibleToCoast(
        makeBus({ verificationCategory: "scheduled_in_service", tripMatchMethod: "exact_trip_id" }),
        28,
        10
      )
    ).toBe(true);
  });
});
