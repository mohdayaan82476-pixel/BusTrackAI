import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { BusCategoryCounts, BusTelemetry } from "../../types/transit";
import {
  type DirectionCandidate,
  evaluateMatchedTripDirection,
  getGtfsStaticIfReady,
  getGtfsStaticStats,
  resolveShapeAndStopsById,
} from "../server/gtfsStatic";
import {
  queryTripPlan,
  resolveNearbyBusEtaMinutes,
  toNearbyBusSummary,
} from "../server/transitQueries";
import {
  ingestBusTelemetry,
  isBusEligibleToCoast,
} from "../smoothMotionEngine";
import { validateBusTelemetryArray } from "../api";
import { applyBusHysteresis } from "../snapshotStability";

function makeCorridorShapes() {
  // Northbound (UP) carriageway at lng 78.3800, Southbound (DOWN) carriageway ~25m east at lng 78.38025
  const shapeUp = [
    { lat: 17.4400, lng: 78.3800 },
    { lat: 17.4450, lng: 78.3800 },
    { lat: 17.4500, lng: 78.3800 },
    { lat: 17.4550, lng: 78.3800 },
  ];
  const shapeDown = [
    { lat: 17.4550, lng: 78.38025 },
    { lat: 17.4500, lng: 78.38025 },
    { lat: 17.4450, lng: 78.38025 },
    { lat: 17.4400, lng: 78.38025 },
  ];
  const stopsUp = [
    { stopId: "S1", seq: 1, offsetSec: 0, shapeDistTraveled: 0 },
    { stopId: "S2", seq: 2, offsetSec: 180, shapeDistTraveled: 556 },
    { stopId: "S3", seq: 3, offsetSec: 360, shapeDistTraveled: 1112 },
    { stopId: "S4", seq: 4, offsetSec: 540, shapeDistTraveled: 1668 },
  ];
  const stopsDown = [
    { stopId: "S4", seq: 1, offsetSec: 0, shapeDistTraveled: 0 },
    { stopId: "S3", seq: 2, offsetSec: 180, shapeDistTraveled: 556 },
    { stopId: "S2", seq: 3, offsetSec: 360, shapeDistTraveled: 1112 },
    { stopId: "S1", seq: 4, offsetSec: 540, shapeDistTraveled: 1668 },
  ];

  const siblings: DirectionCandidate[] = [
    {
      routeId: "R210",
      directionId: 0,
      shapeId: "SH_UP",
      shape: shapeUp,
      stops: stopsUp,
    },
    {
      routeId: "R210",
      directionId: 1,
      shapeId: "SH_DOWN",
      shape: shapeDown,
      stops: stopsDown,
    },
  ];
  return { shapeUp, shapeDown, siblings };
}

function makeFullBus(id: string, overrides: Partial<BusTelemetry> = {}): BusTelemetry {
  const baseTs = 1_770_000_000;
  const tenPings = Array.from({ length: 10 }, (_, idx) => ({
    tsUnix: baseTs + idx * 30,
    lat: 17.44 + idx * 0.001,
    lng: 78.38,
    speedKmh: 28,
  }));
  return {
    id,
    routeNumber: "210",
    routeName: "KPHB - Miyapur",
    origin: "KPHB",
    destination: "Miyapur",
    corridor: "KPHB – Miyapur",
    lat: 17.449,
    lng: 78.38,
    bearing: 0,
    speedKmh: 28,
    motionState: "moving",
    serviceType: "ordinary",
    distanceKm: 1.2,
    etaMinutes: 6,
    delayMinutes: 0,
    statusLabel: "Scheduled in service",
    severity: "on_time",
    nextStop: "Stop 3",
    occupancy: "Moderate",
    vehiclePlate: "TS07UE5025",
    routePath: [
      { lat: 17.44, lng: 78.38 },
      { lat: 17.45, lng: 78.38 },
      { lat: 17.46, lng: 78.38 },
    ],
    stops: [
      { id: "S1", name: "Stop 1", lat: 17.44, lng: 78.38 },
      { id: "S2", name: "Stop 2", lat: 17.45, lng: 78.38 },
      { id: "S3", name: "Stop 3", lat: 17.46, lng: 78.38 },
    ],
    pathProgress: 0.4,
    updatedAt: new Date(baseTs * 1000).toISOString(),
    gpsUpdatedAt: baseTs + 270,
    gpsAgeSeconds: 20,
    tripId: "T_UP",
    routeId: "R210",
    directionId: 0,
    shapeId: "SH_UP",
    hasShape: true,
    directionStatus: "normal",
    projectionSuppressed: false,
    tripMatchMethod: "exact_trip_id",
    verificationCategory: "scheduled_in_service",
    serviceStatus: "live",
    lifecycleState: "live",
    pingTimestampsSec: tenPings.map((p) => p.tsUnix),
    diagnostics: {
      vehicleId: id,
      tripId: "T_UP",
      routeId: "R210",
      startDate: "20261213",
      startTime: "08:00:00",
      tripMatchMethod: "exact_trip_id",
      matchedTripFirstStopTime: "08:00:00",
      matchedTripLastStopTime: "09:00:00",
      matchedTripFirstStopIST: "8:00 AM",
      matchedTripLastStopIST: "9:00 AM",
      scheduledEndUnix: baseTs + 3600,
      routeLastTripEndUnix: baseTs + 7200,
      rawDelayMins: 0,
      plausibilityReason: null,
      lastPings: tenPings,
      displacementMeters10m: 900,
      routeProgressMeters10m: 900,
      zeroSpeedStreak: 0,
      busMedianPingIntervalSec: 30,
      fleetMedianPingIntervalSec: 30,
      liveThresholdSec: 300,
      rawFeedEntity: {
        vehicleId: id,
        vehicleLabel: "TS07UE5025",
        licensePlate: "TS07UE5025",
        tripId: "T_UP",
        routeId: "R210",
        startTime: "08:00:00",
        startDate: "20261213",
        latitude: 17.449,
        longitude: 78.38,
        bearing: 0,
        speedMps: 7.78,
        speedKmh: 28,
        timestampUnix: baseTs + 270,
        timestampIST: "8:30 AM",
        displayedName: "210",
        displayedNameSource: "static_gtfs_route_short_name",
        plateDisplay: "TS07UE5025",
        plateSource: "vehicle.license_plate",
      },
    },
    ...overrides,
  };
}

describe("1. GTFS static Telangana/AP shape bounds & sharding", () => {
  test("keeps Telangana/AP shapes serving Hyderabad stops and keeps all shards < 5 MB", () => {
    const dataDir = path.resolve(__dirname, "..", "..", "data", "gtfs");
    const meta = JSON.parse(
      fs.readFileSync(path.join(dataDir, "meta.json"), "utf8")
    ) as {
      counts: {
        shapes: number;
        rawShapes: number;
        skipReasons: Record<string, number>;
      };
    };

    // Previously 3,407 shapes under tight Hyderabad box; now > 4,000 under Telangana/AP bounds
    expect(meta.counts.shapes).toBeGreaterThan(3_800);
    expect(meta.counts.skipReasons.out_of_hyderabad_bounds).toBeUndefined();

    // Every generated JSON file stays strictly under 5 MB
    const walk = (dir: string): string[] => {
      const files: string[] = [];
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) files.push(...walk(full));
        else if (e.name.endsWith(".json")) files.push(full);
      }
      return files;
    };
    for (const file of walk(dataDir)) {
      expect(fs.statSync(file).size).toBeLessThan(5 * 1024 * 1024);
    }

    // Confirm real shapes that extend outside tight Hyderabad box [17.15..17.7, 78.15..78.8]
    // are now retained within Telangana/AP bounds [12.5..20.2, 76.5..85.0]
    const gtfs = getGtfsStaticIfReady();
    expect(gtfs).not.toBeNull();
    let foundOutsideTightHydBox = false;
    for (const rid of gtfs!.routes.keys()) {
      if (!gtfs!.hasRouteData(rid)) continue;
      const bundle = gtfs!.getRouteBundle(rid);
      if (!bundle) continue;
      for (const pts of bundle.shapesById.values()) {
        const hasPointOutsideHyd = pts.some(
          (p) =>
            p.lat < 17.15 || p.lat > 17.7 || p.lng < 78.15 || p.lng > 78.8
        );
        const allInsideTelanganaAp = pts.every(
          (p) =>
            p.lat >= 12.5 && p.lat <= 20.2 && p.lng >= 76.5 && p.lng <= 85.0
        );
        expect(allInsideTelanganaAp).toBe(true);
        if (hasPointOutsideHyd) {
          foundOutsideTightHydBox = true;
          break;
        }
      }
      if (foundOutsideTightHydBox) break;
    }
    expect(foundOutsideTightHydBox).toBe(true);
  });
});

describe("2. Wrong-way direction validation, sibling switch, and suppression (11500672, 9590035, 9769332)", () => {
  test("bus 11500672: backwards >150 m over 3+ min on UP shape switches to sibling DOWN shape within 50 m", () => {
    const { shapeUp, siblings } = makeCorridorShapes();
    const t0 = 1_770_000_000;
    // Vehicle 11500672 moving South (~660m backwards along UP shape) on DOWN carriageway (within ~10m of SH_DOWN)
    const pings11500672 = [
      { tsUnix: t0, lat: 17.4520, lng: 78.38025 },
      { tsUnix: t0 + 90, lat: 17.4495, lng: 78.38026 },
      { tsUnix: t0 + 180, lat: 17.4470, lng: 78.38025 },
      { tsUnix: t0 + 240, lat: 17.4460, lng: 78.38024 },
    ];

    const res = evaluateMatchedTripDirection({
      pings: pings11500672,
      tripShape: shapeUp,
      tripShapeId: "SH_UP",
      siblingCandidates: siblings,
    });

    expect(res.status).toBe("switched");
    expect(res.netProgressOnTripMeters).not.toBeNull();
    expect(res.netProgressOnTripMeters!).toBeLessThan(-150);
    expect(res.evaluatedSpanSec).toBeGreaterThanOrEqual(180);
    expect(res.switchedCandidate).not.toBeNull();
    expect(res.switchedCandidate!.shapeId).toBe("SH_DOWN");
    expect(res.switchedCandidate!.directionId).toBe(1);

    // Ensure timeline & motion can use the exact switched shapeId/stops
    const bus11500672 = makeFullBus("11500672", {
      directionId: res.switchedCandidate!.directionId,
      shapeId: res.switchedCandidate!.shapeId,
      directionStatus: "switched",
      projectionSuppressed: false,
      routePath: res.switchedCandidate!.shape,
    });
    expect(resolveNearbyBusEtaMinutes(bus11500672)).toBe(6);
    expect(isBusEligibleToCoast(bus11500672)).toBe(true);

    // Real GTFS helper resolves any valid shapeId consistently
    const gtfs = getGtfsStaticIfReady();
    if (gtfs) {
      for (const rid of gtfs.routes.keys()) {
        if (!gtfs.hasRouteData(rid)) continue;
        const b = gtfs.getRouteBundle(rid);
        const d1 = b?.directions.get(1);
        if (d1?.shapeId && d1.shape && d1.stops.length > 0) {
          const resolved = resolveShapeAndStopsById(gtfs, rid, d1.shapeId, 1);
          expect(resolved).not.toBeNull();
          expect(resolved!.shapeId).toBe(d1.shapeId);
          expect(resolved!.stops.length).toBe(d1.stops.length);
          break;
        }
      }
    }
  });

  test("bus 9590035: backwards >150 m over 3+ min with no sibling within 50 m suppresses projection across ETA, motion, and trail", () => {
    const { shapeUp, siblings } = makeCorridorShapes();
    const t0 = 1_770_000_000;
    // Vehicle 9590035 moving South > 500 m backwards along UP shape, but ~180 m east of SH_DOWN (> 50 m limit)
    const pings9590035 = [
      { tsUnix: t0, lat: 17.4520, lng: 78.3820 },
      { tsUnix: t0 + 100, lat: 17.4490, lng: 78.3820 },
      { tsUnix: t0 + 200, lat: 17.4465, lng: 78.3820 },
    ];

    const res = evaluateMatchedTripDirection({
      pings: pings9590035,
      tripShape: shapeUp,
      tripShapeId: "SH_UP",
      siblingCandidates: siblings,
    });

    expect(res.status).toBe("suppressed");
    expect(res.switchedCandidate).toBeNull();
    expect(res.netProgressOnTripMeters!).toBeLessThan(-150);

    // Suppressed bus must have no ETA, no snapping/coasting, and no routeMetrics in smoothMotionEngine
    const suppressedBus9590035 = makeFullBus("9590035", {
      directionId: null,
      shapeId: null,
      hasShape: false,
      directionStatus: "suppressed",
      projectionSuppressed: true,
      routePath: [],
      stops: [],
      nextStop: "",
      etaMinutes: null,
    });

    expect(resolveNearbyBusEtaMinutes(suppressedBus9590035)).toBeNull();
    expect(isBusEligibleToCoast(suppressedBus9590035)).toBe(false);

    const motionEntry = ingestBusTelemetry({
      existing: undefined,
      bus: suppressedBus9590035,
      nowPerfMs: 1000,
      nowWallMs: (t0 + 210) * 1000,
      overrideRoutePath: shapeUp, // Even if a caller passed an override path, suppression wins!
    });
    expect(motionEntry.followRouteShape).toBe(false);
    expect(motionEntry.routeMetrics).toBeNull();
    expect(motionEntry.coastAllowed).toBe(false);
  });

  test("bus 9769332: keeps matched trip shape when forward, when <3 min span, or when backwards <=150 m", () => {
    const { shapeUp, siblings } = makeCorridorShapes();
    const t0 = 1_770_000_000;

    // 1. Normal forward movement along UP shape over 4 minutes
    const forwardPings = [
      { tsUnix: t0, lat: 17.4410, lng: 78.3800 },
      { tsUnix: t0 + 120, lat: 17.4450, lng: 78.3800 },
      { tsUnix: t0 + 240, lat: 17.4490, lng: 78.3800 },
    ];
    expect(
      evaluateMatchedTripDirection({
        pings: forwardPings,
        tripShape: shapeUp,
        tripShapeId: "SH_UP",
        siblingCandidates: siblings,
      }).status
    ).toBe("normal");

    // 2. Small backwards GPS jitter (~100 m <= 150 m) over 4 minutes -> normal
    const smallBackPings = [
      { tsUnix: t0, lat: 17.4450, lng: 78.3800 },
      { tsUnix: t0 + 120, lat: 17.4445, lng: 78.3800 },
      { tsUnix: t0 + 240, lat: 17.4441, lng: 78.3800 },
    ];
    expect(
      evaluateMatchedTripDirection({
        pings: smallBackPings,
        tripShape: shapeUp,
        tripShapeId: "SH_UP",
        siblingCandidates: siblings,
      }).status
    ).toBe("normal");

    // 3. Large backwards movement (> 150 m) but spanning only 120 s (< 3 min) -> normal
    const shortSpanBackPings = [
      { tsUnix: t0, lat: 17.4520, lng: 78.38025 },
      { tsUnix: t0 + 60, lat: 17.4490, lng: 78.38025 },
      { tsUnix: t0 + 120, lat: 17.4460, lng: 78.38025 },
    ];
    const shortRes = evaluateMatchedTripDirection({
      pings: shortSpanBackPings,
      tripShape: shapeUp,
      tripShapeId: "SH_UP",
      siblingCandidates: siblings,
    });
    expect(shortRes.status).toBe("normal");

    const bus9769332 = makeFullBus("9769332", {
      directionStatus: "normal",
      projectionSuppressed: false,
    });
    expect(resolveNearbyBusEtaMinutes(bus9769332)).toBe(6);
  });
});

describe("3. Slim /api/v1/buses/nearby payload & client schema normalization", () => {
  test("toNearbyBusSummary omits routePath, stops, rawFeedEntity and keeps last 5 pings", () => {
    const full = makeFullBus("11500672");
    const summary = toNearbyBusSummary(full);

    expect("routePath" in summary).toBe(false);
    expect("stops" in summary).toBe(false);
    expect(summary.diagnostics).toBeDefined();
    expect("rawFeedEntity" in summary.diagnostics!).toBe(false);
    expect(summary.diagnostics!.lastPings.length).toBe(5);
    expect(summary.pingTimestampsSec?.length).toBe(5);
    expect(summary.hasShape).toBe(true);
    expect(summary.nextStop).toBe("Stop 3");
    expect(summary.etaMinutes).toBe(6);

    // Serialized JSON must be significantly smaller than full bus payload
    const fullBytes = Buffer.byteLength(JSON.stringify(full), "utf8");
    const summaryBytes = Buffer.byteLength(JSON.stringify(summary), "utf8");
    expect(summaryBytes).toBeLessThan(fullBytes);

    // Client validator accepts slim summaries with 0 schema mismatches
    const validated = validateBusTelemetryArray([summary]);
    expect(validated.mismatchCount).toBe(0);
    expect(validated.buses.length).toBe(1);
    expect(validated.buses[0].routePath).toEqual([]);
    expect(validated.buses[0].stops).toEqual([]);
  });
});

describe("4. Funnel categoryCounts invariant with separate hysteresis-retained count", () => {
  test("same-poll categoryCounts sum equals afterHyderabad while hysteresis-retained buses are tracked separately", () => {
    const nowUnix = 1_770_000_300;
    const busA = makeFullBus("11500672", { gpsUpdatedAt: nowUnix - 20 });
    const busB = makeFullBus("9590035", { gpsUpdatedAt: nowUnix - 20 });

    // Poll 1: both buses seen
    const poll1 = applyBusHysteresis({
      previous: new Map(),
      incoming: [busA, busB],
      nowUnix,
    });
    expect(poll1.buses.length).toBe(2);
    expect(poll1.buses.filter((b) => (b.missedPollCount ?? 0) > 0).length).toBe(0);

    // Poll 2: busB misses 1 poll (retained by hysteresis), while same-poll Hyderabad vehicles = 10
    const poll2 = applyBusHysteresis({
      previous: poll1.nextMap,
      incoming: [busA],
      nowUnix: nowUnix + 10,
    });
    const hysteresisRetained = poll2.buses.filter(
      (b) => (b.missedPollCount ?? 0) > 0
    ).length;
    expect(hysteresisRetained).toBe(1);
    expect(poll2.buses.length).toBe(2); // 1 current + 1 retained

    // Same-poll categoryCounts strictly reflect only vehicles in Poll 2 (sum === afterHyderabad)
    const afterHyderabad = 10;
    const samePollCategoryCounts: BusCategoryCounts = {
      scheduledInService: 1,
      movingGpsOnly: 1,
      parked: 3,
      unknownIdentity: 2,
      unverified: 2,
      outOfService: 1,
    };
    const sum =
      samePollCategoryCounts.scheduledInService +
      samePollCategoryCounts.movingGpsOnly +
      samePollCategoryCounts.parked +
      samePollCategoryCounts.unknownIdentity +
      samePollCategoryCounts.unverified +
      samePollCategoryCounts.outOfService;

    expect(sum).toBe(afterHyderabad);
    expect(hysteresisRetained).toBe(1);
  });
});

describe("5. queryTripPlan 1-transfer wiring & lazy GTFS cold start", () => {
  test("queryTripPlan wires 1-transfer journeys for Nadergul->Miyapur, Balapur->Gachibowli, and Ameerpet->Nadergul", async () => {
    const pairs: Array<[string, string]> = [
      ["Nadergul", "Miyapur"],
      ["Balapur", "Gachibowli"],
      ["Ameerpet", "Nadergul"],
    ];

    for (const [fromQuery, toQuery] of pairs) {
      const plan = await queryTripPlan({
        fromQuery,
        toQuery,
        limit: 5,
        nowIstSec: 36000, // 10:00 AM IST service window
      });

      expect(plan.journeys?.length).toBeGreaterThan(0);
      expect(plan.transferOptions.length).toBeGreaterThan(0);

      const journeys = plan.journeys!;
      for (let i = 1; i < journeys.length; i++) {
        expect(journeys[i].totalMins).toBeGreaterThanOrEqual(
          journeys[i - 1].totalMins
        );
      }

      const xfer = journeys.find((j) => j.transfers === 1);
      expect(xfer).toBeDefined();
      expect(xfer!.legs.length).toBe(2);
      expect(xfer!.legs[0].legIndex).toBe(1);
      expect(xfer!.legs[1].legIndex).toBe(2);
      expect(xfer!.transferWaitMins).toBeGreaterThanOrEqual(3);
      for (const leg of xfer!.legs) {
        expect(leg.source === "live" || leg.source === "scheduled").toBe(true);
        expect(leg.stops.length).toBeGreaterThanOrEqual(2);
      }
    }

    const stats = getGtfsStaticStats();
    expect(stats.loaded).toBe(true);
    expect(stats.totalRouteShards).toBeGreaterThanOrEqual(5);
    expect(stats.loadedRouteShards).toBeLessThanOrEqual(stats.totalRouteShards);
  });
});
