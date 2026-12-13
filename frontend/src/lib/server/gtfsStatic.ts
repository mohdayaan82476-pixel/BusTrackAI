import fs from "node:fs";
import path from "node:path";
import { LatLng } from "@/types/transit";
import { normalizeText } from "@/lib/server/etaEngine";
import {
  buildPolylineMetrics,
  projectPointOntoPolyline,
} from "@/lib/smoothMotionEngine";

export interface GtfsRoute {
  routeId: string;
  shortName: string;
  longName: string;
  origin: string;
  destination: string;
}

export interface GtfsStop {
  id: string;
  name: string;
  lat: number;
  lng: number;
  normName: string;
}

export interface CanonicalStopEntry {
  stopId: string;
  seq: number;
  offsetSec: number;
  shapeDistTraveled: number | null;
}

export interface TripFrequencyWindow {
  startSec: number;
  endSec: number;
  headwaySec: number;
}

export interface RouteDirectionData {
  directionId: 0 | 1;
  shapeId: string | null;
  stops: CanonicalStopEntry[];
  shape: LatLng[] | null;
}

export interface RouteBundle {
  routeId: string;
  directions: Map<0 | 1, RouteDirectionData>;
  variantsByShapeId: Map<string, CanonicalStopEntry[]>;
  shapesById: Map<string, LatLng[]>;
}

export interface DirectionCandidate {
  routeId: string;
  directionId: 0 | 1;
  shapeId: string;
  shape: LatLng[];
  stops: CanonicalStopEntry[];
}

export interface InferredDirectionResult extends DirectionCandidate {
  meanCrossTrackM: number;
  netForwardM: number;
}

export interface MatchedTripDirectionEvaluation {
  status: "normal" | "switched" | "suppressed";
  netProgressOnTripMeters: number | null;
  evaluatedPingCount: number;
  evaluatedSpanSec: number;
  switchedCandidate: DirectionCandidate | null;
}

export interface GtfsBuildCounts {
  routes: number;
  stops: number;
  hyderabadStops: number;
  trips: number;
  shapes: number;
  rawShapes: number;
  skippedInvalidShapes: number;
  routeDirections: number;
}

interface GtfsMetaJson {
  version: number;
  builtAt: string;
  sourceUrl: string;
  counts: GtfsBuildCounts;
  storage: {
    tripsSharded: boolean;
    tripsShardCount: number;
    routeDataShards: number;
    hasFrequencies: boolean;
  };
}

interface ShardIndexJson {
  shardCount: number;
  routeToShard: Record<string, number>;
  keyToShard?: Record<string, number>;
}

type CompactStopTuple = [string, number, number, number | null];
interface RawRouteBundleJson {
  dirs: Record<
    string,
    {
      shapeId: string | null;
      stops: CompactStopTuple[];
    }
  >;
  variants: Record<string, CompactStopTuple[]>;
  shapes: Record<string, Array<[number, number]>>;
}

export interface GtfsStaticData {
  builtAt: string;
  loadedAtMs: number;
  staticLoadMs: number;
  sourceUrl: string;
  counts: GtfsBuildCounts;
  routes: Map<string, GtfsRoute>;
  routeIdsByShortName: Map<string, string[]>;
  stops: Map<string, GtfsStop>;
  hyderabadStops: GtfsStop[];
  trips: Map<string, { routeId: string; directionId: 0 | 1; shapeId: string | null }>;
  tripWindows: Map<string, [number, number]>;
  tripFrequencies: Map<string, TripFrequencyWindow[]>;
  routeFirstTripStartSec: Map<string, number>;
  routeLastTripEndSec: Map<string, number>;
  routeDepartures: Map<string, number[]>;
  stopToRoutes: Map<string, string[]>;
  totalRouteDataShards: number;
  getLoadedShardCount: () => number;
  /** Lazy-loads the direction & shape bundle for a specific routeId. */
  getRouteBundle: (routeId: string) => RouteBundle | null;
  /** Lazy-loads a validated full-resolution simplified shape by shapeId. */
  getShapeById: (shapeId: string) => LatLng[] | null;
  /** Returns true if this route has direction/stop data in the prebuilt index. */
  hasRouteData: (routeId: string) => boolean;
}

interface GtfsStaticGlobalStore {
  data: GtfsStaticData | null;
  lastError: string | null;
}

const GLOBAL_KEY = "__SMARTBUS_GTFS_STATIC_BUILDTIME_V3__";

function getStore(): GtfsStaticGlobalStore {
  const g = globalThis as unknown as Record<string, GtfsStaticGlobalStore | undefined>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      data: null,
      lastError: null,
    };
  }
  return g[GLOBAL_KEY]!;
}

export function getGtfsStaticUrl(): string {
  return (
    process.env.GTFS_STATIC_URL?.trim() ||
    process.env.TGSRTC_GTFS_ZIP_URL?.trim() ||
    "https://maps.reclaim.city/gtfs/tgsrtc.zip"
  );
}

function resolveGtfsDataDir(): string {
  const candidates = [
    path.resolve(process.cwd(), "src", "data", "gtfs"),
    path.resolve(process.cwd(), "frontend", "src", "data", "gtfs"),
    path.resolve(__dirname, "..", "..", "data", "gtfs"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "meta.json"))) {
      return dir;
    }
  }
  throw new Error(
    `Prebuilt GTFS data not found. Run "npm run build:gtfs" to generate frontend/src/data/gtfs/. Checked: ${candidates.join(", ")}`
  );
}

function readJsonSync<T>(filePath: string): T {
  const raw = fs.readFileSync(filePath, "utf8");
  return JSON.parse(raw) as T;
}

function hydrateStopTuples(tuples: CompactStopTuple[] | undefined): CanonicalStopEntry[] {
  if (!Array.isArray(tuples)) return [];
  return tuples.map(([stopId, seq, offsetSec, shapeDistTraveled]) => ({
    stopId,
    seq,
    offsetSec,
    shapeDistTraveled:
      typeof shapeDistTraveled === "number" && Number.isFinite(shapeDistTraveled)
        ? shapeDistTraveled
        : null,
  }));
}

function hydrateShapeCoords(coords: Array<[number, number]> | undefined): LatLng[] | null {
  if (!Array.isArray(coords) || coords.length < 2) return null;
  return coords.map(([lat, lng]) => ({ lat, lng }));
}

function hydrateRouteBundle(routeId: string, raw: RawRouteBundleJson): RouteBundle {
  const shapesById = new Map<string, LatLng[]>();
  for (const [sid, pts] of Object.entries(raw.shapes || {})) {
    const hydrated = hydrateShapeCoords(pts);
    if (hydrated) shapesById.set(sid, hydrated);
  }

  const variantsByShapeId = new Map<string, CanonicalStopEntry[]>();
  for (const [sid, tuples] of Object.entries(raw.variants || {})) {
    variantsByShapeId.set(sid, hydrateStopTuples(tuples));
  }

  const directions = new Map<0 | 1, RouteDirectionData>();
  for (const [dirKey, d] of Object.entries(raw.dirs || {})) {
    const directionId: 0 | 1 = dirKey === "1" ? 1 : 0;
    const shapeId = d.shapeId ?? null;
    directions.set(directionId, {
      directionId,
      shapeId,
      stops: hydrateStopTuples(d.stops),
      shape: shapeId ? shapesById.get(shapeId) ?? null : null,
    });
  }

  return {
    routeId,
    directions,
    variantsByShapeId,
    shapesById,
  };
}

/**
 * Loads the prebuilt compact GTFS JSON metadata & core indexes synchronously
 * from frontend/src/data/gtfs/ (no runtime zip download or parsing), and sets up
 * lazy per-route shard loading for route shapes & directional stop lists.
 */
function loadPrebuiltGtfsSync(): GtfsStaticData {
  const loadStartMs = Date.now();
  const dataDir = resolveGtfsDataDir();
  const meta = readJsonSync<GtfsMetaJson>(path.join(dataDir, "meta.json"));

  // 1. Routes
  const rawRoutes = readJsonSync<
    Record<
      string,
      [string, string, string, string, number | null, number | null, number[]]
    >
  >(path.join(dataDir, "routes.json"));

  const routes = new Map<string, GtfsRoute>();
  const routeIdsByShortName = new Map<string, string[]>();
  const routeFirstTripStartSec = new Map<string, number>();
  const routeLastTripEndSec = new Map<string, number>();
  const routeDepartures = new Map<string, number[]>();

  for (const [routeId, tuple] of Object.entries(rawRoutes)) {
    const [shortName, longName, origin, destination, firstSec, lastSec, deps] = tuple;
    routes.set(routeId, {
      routeId,
      shortName,
      longName,
      origin,
      destination,
    });
    const normShort = normalizeText(shortName);
    const list = routeIdsByShortName.get(normShort);
    if (list) list.push(routeId);
    else routeIdsByShortName.set(normShort, [routeId]);

    if (typeof firstSec === "number") routeFirstTripStartSec.set(routeId, firstSec);
    if (typeof lastSec === "number") routeLastTripEndSec.set(routeId, lastSec);
    if (Array.isArray(deps) && deps.length > 0) routeDepartures.set(routeId, deps);
  }

  // 2. Stops
  const rawStops = readJsonSync<Record<string, [string, number, number, number]>>(
    path.join(dataDir, "stops.json")
  );
  const stops = new Map<string, GtfsStop>();
  const hyderabadStops: GtfsStop[] = [];
  for (const [id, tuple] of Object.entries(rawStops)) {
    const [name, lat, lng, isHyd] = tuple;
    const stop: GtfsStop = {
      id,
      name,
      lat,
      lng,
      normName: normalizeText(name),
    };
    stops.set(id, stop);
    if (isHyd === 1) hyderabadStops.push(stop);
  }

  // 3. Stop -> Routes index
  const rawStopRoutes = readJsonSync<Record<string, string[]>>(
    path.join(dataDir, "stop-routes.json")
  );
  const stopToRoutes = new Map<string, string[]>();
  for (const [stopId, rids] of Object.entries(rawStopRoutes)) {
    stopToRoutes.set(stopId, rids);
  }

  // 4. Trips (trip_id -> routeId, directionId, shapeId + time window)
  const trips = new Map<
    string,
    { routeId: string; directionId: 0 | 1; shapeId: string | null }
  >();
  const tripWindows = new Map<string, [number, number]>();

  const ingestTripMap = (
    raw: Record<string, [string, number, string | null, number | null, number | null]>
  ) => {
    for (const [tripId, tuple] of Object.entries(raw)) {
      const [routeId, dirNum, shapeId, firstSec, lastSec] = tuple;
      trips.set(tripId, {
        routeId,
        directionId: dirNum === 1 ? 1 : 0,
        shapeId: shapeId || null,
      });
      if (typeof firstSec === "number" && typeof lastSec === "number") {
        tripWindows.set(tripId, [firstSec, lastSec]);
      }
    }
  };

  if (meta.storage.tripsSharded) {
    const tIndex = readJsonSync<ShardIndexJson>(
      path.join(dataDir, "trips-shards", "index.json")
    );
    for (let i = 0; i < tIndex.shardCount; i++) {
      const shardFile = path.join(
        dataDir,
        "trips-shards",
        `shard-${String(i).padStart(2, "0")}.json`
      );
      const bucketMap = readJsonSync<
        Record<
          string,
          Record<string, [string, number, string | null, number | null, number | null]>
        >
      >(shardFile);
      for (const routeTrips of Object.values(bucketMap)) {
        ingestTripMap(routeTrips);
      }
    }
  } else {
    const rawTrips = readJsonSync<
      Record<string, [string, number, string | null, number | null, number | null]>
    >(path.join(dataDir, "trips.json"));
    ingestTripMap(rawTrips);
  }

  // 5. Frequencies (if present)
  const tripFrequencies = new Map<string, TripFrequencyWindow[]>();
  if (meta.storage.hasFrequencies) {
    const freqPath = path.join(dataDir, "frequencies.json");
    if (fs.existsSync(freqPath)) {
      const rawFreq = readJsonSync<Record<string, Array<[number, number, number]>>>(
        freqPath
      );
      for (const [tripId, arr] of Object.entries(rawFreq)) {
        tripFrequencies.set(
          tripId,
          arr.map(([startSec, endSec, headwaySec]) => ({
            startSec,
            endSec,
            headwaySec,
          }))
        );
      }
    }
  }

  // 6. Lazy-loaded route-data shards (directions, ordered stops, and full-res RDP shapes)
  const routeDataDir = path.join(dataDir, "route-data");
  const routeDataIndex = readJsonSync<ShardIndexJson>(
    path.join(routeDataDir, "index.json")
  );
  const loadedShardCache = new Map<number, Record<string, RawRouteBundleJson>>();
  const hydratedRouteCache = new Map<string, RouteBundle>();
  const hydratedShapeCache = new Map<string, LatLng[]>();

  const loadRouteDataShard = (shardIdx: number): Record<string, RawRouteBundleJson> => {
    const cached = loadedShardCache.get(shardIdx);
    if (cached) return cached;
    const shardPath = path.join(
      routeDataDir,
      `shard-${String(shardIdx).padStart(2, "0")}.json`
    );
    const parsed = readJsonSync<Record<string, RawRouteBundleJson>>(shardPath);
    loadedShardCache.set(shardIdx, parsed);
    return parsed;
  };

  const getRouteBundle = (routeId: string): RouteBundle | null => {
    const cached = hydratedRouteCache.get(routeId);
    if (cached) return cached;
    const shardIdx = routeDataIndex.routeToShard[routeId];
    if (typeof shardIdx !== "number") return null;
    const shard = loadRouteDataShard(shardIdx);
    const raw = shard[routeId];
    if (!raw) return null;
    const hydrated = hydrateRouteBundle(routeId, raw);
    hydratedRouteCache.set(routeId, hydrated);
    for (const [sid, pts] of hydrated.shapesById.entries()) {
      hydratedShapeCache.set(sid, pts);
    }
    return hydrated;
  };

  const getShapeById = (shapeId: string): LatLng[] | null => {
    const cached = hydratedShapeCache.get(shapeId);
    if (cached) return cached;
    const shardIdx = routeDataIndex.keyToShard?.[shapeId];
    if (typeof shardIdx !== "number") return null;
    const shard = loadRouteDataShard(shardIdx);
    for (const [rid, raw] of Object.entries(shard)) {
      if (raw.shapes && raw.shapes[shapeId]) {
        const hydrated = hydrateShapeCoords(raw.shapes[shapeId]);
        if (hydrated) {
          hydratedShapeCache.set(shapeId, hydrated);
          // Warm route cache lazily only when needed
          if (!hydratedRouteCache.has(rid)) {
            hydratedRouteCache.set(rid, hydrateRouteBundle(rid, raw));
          }
          return hydrated;
        }
      }
    }
    return null;
  };

  const hasRouteData = (routeId: string): boolean =>
    typeof routeDataIndex.routeToShard[routeId] === "number";

  return {
    builtAt: meta.builtAt,
    loadedAtMs: Date.now(),
    staticLoadMs: Math.max(1, Date.now() - loadStartMs),
    sourceUrl: meta.sourceUrl,
    counts: meta.counts,
    routes,
    routeIdsByShortName,
    stops,
    hyderabadStops,
    trips,
    tripWindows,
    tripFrequencies,
    routeFirstTripStartSec,
    routeLastTripEndSec,
    routeDepartures,
    stopToRoutes,
    totalRouteDataShards: routeDataIndex.shardCount,
    getLoadedShardCount: () => loadedShardCache.size,
    getRouteBundle,
    getShapeById,
    hasRouteData,
  };
}

/**
 * Resolves the exact shape, direction, and ordered stop list for a matched trip_id.
 * Never fabricates a straight-line shape between stops if the trip's shape is missing/invalid.
 */
export function resolveTripShapeAndStops(
  gtfs: GtfsStaticData | null | undefined,
  tripId: string | null | undefined
): {
  routeId: string;
  directionId: 0 | 1;
  shapeId: string | null;
  shape: LatLng[] | null;
  stops: CanonicalStopEntry[];
} | null {
  if (!gtfs || !tripId) return null;
  const trip = gtfs.trips.get(tripId);
  if (!trip) return null;

  const bundle = gtfs.getRouteBundle(trip.routeId);
  if (!bundle) {
    return {
      routeId: trip.routeId,
      directionId: trip.directionId,
      shapeId: trip.shapeId,
      shape: trip.shapeId ? gtfs.getShapeById(trip.shapeId) : null,
      stops: [],
    };
  }

  const dirData =
    bundle.directions.get(trip.directionId) ??
    bundle.directions.get(0) ??
    bundle.directions.get(1) ??
    null;

  const exactShape =
    (trip.shapeId ? bundle.shapesById.get(trip.shapeId) ?? gtfs.getShapeById(trip.shapeId) : null) ??
    dirData?.shape ??
    null;

  const exactStops =
    (trip.shapeId ? bundle.variantsByShapeId.get(trip.shapeId) : undefined) ??
    dirData?.stops ??
    [];

  return {
    routeId: trip.routeId,
    directionId: trip.directionId,
    shapeId: trip.shapeId ?? dirData?.shapeId ?? null,
    shape: exactShape,
    stops: exactStops,
  };
}

/**
 * Resolves a specific shape & ordered stop list by routeId + shapeId (used when a
 * matched trip was switched onto a sibling direction shape so timeline/map match).
 */
export function resolveShapeAndStopsById(
  gtfs: GtfsStaticData | null | undefined,
  routeId: string | null | undefined,
  shapeId: string | null | undefined,
  preferredDirectionId: 0 | 1 | null = null
): {
  routeId: string;
  directionId: 0 | 1;
  shapeId: string;
  shape: LatLng[];
  stops: CanonicalStopEntry[];
} | null {
  if (!gtfs || !shapeId) return null;
  const routeIds = new Set<string>();
  if (routeId) {
    routeIds.add(routeId);
    const r = gtfs.routes.get(routeId);
    if (r?.shortName) {
      const siblings = gtfs.routeIdsByShortName.get(normalizeText(r.shortName)) ?? [];
      for (const s of siblings) routeIds.add(s);
    }
  }

  for (const rid of routeIds) {
    const bundle = gtfs.getRouteBundle(rid);
    if (!bundle) continue;
    const shape = bundle.shapesById.get(shapeId);
    if (!shape || shape.length < 2) continue;

    for (const dirData of bundle.directions.values()) {
      if (dirData.shapeId === shapeId) {
        return {
          routeId: rid,
          directionId: dirData.directionId,
          shapeId,
          shape,
          stops: dirData.stops,
        };
      }
    }

    const variantStops = bundle.variantsByShapeId.get(shapeId);
    if (variantStops && variantStops.length > 0) {
      return {
        routeId: rid,
        directionId: preferredDirectionId ?? 0,
        shapeId,
        shape,
        stops: variantStops,
      };
    }
  }

  const shape = gtfs.getShapeById(shapeId);
  if (shape && shape.length >= 2) {
    return {
      routeId: routeId ?? "",
      directionId: preferredDirectionId ?? 0,
      shapeId,
      shape,
      stops: [],
    };
  }
  return null;
}

/**
 * Collects all valid directional shape candidates for a routeId (and sibling routeIds
 * sharing the same route_short_name when both directions live under different routeIds).
 */
export function getDirectionCandidatesForRoute(
  gtfs: GtfsStaticData | null | undefined,
  routeId: string | null | undefined,
  includeShortNameSiblings = true
): DirectionCandidate[] {
  if (!gtfs || !routeId) return [];
  const routeIds = new Set<string>([routeId]);
  if (includeShortNameSiblings) {
    const r = gtfs.routes.get(routeId);
    if (r?.shortName) {
      const siblings = gtfs.routeIdsByShortName.get(normalizeText(r.shortName)) ?? [];
      for (const s of siblings) routeIds.add(s);
    }
  }

  const candidates: DirectionCandidate[] = [];
  const seenShapeIds = new Set<string>();

  for (const rid of routeIds) {
    const bundle = gtfs.getRouteBundle(rid);
    if (!bundle) continue;
    for (const dirData of bundle.directions.values()) {
      if (!dirData.shapeId || !dirData.shape || dirData.shape.length < 2) continue;
      const key = `${rid}|${dirData.directionId}|${dirData.shapeId}`;
      if (seenShapeIds.has(key)) continue;
      seenShapeIds.add(key);
      candidates.push({
        routeId: rid,
        directionId: dirData.directionId,
        shapeId: dirData.shapeId,
        shape: dirData.shape,
        stops: dirData.stops,
      });
    }
    // Also include any additional valid variant shapes on this route bundle
    for (const [sid, pts] of bundle.shapesById.entries()) {
      if (pts.length < 2) continue;
      const alreadyIncluded = candidates.some(
        (c) => c.routeId === rid && c.shapeId === sid
      );
      if (alreadyIncluded) continue;
      const variantStops = bundle.variantsByShapeId.get(sid) ?? [];
      candidates.push({
        routeId: rid,
        directionId: 0,
        shapeId: sid,
        shape: pts,
        stops: variantStops,
      });
    }
  }

  return candidates;
}

/**
 * Checks whether an exact-trip-matched bus is actually moving backwards along its
 * matched trip shape:
 * - Evaluates the shortest suffix of >= 3 pings spanning >= 180 seconds (3+ minutes).
 * - If net progress along the trip shape is < -150 m (moving backwards > 150 m):
 *   - Tests sibling direction shapes of the same route (excluding the trip's own shape).
 *   - Switches ONLY if a sibling shows clear forward progress (>= 50 m net forward,
 *     no step backwards > 30 m) AND every evaluated ping sits within 50 m of it.
 *   - If no sibling clearly qualifies (or two directions are tied), returns "suppressed"
 *     so callers show raw position with no snapping, no next stop, and no ETA.
 */
export function evaluateMatchedTripDirection(params: {
  pings: Array<{ tsUnix: number; lat: number; lng: number }>;
  tripShape: LatLng[] | null;
  tripShapeId: string | null;
  siblingCandidates: DirectionCandidate[] | (() => DirectionCandidate[]);
}): MatchedTripDirectionEvaluation {
  const { pings, tripShape, tripShapeId, siblingCandidates } = params;

  if (!Array.isArray(pings) || pings.length < 3 || !tripShape || tripShape.length < 2) {
    return {
      status: "normal",
      netProgressOnTripMeters: null,
      evaluatedPingCount: Array.isArray(pings) ? pings.length : 0,
      evaluatedSpanSec: 0,
      switchedCandidate: null,
    };
  }

  // Deduplicate by timestamp and sort ascending
  const byTs = new Map<number, { tsUnix: number; lat: number; lng: number }>();
  for (const p of pings) {
    if (
      p &&
      Number.isFinite(p.tsUnix) &&
      Number.isFinite(p.lat) &&
      Number.isFinite(p.lng)
    ) {
      byTs.set(p.tsUnix, p);
    }
  }
  const ordered = Array.from(byTs.values()).sort((a, b) => a.tsUnix - b.tsUnix);
  if (ordered.length < 3) {
    return {
      status: "normal",
      netProgressOnTripMeters: null,
      evaluatedPingCount: ordered.length,
      evaluatedSpanSec: 0,
      switchedCandidate: null,
    };
  }

  const latest = ordered[ordered.length - 1];
  // Find shortest suffix with >= 3 pings and span >= 180 seconds (3 minutes)
  let startIdx = -1;
  for (let i = ordered.length - 3; i >= 0; i--) {
    if (latest.tsUnix - ordered[i].tsUnix >= 180) {
      startIdx = i;
      break;
    }
  }

  if (startIdx < 0) {
    return {
      status: "normal",
      netProgressOnTripMeters: null,
      evaluatedPingCount: ordered.length,
      evaluatedSpanSec: latest.tsUnix - ordered[0].tsUnix,
      switchedCandidate: null,
    };
  }

  const windowPings = ordered.slice(startIdx);
  const spanSec = latest.tsUnix - windowPings[0].tsUnix;

  const tripMetrics = buildPolylineMetrics(tripShape);
  if (!tripMetrics) {
    return {
      status: "normal",
      netProgressOnTripMeters: null,
      evaluatedPingCount: windowPings.length,
      evaluatedSpanSec: spanSec,
      switchedCandidate: null,
    };
  }

  const tripProjections = windowPings.map((p) =>
    projectPointOntoPolyline({ lat: p.lat, lng: p.lng }, tripMetrics)
  );
  const netProgressOnTripMeters =
    tripProjections[tripProjections.length - 1].distAlongMeters -
    tripProjections[0].distAlongMeters;

  // Only flag wrong-way when net backwards movement exceeds 150 m
  if (netProgressOnTripMeters >= -150) {
    return {
      status: "normal",
      netProgressOnTripMeters,
      evaluatedPingCount: windowPings.length,
      evaluatedSpanSec: spanSec,
      switchedCandidate: null,
    };
  }

  // Bus moved backwards > 150 m over 3+ min: lazily resolve & test sibling shapes of the same route
  const resolvedSiblings =
    typeof siblingCandidates === "function" ? siblingCandidates() : siblingCandidates;
  const qualifying: Array<{
    candidate: DirectionCandidate;
    meanCrossTrackM: number;
    maxCrossTrackM: number;
    netForwardM: number;
  }> = [];

  for (const cand of resolvedSiblings) {
    if (!cand.shape || cand.shape.length < 2) continue;
    if (tripShapeId && cand.shapeId === tripShapeId) continue;

    const candMetrics = buildPolylineMetrics(cand.shape);
    if (!candMetrics) continue;

    const projs = windowPings.map((p) =>
      projectPointOntoPolyline({ lat: p.lat, lng: p.lng }, candMetrics)
    );

    let maxCrossTrackM = 0;
    let sumCrossTrackM = 0;
    let hasBacktrackStep = false;
    for (let i = 0; i < projs.length; i++) {
      const ct = projs[i].crossTrackMeters;
      if (ct > maxCrossTrackM) maxCrossTrackM = ct;
      sumCrossTrackM += ct;
      if (i > 0 && projs[i].distAlongMeters - projs[i - 1].distAlongMeters < -30) {
        hasBacktrackStep = true;
      }
    }

    // Strict criteria: every evaluated ping must sit within 50 m of sibling shape
    if (maxCrossTrackM > 50) continue;

    const netForwardM =
      projs[projs.length - 1].distAlongMeters - projs[0].distAlongMeters;
    // Must show real forward progress along the sibling shape
    if (netForwardM < 50 || hasBacktrackStep) continue;

    qualifying.push({
      candidate: cand,
      meanCrossTrackM: sumCrossTrackM / projs.length,
      maxCrossTrackM,
      netForwardM,
    });
  }

  if (qualifying.length === 0) {
    return {
      status: "suppressed",
      netProgressOnTripMeters,
      evaluatedPingCount: windowPings.length,
      evaluatedSpanSec: spanSec,
      switchedCandidate: null,
    };
  }

  qualifying.sort((a, b) => {
    if (Math.abs(a.meanCrossTrackM - b.meanCrossTrackM) > 5) {
      return a.meanCrossTrackM - b.meanCrossTrackM;
    }
    return b.netForwardM - a.netForwardM;
  });

  const best = qualifying[0];
  if (qualifying.length > 1) {
    const second = qualifying[1];
    const isDifferentDirection =
      second.candidate.directionId !== best.candidate.directionId;
    if (
      isDifferentDirection &&
      second.meanCrossTrackM <= best.meanCrossTrackM + 10 &&
      second.netForwardM >= best.netForwardM * 0.7
    ) {
      return {
        status: "suppressed",
        netProgressOnTripMeters,
        evaluatedPingCount: windowPings.length,
        evaluatedSpanSec: spanSec,
        switchedCandidate: null,
      };
    }
  }

  return {
    status: "switched",
    netProgressOnTripMeters,
    evaluatedPingCount: windowPings.length,
    evaluatedSpanSec: spanSec,
    switchedCandidate: best.candidate,
  };
}

/**
 * For a bus with NO exact trip match, infers its direction by evaluating candidate
 * directional shapes against the bus's last 3 pings:
 * - Requires at least 3 pings with net forward movement along the shape (>= 25 m)
 *   and non-backtracking progression across all 3 pings.
 * - Rejects shapes where mean cross-track error > 250 m or max error > 350 m.
 * - Returns null (do NOT project) whenever the direction is ambiguous (e.g., < 3 pings,
 *   stationary, off-route, or two distinct directions match within 25 m of each other).
 */
export function inferDirectionFromPings(
  pings: Array<{ lat: number; lng: number }>,
  candidates: DirectionCandidate[]
): InferredDirectionResult | null {
  if (!Array.isArray(pings) || pings.length < 3 || candidates.length === 0) {
    return null;
  }

  const last3 = pings.slice(-3);
  if (
    last3.some(
      (p) => !p || !Number.isFinite(p.lat) || !Number.isFinite(p.lng)
    )
  ) {
    return null;
  }

  const scored: InferredDirectionResult[] = [];

  for (const cand of candidates) {
    const metrics = buildPolylineMetrics(cand.shape);
    if (!metrics) continue;

    const p0 = projectPointOntoPolyline(last3[0], metrics);
    const p1 = projectPointOntoPolyline(last3[1], metrics);
    const p2 = projectPointOntoPolyline(last3[2], metrics);

    const meanCrossTrackM =
      (p0.crossTrackMeters + p1.crossTrackMeters + p2.crossTrackMeters) / 3;
    const maxCrossTrackM = Math.max(
      p0.crossTrackMeters,
      p1.crossTrackMeters,
      p2.crossTrackMeters
    );

    if (meanCrossTrackM > 250 || maxCrossTrackM > 350) continue;

    const step1 = p1.distAlongMeters - p0.distAlongMeters;
    const step2 = p2.distAlongMeters - p1.distAlongMeters;
    const netForwardM = p2.distAlongMeters - p0.distAlongMeters;

    // Must move forward along this direction without major backtracking
    if (netForwardM < 25 || step1 < -20 || step2 < -20) continue;

    scored.push({
      ...cand,
      meanCrossTrackM,
      netForwardM,
    });
  }

  if (scored.length === 0) return null;

  scored.sort((a, b) => {
    if (Math.abs(a.meanCrossTrackM - b.meanCrossTrackM) > 10) {
      return a.meanCrossTrackM - b.meanCrossTrackM;
    }
    return b.netForwardM - a.netForwardM;
  });

  const best = scored[0];
  if (scored.length > 1) {
    const second = scored[1];
    const isDifferentDirection =
      second.directionId !== best.directionId ||
      second.shapeId !== best.shapeId;
    if (
      isDifferentDirection &&
      second.meanCrossTrackM <= best.meanCrossTrackM + 25 &&
      second.netForwardM >= best.netForwardM * 0.7
    ) {
      // Ambiguous between two shapes/directions: refuse to project
      return null;
    }
  }

  return best;
}

/**
 * Synchronous instant loader backed by prebuilt frontend/src/data/gtfs/ JSON files.
 */
export function getGtfsStaticIfReady(): GtfsStaticData | null {
  const store = getStore();
  if (store.data) return store.data;
  try {
    store.data = loadPrebuiltGtfsSync();
    store.lastError = null;
    return store.data;
  } catch (err: unknown) {
    console.error(
      "[GTFS Static] Failed to load prebuilt GTFS data:",
      err instanceof Error ? err.message : String(err)
    );
    store.lastError = "Prebuilt GTFS data unavailable";
    return null;
  }
}

export function ensureGtfsStaticLoading(): Promise<GtfsStaticData | null> {
  return Promise.resolve(getGtfsStaticIfReady());
}

export async function waitForGtfsStatic(
  _maxWaitMs = 10_000
): Promise<GtfsStaticData | null> {
  void _maxWaitMs;
  return getGtfsStaticIfReady();
}

const dirDeparturesWeakCache = new WeakMap<
  GtfsStaticData,
  Map<string, [number[], number[]]>
>();

/**
 * Returns sorted GTFS scheduled start times (seconds since IST midnight)
 * for a specific `(routeId, directionId)` without scanning trips at startup.
 */
export function getRouteDirectionDepartures(
  gtfs: GtfsStaticData | null | undefined,
  routeId: string,
  directionId: 0 | 1
): number[] {
  if (!gtfs) return [];
  let byRoute = dirDeparturesWeakCache.get(gtfs);
  if (!byRoute) {
    byRoute = new Map();
    for (const [tripId, trip] of gtfs.trips.entries()) {
      const win = gtfs.tripWindows.get(tripId);
      if (!win) continue;
      let pair = byRoute.get(trip.routeId);
      if (!pair) {
        pair = [[], []];
        byRoute.set(trip.routeId, pair);
      }
      const freqs = gtfs.tripFrequencies.get(tripId);
      if (freqs && freqs.length > 0) {
        for (const f of freqs) {
          const step = Math.max(60, f.headwaySec);
          for (let t = f.startSec; t <= f.endSec; t += step) {
            pair[trip.directionId].push(t);
          }
        }
      } else {
        pair[trip.directionId].push(win[0]);
      }
    }
    for (const pair of byRoute.values()) {
      pair[0].sort((a, b) => a - b);
      pair[1].sort((a, b) => a - b);
    }
    dirDeparturesWeakCache.set(gtfs, byRoute);
  }
  const pair = byRoute.get(routeId);
  if (pair && pair[directionId].length > 0) {
    return pair[directionId];
  }
  return gtfs.routeDepartures.get(routeId) ?? [];
}

export function getGtfsStaticStats(): {
  loaded: boolean;
  loading: boolean;
  builtAt: string | null;
  staticLoadMs: number | null;
  loadedRouteShards: number;
  totalRouteShards: number;
  routesCount: number;
  stopsCount: number;
  hyderabadStopsCount: number;
  shapesCount: number;
  rawShapesCount: number;
  skippedInvalidShapes: number;
  routeDirectionsCount: number;
  lastError: string | null;
} {
  const data = getGtfsStaticIfReady();
  const store = getStore();
  return {
    loaded: Boolean(data),
    loading: false,
    builtAt: data?.builtAt ?? null,
    staticLoadMs: data?.staticLoadMs ?? null,
    loadedRouteShards: data?.getLoadedShardCount() ?? 0,
    totalRouteShards: data?.totalRouteDataShards ?? 0,
    routesCount: data?.counts.routes ?? 0,
    stopsCount: data?.counts.stops ?? 0,
    hyderabadStopsCount: data?.counts.hyderabadStops ?? 0,
    shapesCount: data?.counts.shapes ?? 0,
    rawShapesCount: data?.counts.rawShapes ?? 0,
    skippedInvalidShapes: data?.counts.skippedInvalidShapes ?? 0,
    routeDirectionsCount: data?.counts.routeDirections ?? 0,
    lastError: store.lastError,
  };
}

/**
 * Finds the nearest static GTFS stop within maxMeters (default 300 m).
 * Returns null if no static GTFS stop lies within maxMeters or GTFS is unavailable.
 */
export function findNearestStaticStopWithinMeters(
  gtfs: GtfsStaticData | null | undefined,
  lat: number,
  lng: number,
  maxMeters = 300
): { id: string; name: string; distanceM: number } | null {
  if (
    !gtfs ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    !Number.isFinite(maxMeters) ||
    maxMeters <= 0
  ) {
    return null;
  }

  const degMargin = maxMeters / 100_000 + 0.0005;
  const stops = gtfs.hyderabadStops;
  let best: GtfsStop | null = null;
  let bestDistM = maxMeters + 1;

  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const latRad = toRad(lat);
  const cosLat = Math.cos(latRad);

  for (let i = 0; i < stops.length; i++) {
    const st = stops[i];
    if (Math.abs(st.lat - lat) > degMargin || Math.abs(st.lng - lng) > degMargin) {
      continue;
    }
    const dLat = toRad(st.lat - lat);
    const dLng = toRad(st.lng - lng);
    const a =
      Math.sin(dLat / 2) ** 2 +
      cosLat * Math.cos(toRad(st.lat)) * Math.sin(dLng / 2) ** 2;
    const distM = 6_371_000 * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
    if (distM <= maxMeters && distM < bestDistM) {
      bestDistM = distM;
      best = st;
    }
  }

  if (!best) return null;
  return {
    id: best.id,
    name: best.name,
    distanceM: Math.round(bestDistM),
  };
}
