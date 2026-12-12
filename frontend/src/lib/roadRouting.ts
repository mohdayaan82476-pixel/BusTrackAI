import { API_BASE_URL } from "@/lib/api";
import { BusTelemetry, LatLng } from "@/types/transit";

interface CachedRouteEntry {
  origin: LatLng;
  destKey: string;
  path: LatLng[];
  fetchedAt: number;
}

const routeCache = new Map<string, CachedRouteEntry>();
const inFlightRequests = new Map<string, Promise<LatLng[]>>();

const REFETCH_DISTANCE_METERS = 200;
const MIN_COOLDOWN_MS = 10_000;
const CACHE_MAX_AGE_MS = 600_000; // 10 minutes

function haversineMeters(a: LatLng, b: LatLng): number {
  const r = 6_371_000;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const x =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((a.lat * Math.PI) / 180) *
      Math.cos((b.lat * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return 2 * r * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

/**
 * Extract bus current position + upcoming stops for road-snapped routing.
 */
export function buildBusWaypoints(bus: BusTelemetry): LatLng[] {
  const origin: LatLng = { lat: bus.lat, lng: bus.lng };
  const waypoints: LatLng[] = [origin];

  const nextIdx = bus.stops.findIndex(
    (s) => s.name.trim().toLowerCase() === bus.nextStop.trim().toLowerCase()
  );
  const upcomingStops =
    nextIdx >= 0
      ? bus.stops.slice(nextIdx, nextIdx + 5)
      : bus.stops.slice(0, 5);

  for (const stop of upcomingStops) {
    const prev = waypoints[waypoints.length - 1];
    if (haversineMeters(prev, { lat: stop.lat, lng: stop.lng }) > 15) {
      waypoints.push({ lat: stop.lat, lng: stop.lng });
    }
    if (waypoints.length >= 6) break;
  }

  if (waypoints.length < 2 && bus.routePath.length >= 2) {
    for (const pt of bus.routePath.slice(0, 6)) {
      const prev = waypoints[waypoints.length - 1];
      if (haversineMeters(prev, pt) > 15) {
        waypoints.push({ lat: pt.lat, lng: pt.lng });
      }
      if (waypoints.length >= 6) break;
    }
  }

  return waypoints.length >= 2 ? waypoints : bus.routePath;
}

async function fetchBackendRoadGeometry(
  waypoints: LatLng[],
  signal?: AbortSignal
): Promise<LatLng[] | null> {
  if (waypoints.length < 2) return null;
  const coordsParam = waypoints
    .map((pt) => `${pt.lat.toFixed(6)},${pt.lng.toFixed(6)}`)
    .join(";");
  const url = `${API_BASE_URL}/api/v1/route/geometry?coords=${encodeURIComponent(
    coordsParam
  )}`;

  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => timeoutCtrl.abort(), 6500);
  const onParentAbort = () => timeoutCtrl.abort();
  signal?.addEventListener("abort", onParentAbort);

  try {
    const res = await fetch(url, {
      cache: "no-store",
      signal: timeoutCtrl.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      provider?: string;
      points?: LatLng[];
    };
    if (Array.isArray(data.points) && data.points.length >= 2) {
      return data.points;
    }
  } catch {
    // Graceful fallback handled by caller
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  }
  return null;
}

/**
 * Fetch road-snapped driving geometry from FastAPI `/api/v1/route/geometry`
 * with in-memory caching and 200m movement throttling.
 */
export async function getRoadSnappedRoute(
  bus: BusTelemetry,
  signal?: AbortSignal
): Promise<LatLng[]> {
  const waypoints = buildBusWaypoints(bus);
  if (waypoints.length < 2) return bus.routePath;

  const origin = waypoints[0];
  const dest = waypoints[waypoints.length - 1];
  const destKey = `${dest.lat.toFixed(4)},${dest.lng.toFixed(4)}`;
  const now = Date.now();

  const cached = routeCache.get(bus.id);
  if (cached && cached.destKey === destKey) {
    const movedMeters = haversineMeters(cached.origin, origin);
    const ageMs = now - cached.fetchedAt;
    if (
      (movedMeters <= REFETCH_DISTANCE_METERS && ageMs < CACHE_MAX_AGE_MS) ||
      ageMs < MIN_COOLDOWN_MS
    ) {
      return cached.path;
    }
  }

  const existingInFlight = inFlightRequests.get(bus.id);
  if (existingInFlight) {
    return existingInFlight;
  }

  const requestPromise = (async () => {
    const snapped = await fetchBackendRoadGeometry(waypoints, signal);
    const finalPath = snapped && snapped.length >= 2 ? snapped : waypoints;
    if (snapped && snapped.length >= 2) {
      routeCache.set(bus.id, {
        origin,
        destKey,
        path: finalPath,
        fetchedAt: Date.now(),
      });
    }
    return finalPath;
  })().finally(() => {
    inFlightRequests.delete(bus.id);
  });

  inFlightRequests.set(bus.id, requestPromise);
  return requestPromise;
}

export function getCachedRoadRouteSync(busId: string): LatLng[] | null {
  return routeCache.get(busId)?.path ?? null;
}

function computeSegmentBearing(a: LatLng, b: LatLng): number {
  const phi1 = (a.lat * Math.PI) / 180;
  const phi2 = (b.lat * Math.PI) / 180;
  const dLam = ((b.lng - a.lng) * Math.PI) / 180;
  const y = Math.sin(dLam) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLam);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/**
 * Project a bus coordinate onto the closest segment of `roadPath` (within `maxSnapMeters`)
 * and return the snapped point, sliced remaining road polyline ahead of the bus, and road bearing.
 */
export function snapPointToRoadPath(
  pos: LatLng,
  roadPath: LatLng[],
  fallbackBearing: number,
  maxSnapMeters = 250
): {
  snappedPoint: LatLng;
  remainingPath: LatLng[];
  bearing: number;
} {
  if (roadPath.length < 2) {
    return {
      snappedPoint: pos,
      remainingPath: roadPath,
      bearing: fallbackBearing,
    };
  }

  const cosLat = Math.max(0.2, Math.cos((pos.lat * Math.PI) / 180));
  let bestDistMeters = Infinity;
  let bestPoint: LatLng = roadPath[0];
  let bestSegIdx = 0;

  for (let i = 0; i < roadPath.length - 1; i++) {
    const a = roadPath[i];
    const b = roadPath[i + 1];

    // Local planar projection (meters scale)
    const ax = (a.lng - pos.lng) * cosLat;
    const ay = a.lat - pos.lat;
    const bx = (b.lng - pos.lng) * cosLat;
    const by = b.lat - pos.lat;

    const abx = bx - ax;
    const aby = by - ay;
    const abLen2 = abx * abx + aby * aby;
    const t =
      abLen2 > 1e-12
        ? Math.max(0, Math.min(1, -(ax * abx + ay * aby) / abLen2))
        : 0;

    const projPt: LatLng = {
      lat: a.lat + (b.lat - a.lat) * t,
      lng: a.lng + (b.lng - a.lng) * t,
    };
    const d = haversineMeters(pos, projPt);
    if (d < bestDistMeters) {
      bestDistMeters = d;
      bestPoint = projPt;
      bestSegIdx = i;
    }
  }

  if (bestDistMeters > maxSnapMeters) {
    return {
      snappedPoint: pos,
      remainingPath: [pos, ...roadPath.slice(1)],
      bearing: fallbackBearing,
    };
  }

  const segStart = roadPath[bestSegIdx];
  const segEnd = roadPath[bestSegIdx + 1];
  const segDist = haversineMeters(segStart, segEnd);
  const roadBearing =
    segDist > 2 ? computeSegmentBearing(segStart, segEnd) : fallbackBearing;

  return {
    snappedPoint: bestPoint,
    remainingPath: [bestPoint, ...roadPath.slice(bestSegIdx + 1)],
    bearing: roadBearing,
  };
}
