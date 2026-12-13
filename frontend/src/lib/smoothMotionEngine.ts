import type { BusMotionState, BusTelemetry, LatLng } from "@/types/transit";

export const GLIDE_MIN_MS = 8_000;
export const GLIDE_MAX_MS = 12_000;
export const MAX_COAST_SEC = 120;
export const COAST_SPEED_MIN_KMH = 10;
export const COAST_SPEED_MAX_KMH = 40;
export const MAX_PAST_NEXT_STOP_METERS = 100;
export const TELEPORT_RESET_METERS = 1_500; // Ignore single-ping >1.5 km spike unless next ping confirms it
export const MIN_GLIDE_MOVE_METERS = 3;

const EARTH_RADIUS_METERS = 6_371_000;

export interface PolylineMetrics {
  points: LatLng[];
  cumDistMeters: number[];
  totalLengthMeters: number;
}

export interface PolylineProjection {
  distAlongMeters: number;
  crossTrackMeters: number;
  point: LatLng;
  bearing: number;
}

export interface SmoothMotionEntry {
  id: string;
  startLat: number;
  startLng: number;
  targetLat: number;
  targetLng: number;
  currentLat: number;
  currentLng: number;
  bearing: number;
  targetBearing: number;
  glideStartPerfMs: number;
  glideDurationMs: number;
  /** Wall-clock ms of the last real GPS ping timestamp. */
  lastPingTsMs: number;
  /** Perf-clock ms when the latest ping arrived on the client (for coasting elapsed time). */
  pingArrivedPerfMs: number;
  /** Whether the bus has a verified static trip match and valid route polyline. */
  followRouteShape: boolean;
  routeMetrics: PolylineMetrics | null;
  startDistOnRoute: number | null;
  targetDistOnRoute: number | null;
  nextStopDistOnRoute: number | null;
  nextStopPoint: LatLng | null;
  destPoint: LatLng | null;
  coastSpeedKmh: number;
  coastAllowed: boolean;
  isCoasting: boolean;
  motionState?: BusMotionState;
  /** Rolling history of real moving ping speeds (km/h) for median-of-last-3 coast speed. */
  movingSpeedsKmh: number[];
  /** Rolling history of last 10 real ping coordinates for fading trail rendering. */
  trailPoints: Array<{ tsMs: number; lat: number; lng: number }>;
  /** Pending single-ping jump > 1.5 km awaiting confirmation by the next ping. */
  pendingSpike: { lat: number; lng: number; tsMs: number } | null;
}

export interface SmoothFrameOutput {
  lat: number;
  lng: number;
  bearing: number;
  isCoasting: boolean;
  pingTsMs: number;
}

export function easeInOutCubic(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

export function haversineMeters(a: LatLng, b: LatLng): number {
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((a.lat * Math.PI) / 180) *
      Math.cos((b.lat * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return 2 * EARTH_RADIUS_METERS * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

export function computeBearingDeg(a: LatLng, b: LatLng): number {
  const phi1 = (a.lat * Math.PI) / 180;
  const phi2 = (b.lat * Math.PI) / 180;
  const dLam = ((b.lng - a.lng) * Math.PI) / 180;
  const y = Math.sin(dLam) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLam);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export function lerpAngleShortest(fromDeg: number, toDeg: number, t: number): number {
  const delta = ((toDeg - fromDeg + 540) % 360) - 180;
  return (fromDeg + delta * Math.max(0, Math.min(1, t)) + 360) % 360;
}

export function buildPolylineMetrics(points: LatLng[]): PolylineMetrics | null {
  if (!Array.isArray(points) || points.length < 2) return null;
  const clean: LatLng[] = [];
  for (const p of points) {
    if (Number.isFinite(p.lat) && Number.isFinite(p.lng)) {
      clean.push({ lat: p.lat, lng: p.lng });
    }
  }
  if (clean.length < 2) return null;
  const cumDistMeters: number[] = [0];
  let total = 0;
  for (let i = 1; i < clean.length; i++) {
    total += haversineMeters(clean[i - 1], clean[i]);
    cumDistMeters.push(total);
  }
  if (total < 10) return null;
  return { points: clean, cumDistMeters, totalLengthMeters: total };
}

export function samplePolylineAtDistance(
  metrics: PolylineMetrics,
  distMeters: number
): { point: LatLng; bearing: number } {
  const clamped = Math.max(0, Math.min(metrics.totalLengthMeters, distMeters));
  const { points, cumDistMeters } = metrics;

  let lo = 0;
  let hi = cumDistMeters.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (cumDistMeters[mid] <= clamped) lo = mid;
    else hi = mid;
  }

  const segStart = cumDistMeters[lo];
  const segEnd = cumDistMeters[hi];
  const segLen = Math.max(1e-6, segEnd - segStart);
  const t = Math.max(0, Math.min(1, (clamped - segStart) / segLen));
  const p1 = points[lo];
  const p2 = points[hi];
  return {
    point: {
      lat: p1.lat + (p2.lat - p1.lat) * t,
      lng: p1.lng + (p2.lng - p1.lng) * t,
    },
    bearing: computeBearingDeg(p1, p2),
  };
}

export function projectPointOntoPolyline(
  point: LatLng,
  metrics: PolylineMetrics
): PolylineProjection {
  const { points, cumDistMeters } = metrics;
  const cosLat = Math.max(0.2, Math.cos((point.lat * Math.PI) / 180));
  let bestCross = Infinity;
  let bestDistAlong = 0;
  let bestPt = points[0];
  let bestBearing = 0;

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const ax = a.lng * cosLat;
    const ay = a.lat;
    const bx = b.lng * cosLat;
    const by = b.lat;
    const px = point.lng * cosLat;
    const py = point.lat;

    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const frac =
      lenSq > 1e-12
        ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq))
        : 0;
    const proj: LatLng = {
      lat: a.lat + (b.lat - a.lat) * frac,
      lng: a.lng + (b.lng - a.lng) * frac,
    };
    const cross = haversineMeters(point, proj);
    if (cross < bestCross) {
      bestCross = cross;
      const segLen = cumDistMeters[i + 1] - cumDistMeters[i];
      bestDistAlong = cumDistMeters[i] + segLen * frac;
      bestPt = proj;
      bestBearing = computeBearingDeg(a, b);
    }
  }

  return {
    distAlongMeters: bestDistAlong,
    crossTrackMeters: bestCross,
    point: bestPt,
    bearing: bestBearing,
  };
}

export function extrapolateStraight(
  origin: LatLng,
  bearingDeg: number,
  distMeters: number
): LatLng {
  if (distMeters <= 0) return origin;
  const brngRad = (bearingDeg * Math.PI) / 180;
  const latRad = (origin.lat * Math.PI) / 180;
  const dLat = (distMeters / EARTH_RADIUS_METERS) * Math.cos(brngRad) * (180 / Math.PI);
  const dLng =
    ((distMeters / (EARTH_RADIUS_METERS * Math.max(0.2, Math.cos(latRad)))) *
      Math.sin(brngRad) *
      180) /
    Math.PI;
  return { lat: origin.lat + dLat, lng: origin.lng + dLng };
}

/**
 * Computes the coasting speed as the median of the last 3 moving pings (>= 2 km/h),
 * strictly clamped to [10, 40] km/h. Returns 0 if there are no moving speeds.
 */
export function computeMedianCoastSpeedKmh(movingSpeedsKmh: number[]): number {
  const recent = movingSpeedsKmh
    .filter((s) => Number.isFinite(s) && s >= 2)
    .slice(-3);
  if (recent.length === 0) return 0;
  const sorted = [...recent].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1
      ? sorted[mid]
      : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.max(COAST_SPEED_MIN_KMH, Math.min(COAST_SPEED_MAX_KMH, median));
}

export function extractBusPingTsMs(bus: BusTelemetry, fallbackMs: number): number {
  if (
    typeof bus.gpsUpdatedAt === "number" &&
    Number.isFinite(bus.gpsUpdatedAt) &&
    bus.gpsUpdatedAt > 0
  ) {
    return bus.gpsUpdatedAt < 1_000_000_000_000
      ? Math.round(bus.gpsUpdatedAt * 1000)
      : Math.round(bus.gpsUpdatedAt);
  }
  if (bus.updatedAt) {
    const parsed = Date.parse(bus.updatedAt);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallbackMs;
}

/**
 * Coasting is allowed ONLY for live verified scheduled buses (`scheduled_in_service`).
 * Immediately stops on Signal lost, Parked, Unverified, Unknown identity, GPS-only, Out of service, or Arrived.
 */
export function isBusEligibleToCoast(bus: BusTelemetry): boolean {
  if (bus.projectionSuppressed || bus.directionStatus === "suppressed") return false;
  if (bus.isOutOfService || bus.tripCompleted) return false;
  if (bus.isParked) return false;
  if (bus.motionState === "stopped" || bus.motionState === "arrived") return false;
  if (
    bus.serviceStatus === "signal_lost" ||
    bus.serviceStatus === "parked" ||
    bus.serviceStatus === "not_in_service"
  ) {
    return false;
  }
  if (bus.lifecycleState === "signal_lost" || bus.lifecycleState === "trip_ended") {
    return false;
  }
  const cat = bus.verificationCategory;
  if (
    cat === "unverified" ||
    cat === "unknown_identity" ||
    cat === "moving_gps_only" ||
    cat === "parked" ||
    cat === "out_of_service"
  ) {
    return false;
  }
  // If verificationCategory is set, require scheduled_in_service
  if (cat && cat !== "scheduled_in_service") {
    return false;
  }
  return true;
}

function extractAnchors(bus: BusTelemetry): {
  nextStopPoint: LatLng | null;
  destPoint: LatLng | null;
} {
  const stops = bus.stops ?? [];
  const destStop = stops.length > 0 ? stops[stops.length - 1] : null;
  const destPoint = destStop
    ? { lat: destStop.lat, lng: destStop.lng }
    : bus.routePath.length > 0
      ? bus.routePath[bus.routePath.length - 1]
      : null;

  let nextStopPoint: LatLng | null = null;
  if (bus.nextStop && stops.length > 0) {
    const cleanNext = bus.nextStop.trim().toLowerCase();
    const matched = stops.find((s) => s.name.trim().toLowerCase() === cleanNext);
    if (matched) {
      nextStopPoint = { lat: matched.lat, lng: matched.lng };
    }
  }
  return { nextStopPoint, destPoint };
}

function collectMovingSpeeds(
  bus: BusTelemetry,
  prevSpeeds: number[]
): number[] {
  const fromDiag = (bus.diagnostics?.lastPings ?? [])
    .map((p) => p.speedKmh)
    .filter((s) => Number.isFinite(s) && s >= 2);
  if (fromDiag.length > 0) {
    return fromDiag.slice(-3);
  }
  const next = [...prevSpeeds];
  if (Number.isFinite(bus.speedKmh) && bus.speedKmh >= 2) {
    next.push(bus.speedKmh);
  }
  return next.slice(-3);
}

function mergeTrailPoints(
  existing: Array<{ tsMs: number; lat: number; lng: number }>,
  bus: BusTelemetry,
  latestPingTsMs: number
): Array<{ tsMs: number; lat: number; lng: number }> {
  const byTs = new Map<number, { tsMs: number; lat: number; lng: number }>();
  for (const pt of existing) {
    byTs.set(pt.tsMs, pt);
  }
  const diagPings = bus.diagnostics?.lastPings ?? [];
  for (const p of diagPings) {
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) continue;
    const tsMs =
      p.tsUnix < 1_000_000_000_000
        ? Math.round(p.tsUnix * 1000)
        : Math.round(p.tsUnix);
    byTs.set(tsMs, { tsMs, lat: p.lat, lng: p.lng });
  }
  if (Number.isFinite(bus.lat) && Number.isFinite(bus.lng) && latestPingTsMs > 0) {
    byTs.set(latestPingTsMs, { tsMs: latestPingTsMs, lat: bus.lat, lng: bus.lng });
  }
  const sorted = Array.from(byTs.values()).sort((a, b) => a.tsMs - b.tsMs);
  return sorted.slice(-10);
}

function chooseGlideDurationMs(distanceMeters: number, pingDeltaMs: number | null): number {
  if (pingDeltaMs !== null && pingDeltaMs > 0) {
    // Scale gently between 8s and 12s based on distance & cadence
    if (distanceMeters >= 350) return GLIDE_MAX_MS;
    if (distanceMeters <= 40) return GLIDE_MIN_MS;
    const ratio = (distanceMeters - 40) / (350 - 40);
    return Math.round(GLIDE_MIN_MS + ratio * (GLIDE_MAX_MS - GLIDE_MIN_MS));
  }
  return 10_000;
}

/**
 * Updates or creates a SmoothMotionEntry when a new bus telemetry snapshot arrives.
 * Preserves current displayed position as glide origin so markers NEVER teleport on new pings.
 */
export function ingestBusTelemetry(params: {
  existing: SmoothMotionEntry | undefined;
  bus: BusTelemetry;
  nowPerfMs: number;
  nowWallMs: number;
  overrideRoutePath?: LatLng[] | null;
}): SmoothMotionEntry {
  const { existing, bus, nowPerfMs, nowWallMs, overrideRoutePath } = params;
  const pingTsMs = extractBusPingTsMs(bus, nowWallMs);
  const anchors = extractAnchors(bus);

  const isProjectionSuppressed = Boolean(
    bus.projectionSuppressed || bus.directionStatus === "suppressed"
  );
  const effectivePath = isProjectionSuppressed
    ? []
    : overrideRoutePath && overrideRoutePath.length >= 2
      ? overrideRoutePath
      : bus.routePath;
  const isVerifiedMatched =
    !isProjectionSuppressed &&
    bus.tripMatchMethod !== "unmatched" &&
    bus.verificationCategory === "scheduled_in_service" &&
    effectivePath.length >= 2;
  const routeMetrics = isVerifiedMatched
    ? buildPolylineMetrics(effectivePath)
    : null;

  const movingSpeedsKmh = collectMovingSpeeds(
    bus,
    existing?.movingSpeedsKmh ?? []
  );
  const coastSpeedKmh = computeMedianCoastSpeedKmh(movingSpeedsKmh);
  const coastAllowed = isBusEligibleToCoast(bus) && coastSpeedKmh >= COAST_SPEED_MIN_KMH;
  const trailPoints = mergeTrailPoints(existing?.trailPoints ?? [], bus, pingTsMs);

  let nextStopDistOnRoute: number | null = null;
  if (routeMetrics && anchors.nextStopPoint) {
    const nsProj = projectPointOntoPolyline(anchors.nextStopPoint, routeMetrics);
    if (nsProj.crossTrackMeters <= 400) {
      nextStopDistOnRoute = nsProj.distAlongMeters;
    }
  }

  if (!existing) {
    let targetDistOnRoute: number | null = null;
    if (routeMetrics) {
      const tProj = projectPointOntoPolyline({ lat: bus.lat, lng: bus.lng }, routeMetrics);
      if (tProj.crossTrackMeters <= 450) {
        targetDistOnRoute = tProj.distAlongMeters;
      }
    }
    return {
      id: bus.id,
      startLat: bus.lat,
      startLng: bus.lng,
      targetLat: bus.lat,
      targetLng: bus.lng,
      currentLat: bus.lat,
      currentLng: bus.lng,
      bearing: bus.bearing,
      targetBearing: bus.bearing,
      glideStartPerfMs: nowPerfMs - GLIDE_MIN_MS, // Already settled on initial mount
      glideDurationMs: GLIDE_MIN_MS,
      lastPingTsMs: pingTsMs,
      pingArrivedPerfMs: nowPerfMs,
      followRouteShape: Boolean(routeMetrics && targetDistOnRoute !== null),
      routeMetrics,
      startDistOnRoute: targetDistOnRoute,
      targetDistOnRoute,
      nextStopDistOnRoute,
      nextStopPoint: anchors.nextStopPoint,
      destPoint: anchors.destPoint,
      coastSpeedKmh,
      coastAllowed,
      isCoasting: false,
      motionState: bus.motionState,
      movingSpeedsKmh,
      trailPoints,
      pendingSpike: null,
    };
  }

  // Same or older ping timestamp: refresh status/coasting eligibility & route metadata
  // without restarting glide or snapping.
  if (pingTsMs <= existing.lastPingTsMs) {
    existing.coastAllowed = coastAllowed;
    existing.coastSpeedKmh = coastSpeedKmh;
    existing.motionState = bus.motionState;
    existing.nextStopPoint = anchors.nextStopPoint;
    existing.destPoint = anchors.destPoint;
    existing.trailPoints = trailPoints;
    existing.movingSpeedsKmh = movingSpeedsKmh;
    if (!coastAllowed) {
      existing.isCoasting = false;
    }
    if (isProjectionSuppressed) {
      existing.routeMetrics = null;
      existing.followRouteShape = false;
      existing.startDistOnRoute = null;
      existing.targetDistOnRoute = null;
      existing.nextStopDistOnRoute = null;
    } else if (routeMetrics && !existing.routeMetrics) {
      existing.routeMetrics = routeMetrics;
      const tProj = projectPointOntoPolyline(
        { lat: existing.targetLat, lng: existing.targetLng },
        routeMetrics
      );
      if (tProj.crossTrackMeters <= 450) {
        existing.targetDistOnRoute = tProj.distAlongMeters;
        existing.followRouteShape = true;
      }
      existing.nextStopDistOnRoute = nextStopDistOnRoute;
    }
    return existing;
  }

  // New real ping arrived! Glide smoothly from CURRENT displayed (or coasted) position.
  const distFromDisplayed = haversineMeters(
    { lat: existing.currentLat, lng: existing.currentLng },
    { lat: bus.lat, lng: bus.lng }
  );

  // Snap immediately when the bus has explicitly arrived
  if (bus.motionState === "arrived") {
    let targetDistOnRoute: number | null = null;
    if (routeMetrics) {
      const tProj = projectPointOntoPolyline({ lat: bus.lat, lng: bus.lng }, routeMetrics);
      if (tProj.crossTrackMeters <= 450) targetDistOnRoute = tProj.distAlongMeters;
    }
    return {
      ...existing,
      startLat: bus.lat,
      startLng: bus.lng,
      targetLat: bus.lat,
      targetLng: bus.lng,
      currentLat: bus.lat,
      currentLng: bus.lng,
      bearing: bus.bearing,
      targetBearing: bus.bearing,
      glideStartPerfMs: nowPerfMs - GLIDE_MIN_MS,
      glideDurationMs: GLIDE_MIN_MS,
      lastPingTsMs: pingTsMs,
      pingArrivedPerfMs: nowPerfMs,
      followRouteShape: Boolean(routeMetrics && targetDistOnRoute !== null),
      routeMetrics,
      startDistOnRoute: targetDistOnRoute,
      targetDistOnRoute,
      nextStopDistOnRoute,
      nextStopPoint: anchors.nextStopPoint,
      destPoint: anchors.destPoint,
      coastSpeedKmh,
      coastAllowed,
      isCoasting: false,
      motionState: bus.motionState,
      movingSpeedsKmh,
      trailPoints,
      pendingSpike: null,
    };
  }

  // Guard against single-ping GPS spikes (> 1.5 km): ignore until a subsequent ping confirms the jump
  if (distFromDisplayed > TELEPORT_RESET_METERS) {
    const spikeConfirmed =
      existing.pendingSpike !== null &&
      pingTsMs > existing.pendingSpike.tsMs &&
      haversineMeters(existing.pendingSpike, { lat: bus.lat, lng: bus.lng }) <=
        TELEPORT_RESET_METERS;

    if (!spikeConfirmed) {
      existing.pendingSpike = { lat: bus.lat, lng: bus.lng, tsMs: pingTsMs };
      existing.coastAllowed = coastAllowed;
      existing.motionState = bus.motionState;
      if (!coastAllowed) {
        existing.isCoasting = false;
      }
      return existing;
    }

    let targetDistOnRoute: number | null = null;
    if (routeMetrics) {
      const tProj = projectPointOntoPolyline({ lat: bus.lat, lng: bus.lng }, routeMetrics);
      if (tProj.crossTrackMeters <= 450) targetDistOnRoute = tProj.distAlongMeters;
    }
    return {
      ...existing,
      startLat: bus.lat,
      startLng: bus.lng,
      targetLat: bus.lat,
      targetLng: bus.lng,
      currentLat: bus.lat,
      currentLng: bus.lng,
      bearing: bus.bearing,
      targetBearing: bus.bearing,
      glideStartPerfMs: nowPerfMs - GLIDE_MIN_MS,
      glideDurationMs: GLIDE_MIN_MS,
      lastPingTsMs: pingTsMs,
      pingArrivedPerfMs: nowPerfMs,
      followRouteShape: Boolean(routeMetrics && targetDistOnRoute !== null),
      routeMetrics,
      startDistOnRoute: targetDistOnRoute,
      targetDistOnRoute,
      nextStopDistOnRoute,
      nextStopPoint: anchors.nextStopPoint,
      destPoint: anchors.destPoint,
      coastSpeedKmh,
      coastAllowed,
      isCoasting: false,
      motionState: bus.motionState,
      movingSpeedsKmh,
      trailPoints,
      pendingSpike: null,
    };
  }

  const pingDeltaMs = pingTsMs - existing.lastPingTsMs;
  const glideDurationMs = chooseGlideDurationMs(distFromDisplayed, pingDeltaMs);

  let startDistOnRoute: number | null = null;
  let targetDistOnRoute: number | null = null;
  let followRouteShape = false;

  if (routeMetrics) {
    const sProj = projectPointOntoPolyline(
      { lat: existing.currentLat, lng: existing.currentLng },
      routeMetrics
    );
    const tProj = projectPointOntoPolyline(
      { lat: bus.lat, lng: bus.lng },
      routeMetrics
    );
    if (
      sProj.crossTrackMeters <= 450 &&
      tProj.crossTrackMeters <= 450 &&
      tProj.distAlongMeters >= sProj.distAlongMeters - 80
    ) {
      startDistOnRoute = sProj.distAlongMeters;
      targetDistOnRoute = tProj.distAlongMeters;
      followRouteShape = true;
    }
  }

  const targetBearing =
    distFromDisplayed >= MIN_GLIDE_MOVE_METERS
      ? computeBearingDeg(
          { lat: existing.currentLat, lng: existing.currentLng },
          { lat: bus.lat, lng: bus.lng }
        )
      : bus.bearing;

  existing.startLat = existing.currentLat;
  existing.startLng = existing.currentLng;
  existing.targetLat = bus.lat;
  existing.targetLng = bus.lng;
  existing.glideStartPerfMs = nowPerfMs;
  existing.glideDurationMs = glideDurationMs;
  existing.targetBearing = targetBearing;
  existing.lastPingTsMs = pingTsMs;
  existing.pingArrivedPerfMs = nowPerfMs;
  existing.followRouteShape = followRouteShape;
  existing.routeMetrics = routeMetrics;
  existing.startDistOnRoute = startDistOnRoute;
  existing.targetDistOnRoute = targetDistOnRoute;
  existing.nextStopDistOnRoute = nextStopDistOnRoute;
  existing.nextStopPoint = anchors.nextStopPoint;
  existing.destPoint = anchors.destPoint;
  existing.coastSpeedKmh = coastSpeedKmh;
  existing.coastAllowed = coastAllowed;
  existing.isCoasting = false;
  existing.motionState = bus.motionState;
  existing.movingSpeedsKmh = movingSpeedsKmh;
  existing.trailPoints = trailPoints;
  existing.pendingSpike = null;

  return existing;
}

/**
 * Evaluates a SmoothMotionEntry at `nowPerfMs` / `nowWallMs` (pure frame step).
 * - Phase 1 (0 .. glideDurationMs): Ease-in-out glide along route shape (or straight line).
 * - Phase 2 (after glide completes): Coast forward at median(last 3 moving speeds) clamped 10-40 km/h
 *   for up to 120s since the real ping, never past nextStop + 100m, stopping immediately on
 *   Signal lost / Parked / Unverified.
 */
export function stepSmoothMotionEntry(
  entry: SmoothMotionEntry,
  nowPerfMs: number,
  nowWallMs: number
): SmoothFrameOutput {
  if (entry.motionState === "arrived") {
    entry.currentLat = entry.targetLat;
    entry.currentLng = entry.targetLng;
    entry.isCoasting = false;
    return {
      lat: entry.currentLat,
      lng: entry.currentLng,
      bearing: entry.bearing,
      isCoasting: false,
      pingTsMs: entry.lastPingTsMs,
    };
  }

  const elapsedMs = Math.max(0, nowPerfMs - entry.glideStartPerfMs);

  // Phase 1: Ease-in-out glide to the real ping position
  if (elapsedMs < entry.glideDurationMs) {
    const rawT = elapsedMs / Math.max(1, entry.glideDurationMs);
    const easedT = easeInOutCubic(rawT);

    if (
      entry.followRouteShape &&
      entry.routeMetrics &&
      entry.startDistOnRoute !== null &&
      entry.targetDistOnRoute !== null
    ) {
      const distNow =
        entry.startDistOnRoute +
        (entry.targetDistOnRoute - entry.startDistOnRoute) * easedT;
      const sampled = samplePolylineAtDistance(entry.routeMetrics, distNow);
      entry.currentLat = sampled.point.lat;
      entry.currentLng = sampled.point.lng;
      entry.bearing = lerpAngleShortest(entry.bearing, sampled.bearing, 0.25);
    } else {
      entry.currentLat =
        entry.startLat + (entry.targetLat - entry.startLat) * easedT;
      entry.currentLng =
        entry.startLng + (entry.targetLng - entry.startLng) * easedT;
      entry.bearing = lerpAngleShortest(
        entry.bearing,
        entry.targetBearing,
        Math.min(1, easedT * 0.4 + 0.08)
      );
    }
    entry.isCoasting = false;
    return {
      lat: entry.currentLat,
      lng: entry.currentLng,
      bearing: entry.bearing,
      isCoasting: false,
      pingTsMs: entry.lastPingTsMs,
    };
  }

  // Phase 2: Post-glide coasting (only when live + moving + <= 120s since real ping)
  const realPingAgeSec = Math.max(0, (nowWallMs - entry.lastPingTsMs) / 1000);
  const coastElapsedSec = Math.max(
    0,
    (elapsedMs - entry.glideDurationMs) / 1000
  );

  const canCoastNow =
    entry.coastAllowed &&
    entry.coastSpeedKmh >= COAST_SPEED_MIN_KMH &&
    coastElapsedSec > 0.2 &&
    realPingAgeSec <= MAX_COAST_SEC;

  if (!canCoastNow) {
    if (!entry.coastAllowed) {
      // Stop coasting immediately; hold calmly at target if we haven't coasted,
      // or stay put without jumping backwards
      if (!entry.isCoasting) {
        entry.currentLat = entry.targetLat;
        entry.currentLng = entry.targetLng;
      }
      entry.isCoasting = false;
    } else if (realPingAgeSec > MAX_COAST_SEC) {
      // Max 120s coast window reached: stop advancing and clear coasting indicator
      entry.isCoasting = false;
    } else {
      entry.currentLat = entry.targetLat;
      entry.currentLng = entry.targetLng;
      entry.isCoasting = false;
    }
    return {
      lat: entry.currentLat,
      lng: entry.currentLng,
      bearing: entry.bearing,
      isCoasting: entry.isCoasting,
      pingTsMs: entry.lastPingTsMs,
    };
  }

  // Compute coast distance along route shape or straight bearing
  const rawAdvanceMeters = (entry.coastSpeedKmh / 3.6) * Math.min(coastElapsedSec, MAX_COAST_SEC);

  if (
    entry.followRouteShape &&
    entry.routeMetrics &&
    entry.targetDistOnRoute !== null
  ) {
    let maxDistAlong = entry.routeMetrics.totalLengthMeters;
    if (
      entry.nextStopDistOnRoute !== null &&
      entry.nextStopDistOnRoute >= entry.targetDistOnRoute - 50
    ) {
      // Never coast past the next stop by more than 100m
      maxDistAlong = Math.min(
        maxDistAlong,
        entry.nextStopDistOnRoute + MAX_PAST_NEXT_STOP_METERS
      );
    }
    const desiredDist = Math.min(
      maxDistAlong,
      entry.targetDistOnRoute + rawAdvanceMeters
    );
    const advancedMeters = Math.max(0, desiredDist - entry.targetDistOnRoute);
    const sampled = samplePolylineAtDistance(entry.routeMetrics, desiredDist);
    entry.currentLat = sampled.point.lat;
    entry.currentLng = sampled.point.lng;
    entry.bearing = lerpAngleShortest(entry.bearing, sampled.bearing, 0.2);
    entry.isCoasting = advancedMeters >= 2;
  } else {
    let maxAdvance = rawAdvanceMeters;
    if (entry.nextStopPoint) {
      const distToNext = haversineMeters(
        { lat: entry.targetLat, lng: entry.targetLng },
        entry.nextStopPoint
      );
      maxAdvance = Math.min(maxAdvance, distToNext + MAX_PAST_NEXT_STOP_METERS);
    }
    if (entry.destPoint) {
      const distToDest = haversineMeters(
        { lat: entry.targetLat, lng: entry.targetLng },
        entry.destPoint
      );
      maxAdvance = Math.min(maxAdvance, distToDest);
    }
    const clampedAdvance = Math.max(0, maxAdvance);
    const proj = extrapolateStraight(
      { lat: entry.targetLat, lng: entry.targetLng },
      entry.targetBearing,
      clampedAdvance
    );
    entry.currentLat = proj.lat;
    entry.currentLng = proj.lng;
    entry.bearing = lerpAngleShortest(entry.bearing, entry.targetBearing, 0.2);
    entry.isCoasting = clampedAdvance >= 2;
  }

  return {
    lat: entry.currentLat,
    lng: entry.currentLng,
    bearing: entry.bearing,
    isCoasting: entry.isCoasting,
    pingTsMs: entry.lastPingTsMs,
  };
}

/**
 * Extracts a route-aligned ping trail by projecting recent real GPS pings onto
 * the static GTFS route polyline and slicing the actual route shape vertices
 * between the earliest and latest projected distance along the shape.
 *
 * Never connects raw pings with straight chords: returns null if no valid route
 * shape exists, fewer than 2 pings project within maxOffRouteMeters (450 m),
 * or total distance along the route shape is < 10 m.
 */
export function extractRouteTrailSubpath(
  pings: Array<{ lat: number; lng: number }>,
  routeMetrics: PolylineMetrics | null | undefined,
  maxOffRouteMeters = 450
): LatLng[] | null {
  if (!routeMetrics || routeMetrics.points.length < 2 || pings.length < 2) {
    return null;
  }

  const projectedDists: number[] = [];
  for (const p of pings) {
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) continue;
    const proj = projectPointOntoPolyline(p, routeMetrics);
    if (!proj || proj.crossTrackMeters > maxOffRouteMeters) continue;
    projectedDists.push(proj.distAlongMeters);
  }

  if (projectedDists.length < 2) return null;

  let startDist = projectedDists[0];
  let endDist = projectedDists[0];
  for (let i = 1; i < projectedDists.length; i++) {
    if (projectedDists[i] < startDist) startDist = projectedDists[i];
    if (projectedDists[i] > endDist) endDist = projectedDists[i];
  }

  if (endDist - startDist < 10) return null;

  const { points, cumDistMeters } = routeMetrics;
  const startSample = samplePolylineAtDistance(routeMetrics, startDist);
  const endSample = samplePolylineAtDistance(routeMetrics, endDist);

  const path: LatLng[] = [startSample.point];
  for (let i = 0; i < points.length; i++) {
    const d = cumDistMeters[i];
    if (d > startDist + 0.5 && d < endDist - 0.5) {
      path.push(points[i]);
    }
  }
  path.push(endSample.point);

  return path.length >= 2 ? path : null;
}

/**
 * Projects a bus coordinate onto the closest segment of `roadPath` (within `maxSnapMeters`)
 * and returns the snapped point, sliced remaining route polyline ahead of the bus, and bearing.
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
    segDist > 2 ? computeBearingDeg(segStart, segEnd) : fallbackBearing;

  return {
    snappedPoint: bestPoint,
    remainingPath: [bestPoint, ...roadPath.slice(bestSegIdx + 1)],
    bearing: roadBearing,
  };
}

