import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type DirectionCandidate,
  getGtfsStaticIfReady,
  getGtfsStaticStats,
  type GtfsStaticData,
  inferDirectionFromPings,
  resolveTripShapeAndStops,
  type RouteBundle,
} from "../server/gtfsStatic";
import { findNextStopIndexOnShape } from "../transitPlausibility";
import {
  buildPolylineMetrics,
  extractRouteTrailSubpath,
} from "../smoothMotionEngine";

function createBidirectionalFixture(): {
  gtfs: GtfsStaticData;
  candidates: DirectionCandidate[];
} {
  // Corridor along Hyderabad Outer Ring / KPHB -> Miyapur (separated carriageways ~60m apart)
  const shapeUp = [
    { lat: 17.4400, lng: 78.3800 },
    { lat: 17.4450, lng: 78.3800 },
    { lat: 17.4500, lng: 78.3800 },
    { lat: 17.4550, lng: 78.3800 },
  ];
  const shapeDown = [
    { lat: 17.4550, lng: 78.3806 },
    { lat: 17.4500, lng: 78.3806 },
    { lat: 17.4450, lng: 78.3806 },
    { lat: 17.4400, lng: 78.3806 },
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

  const bundle: RouteBundle = {
    routeId: "R210",
    directions: new Map([
      [
        0,
        {
          directionId: 0,
          shapeId: "SH_UP",
          stops: stopsUp,
          shape: shapeUp,
        },
      ],
      [
        1,
        {
          directionId: 1,
          shapeId: "SH_DOWN",
          stops: stopsDown,
          shape: shapeDown,
        },
      ],
    ]),
    variantsByShapeId: new Map([
      ["SH_UP", stopsUp],
      ["SH_DOWN", stopsDown],
    ]),
    shapesById: new Map([
      ["SH_UP", shapeUp],
      ["SH_DOWN", shapeDown],
    ]),
  };

  const stopsMap = new Map([
    ["S1", { id: "S1", name: "Stop 1 South", lat: 17.4400, lng: 78.3803, normName: "stop 1 south" }],
    ["S2", { id: "S2", name: "Stop 2 Mid-South", lat: 17.4450, lng: 78.3803, normName: "stop 2 mid south" }],
    ["S3", { id: "S3", name: "Stop 3 Mid-North", lat: 17.4500, lng: 78.3803, normName: "stop 3 mid north" }],
    ["S4", { id: "S4", name: "Stop 4 North", lat: 17.4550, lng: 78.3803, normName: "stop 4 north" }],
  ]);

  const gtfs: GtfsStaticData = {
    builtAt: "2026-12-13T00:00:00.000Z",
    loadedAtMs: Date.now(),
    sourceUrl: "https://maps.reclaim.city/gtfs/tgsrtc.zip",
    counts: {
      routes: 1,
      stops: 4,
      hyderabadStops: 4,
      trips: 2,
      shapes: 2,
      rawShapes: 2,
      skippedInvalidShapes: 0,
      routeDirections: 2,
    },
    routes: new Map([
      [
        "R210",
        {
          routeId: "R210",
          shortName: "210",
          longName: "Stop 1 South - Stop 4 North",
          origin: "Stop 1 South",
          destination: "Stop 4 North",
        },
      ],
    ]),
    routeIdsByShortName: new Map([["210", ["R210"]]]),
    stops: stopsMap,
    hyderabadStops: Array.from(stopsMap.values()),
    trips: new Map([
      ["T_UP", { routeId: "R210", directionId: 0, shapeId: "SH_UP" }],
      ["T_DOWN", { routeId: "R210", directionId: 1, shapeId: "SH_DOWN" }],
    ]),
    tripWindows: new Map(),
    tripFrequencies: new Map(),
    routeFirstTripStartSec: new Map(),
    routeLastTripEndSec: new Map(),
    routeDepartures: new Map(),
    stopToRoutes: new Map(),
    getRouteBundle: (rid) => (rid === "R210" ? bundle : null),
    getShapeById: (sid) => bundle.shapesById.get(sid) ?? null,
    hasRouteData: (rid) => rid === "R210",
  };

  const candidates: DirectionCandidate[] = [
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

  return { gtfs, candidates };
}

describe("Direction-aware static GTFS resolution & projection", () => {
  test("up trip and down trip on the same route resolve to different shapes and stop orders and project to different next stops", () => {
    const { gtfs } = createBidirectionalFixture();

    const upGeo = resolveTripShapeAndStops(gtfs, "T_UP");
    const downGeo = resolveTripShapeAndStops(gtfs, "T_DOWN");

    expect(upGeo).not.toBeNull();
    expect(downGeo).not.toBeNull();
    expect(upGeo!.directionId).toBe(0);
    expect(downGeo!.directionId).toBe(1);
    expect(upGeo!.shapeId).toBe("SH_UP");
    expect(downGeo!.shapeId).toBe("SH_DOWN");
    expect(upGeo!.shape).not.toEqual(downGeo!.shape);

    // Opposite stop orders
    expect(upGeo!.stops.map((s) => s.stopId)).toEqual(["S1", "S2", "S3", "S4"]);
    expect(downGeo!.stops.map((s) => s.stopId)).toEqual(["S4", "S3", "S2", "S1"]);

    // At the exact same mid-corridor point between S2 (17.445) and S3 (17.450):
    // UP bus projects next stop = S3 (index 2); DOWN bus projects next stop = S2 (index 2 in reversed list)
    const midBusPos = { lat: 17.4475, lng: 78.3803 };

    const upStopsCoords = upGeo!.stops.map((s) => gtfs.stops.get(s.stopId)!);
    const downStopsCoords = downGeo!.stops.map((s) => gtfs.stops.get(s.stopId)!);

    const upProj = findNextStopIndexOnShape({
      busPos: midBusPos,
      stops: upStopsCoords,
      shape: upGeo!.shape!,
    });
    const downProj = findNextStopIndexOnShape({
      busPos: midBusPos,
      stops: downStopsCoords,
      shape: downGeo!.shape!,
    });

    expect(upProj.busAlongMeters).not.toBeNull();
    expect(downProj.busAlongMeters).not.toBeNull();
    expect(upStopsCoords[upProj.currentStopIndex].id).toBe("S3");
    expect(downStopsCoords[downProj.currentStopIndex].id).toBe("S2");

    // Trails along each trip's own shape follow the respective carriageway
    const upTrail = extractRouteTrailSubpath(
      [
        { lat: 17.4410, lng: 78.3800 },
        { lat: 17.4440, lng: 78.3800 },
        { lat: 17.4475, lng: 78.3800 },
      ],
      buildPolylineMetrics(upGeo!.shape!)
    );
    const downTrail = extractRouteTrailSubpath(
      [
        { lat: 17.4540, lng: 78.3806 },
        { lat: 17.4510, lng: 78.3806 },
        { lat: 17.4475, lng: 78.3806 },
      ],
      buildPolylineMetrics(downGeo!.shape!)
    );
    expect(upTrail).not.toBeNull();
    expect(downTrail).not.toBeNull();
    expect(upTrail![0].lat).toBeLessThan(upTrail![upTrail!.length - 1].lat);
    expect(downTrail![0].lat).toBeGreaterThan(downTrail![downTrail!.length - 1].lat);
  });

  test("unmatched bus infers direction from last 3 pings only when clear and refuses when ambiguous", () => {
    const { candidates } = createBidirectionalFixture();

    // 1. Clear UP movement along UP shape -> picks direction 0
    const upPings = [
      { lat: 17.4410, lng: 78.3800 },
      { lat: 17.4440, lng: 78.3800 },
      { lat: 17.4480, lng: 78.3800 },
    ];
    const inferredUp = inferDirectionFromPings(upPings, candidates);
    expect(inferredUp).not.toBeNull();
    expect(inferredUp!.directionId).toBe(0);
    expect(inferredUp!.shapeId).toBe("SH_UP");

    // 2. Clear DOWN movement along DOWN shape -> picks direction 1
    const downPings = [
      { lat: 17.4540, lng: 78.3806 },
      { lat: 17.4510, lng: 78.3806 },
      { lat: 17.4470, lng: 78.3806 },
    ];
    const inferredDown = inferDirectionFromPings(downPings, candidates);
    expect(inferredDown).not.toBeNull();
    expect(inferredDown!.directionId).toBe(1);
    expect(inferredDown!.shapeId).toBe("SH_DOWN");

    // 3. Fewer than 3 pings -> ambiguous -> null (do not project)
    expect(inferDirectionFromPings(upPings.slice(0, 2), candidates)).toBeNull();

    // 4. Stationary pings (< 25m progress) -> ambiguous -> null
    const stationaryPings = [
      { lat: 17.4450, lng: 78.3800 },
      { lat: 17.44502, lng: 78.3800 },
      { lat: 17.44505, lng: 78.3800 },
    ];
    expect(inferDirectionFromPings(stationaryPings, candidates)).toBeNull();

    // 5. Off-route pings (> 250m away) -> null
    const offRoutePings = [
      { lat: 17.4410, lng: 78.3950 },
      { lat: 17.4440, lng: 78.3950 },
      { lat: 17.4480, lng: 78.3950 },
    ];
    expect(inferDirectionFromPings(offRoutePings, candidates)).toBeNull();

    // 6. Overlapping two candidates moving in the SAME direction within 5m -> ambiguous -> null
    const overlappingCandidates: DirectionCandidate[] = [
      candidates[0],
      {
        routeId: "R210_ALT",
        directionId: 1,
        shapeId: "SH_OVERLAP",
        shape: candidates[0].shape.map((pt) => ({ lat: pt.lat, lng: pt.lng + 0.00004 })),
        stops: candidates[0].stops,
      },
    ];
    expect(inferDirectionFromPings(upPings, overlappingCandidates)).toBeNull();
  });

  test("never projects onto straight lines connecting stops when shape is missing", () => {
    const stops = [
      { lat: 17.4400, lng: 78.3800 },
      { lat: 17.4450, lng: 78.3800 },
      { lat: 17.4500, lng: 78.3800 },
    ];
    const noShape = findNextStopIndexOnShape({
      busPos: { lat: 17.4425, lng: 78.3800 },
      stops,
      shape: [],
    });
    expect(noShape.busAlongMeters).toBeNull();
    expect(noShape.stopAlongMeters).toEqual([]);
  });

  test("prebuilt static GTFS loads synchronously, stays under 5 MB per file, and preserves bidirectional TGSRTC routes", () => {
    const gtfs = getGtfsStaticIfReady();
    const stats = getGtfsStaticStats();

    expect(gtfs).not.toBeNull();
    expect(stats.loaded).toBe(true);
    expect(stats.builtAt).toBeTruthy();
    expect(stats.routesCount).toBeGreaterThan(1000);
    expect(stats.stopsCount).toBeGreaterThan(1000);
    expect(stats.shapesCount).toBeGreaterThan(500);

    // Verify every generated JSON file in frontend/src/data/gtfs/ is strictly under 5 MB
    const dataDir = path.resolve(__dirname, "..", "..", "data", "gtfs");
    const walkJsonFiles = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkJsonFiles(full));
        else if (entry.name.endsWith(".json")) out.push(full);
      }
      return out;
    };
    const jsonFiles = walkJsonFiles(dataDir);
    expect(jsonFiles.length).toBeGreaterThanOrEqual(6);
    for (const file of jsonFiles) {
      const bytes = fs.statSync(file).size;
      expect(bytes).toBeLessThan(5 * 1024 * 1024);
    }

    // Verify a real bidirectional route in the prebuilt TGSRTC dataset has distinct up/down shapes & stop orders
    let foundBidirectional = false;
    for (const routeId of gtfs!.routes.keys()) {
      if (!gtfs!.hasRouteData(routeId)) continue;
      const bundle = gtfs!.getRouteBundle(routeId);
      if (!bundle) continue;
      const d0 = bundle.directions.get(0);
      const d1 = bundle.directions.get(1);
      if (
        d0?.shape &&
        d1?.shape &&
        d0.shapeId !== d1.shapeId &&
        d0.stops.length >= 3 &&
        d1.stops.length >= 3 &&
        d0.stops[0].stopId !== d1.stops[0].stopId
      ) {
        foundBidirectional = true;
        break;
      }
    }
    expect(foundBidirectional).toBe(true);
  });
});
