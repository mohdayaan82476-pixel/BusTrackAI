import type {
  BusTelemetry,
  GpsOnlyBreakdownBuckets,
  VehiclePingSample,
} from "../types/transit.ts";
import {
  haversineMeters,
  MOVING_MIN_SPEED_KMH,
} from "./transitPlausibility.ts";

// ============================================================================
// Snapshot Validation, TripUpdates Isolation, Hysteresis, Stationary Clusters
// & Strict GPS-Only Moving Rules
// ============================================================================

export const SNAPSHOT_MIN_COMPLETENESS_RATIO = 0.5;
export const SNAPSHOT_MIN_COUNT_FOR_RATIO_GUARD = 10;
export const CLIENT_MIN_COUNT_FOR_DROP_GUARD = 4;
export const TRIP_UPDATES_MAX_STALE_MS = 5 * 60_000; // 5 minutes
export const HYSTERESIS_MAX_MISSED_POLLS = 3; // Remove only after 3 missed polls

export const ACTIVE_MIN_WINDOW_SEC = 15 * 60; // 15 minutes max age for scheduled trips
export const ACTIVE_INTERVAL_MULTIPLIER = 2.5;
export const STRICT_MOVING_MIN_DISPLACEMENT_METERS = 250; // > 250 m
export const STRICT_MOVING_MIN_SPAN_SEC = 5 * 60; // >= 5 minutes
export const DISPLACEMENT_LOOKBACK_WINDOW_SEC = 10 * 60; // 10 minutes
export const DEPOT_CLUSTER_RADIUS_METERS = 150; // 150 m radius
export const DEPOT_CLUSTER_MIN_STATIONARY_NEIGHBORS = 5; // at least 5 other stationary buses
export const DEPOT_STATIONARY_MIN_DURATION_SEC = 30 * 60; // 30 minutes at same spot

export const SCHEDULE_UNAVAILABLE_NOTE = "Moving (GPS only) · schedule unavailable";
export const UNVERIFIED_NOTE = "Unverified · awaiting verified movement";

export interface SnapshotValidationInput {
  httpStatus: number;
  rawVehicleCount: number;
  hyderabadVehicleCount: number;
  feedHeaderTimestampSec: number | null;
  prevRawVehicleCount: number | null;
  prevHyderabadVehicleCount: number | null;
  prevFeedHeaderTimestampSec: number | null;
}

export interface SnapshotValidationResult {
  valid: boolean;
  reason: string | null;
}

/**
 * Replaces the last-known-good snapshot ONLY when:
 * 1) HTTP status is 200
 * 2) Feed header timestamp is not older than the previous snapshot's timestamp
 * 3) Vehicle count is at least 50% of previous snapshot (when previous had >= 10)
 */
export function validateIncomingSnapshot(
  input: SnapshotValidationInput
): SnapshotValidationResult {
  if (input.httpStatus !== 200) {
    return {
      valid: false,
      reason: `http_status_${input.httpStatus}`,
    };
  }

  if (
    input.prevFeedHeaderTimestampSec !== null &&
    input.feedHeaderTimestampSec !== null &&
    input.feedHeaderTimestampSec < input.prevFeedHeaderTimestampSec
  ) {
    return {
      valid: false,
      reason: `stale_header_timestamp (${input.feedHeaderTimestampSec} < ${input.prevFeedHeaderTimestampSec})`,
    };
  }

  if (
    input.prevRawVehicleCount !== null &&
    input.prevRawVehicleCount >= SNAPSHOT_MIN_COUNT_FOR_RATIO_GUARD &&
    input.rawVehicleCount < input.prevRawVehicleCount * SNAPSHOT_MIN_COMPLETENESS_RATIO
  ) {
    return {
      valid: false,
      reason: `partial_raw_drop (${input.rawVehicleCount}/${input.prevRawVehicleCount} < 50%)`,
    };
  }

  if (
    input.prevHyderabadVehicleCount !== null &&
    input.prevHyderabadVehicleCount >= SNAPSHOT_MIN_COUNT_FOR_RATIO_GUARD &&
    input.hyderabadVehicleCount <
      input.prevHyderabadVehicleCount * SNAPSHOT_MIN_COMPLETENESS_RATIO
  ) {
    return {
      valid: false,
      reason: `partial_hyderabad_drop (${input.hyderabadVehicleCount}/${input.prevHyderabadVehicleCount} < 50%)`,
    };
  }

  return { valid: true, reason: null };
}

/**
 * Fault-tolerant TripUpdates selector:
 * - On fresh fetch success: saves and returns the new Map.
 * - On fetch failure/timeout: reuses previous Map if <= 5 min old.
 * - If older than 5 min (or never succeeded): returns empty Map (trip data unavailable).
 * Never alters which buses exist in the vehicle list.
 */
export function selectTripUpdatesWithFallback<T>(params: {
  freshTripUpdates: Map<string, T> | null;
  lastGoodTripUpdates: Map<string, T> | null;
  lastGoodFetchedAtMs: number | null;
  nowMs: number;
  maxStaleMs?: number;
}): {
  tripUpdates: Map<string, T>;
  usedFallback: boolean;
  expired: boolean;
} {
  const maxStaleMs = params.maxStaleMs ?? TRIP_UPDATES_MAX_STALE_MS;
  if (params.freshTripUpdates !== null) {
    return {
      tripUpdates: params.freshTripUpdates,
      usedFallback: false,
      expired: false,
    };
  }

  if (
    params.lastGoodTripUpdates !== null &&
    params.lastGoodFetchedAtMs !== null &&
    params.nowMs - params.lastGoodFetchedAtMs <= maxStaleMs
  ) {
    return {
      tripUpdates: params.lastGoodTripUpdates,
      usedFallback: true,
      expired: false,
    };
  }

  return {
    tripUpdates: new Map<string, T>(),
    usedFallback: false,
    expired: params.lastGoodTripUpdates !== null,
  };
}

export interface TenMinMotionMetrics {
  displacement10mMeters: number | null;
  span10mSec: number;
  pingCount10m: number;
  isDepotStationary30m: boolean;
}

/**
 * Computes net displacement and time span over pings within the last 10 minutes
 * relative to the vehicle's latest ping, plus 30-minute depot stationary detection.
 * Using earliest-to-latest net displacement resists GPS bounce around a fixed spot.
 */
export function computeTenMinMotionMetrics(
  pings: VehiclePingSample[]
): TenMinMotionMetrics {
  if (pings.length === 0) {
    return {
      displacement10mMeters: null,
      span10mSec: 0,
      pingCount10m: 0,
      isDepotStationary30m: false,
    };
  }

  const latest = pings[pings.length - 1];
  const cutoff10m = latest.tsUnix - DISPLACEMENT_LOOKBACK_WINDOW_SEC;
  const window10m = pings.filter((p) => p.tsUnix >= cutoff10m);

  let displacement10mMeters: number | null = null;
  let span10mSec = 0;

  if (window10m.length >= 2) {
    const earliest = window10m[0];
    const newest = window10m[window10m.length - 1];
    span10mSec = Math.max(0, newest.tsUnix - earliest.tsUnix);
    displacement10mMeters = Number(
      haversineMeters(earliest.lat, earliest.lng, newest.lat, newest.lng).toFixed(1)
    );
  }

  let isDepotStationary30m = false;
  if (pings.length >= 2) {
    const first = pings[0];
    const totalSpanSec = Math.max(0, latest.tsUnix - first.tsUnix);
    if (totalSpanSec >= DEPOT_STATIONARY_MIN_DURATION_SEC) {
      let maxExcursion = 0;
      for (let i = 1; i < pings.length; i++) {
        const d = haversineMeters(first.lat, first.lng, pings[i].lat, pings[i].lng);
        if (d > maxExcursion) maxExcursion = d;
      }
      if (maxExcursion < 100) {
        isDepotStationary30m = true;
      }
    }
  }

  return {
    displacement10mMeters,
    span10mSec,
    pingCount10m: window10m.length,
    isDepotStationary30m,
  };
}

export interface ClusterVehiclePoint {
  vehicleId: string;
  lat: number;
  lng: number;
  isStationary: boolean;
}

export interface StationaryClusterResult {
  inStationaryCluster: boolean;
  nearbyStationaryCount: number;
}

/**
 * Spatial-grid O(N) detector for depot clusters:
 * For every vehicle, counts how many OTHER stationary vehicles lie within 150 m.
 * Flags `inStationaryCluster = true` when >= 5 other stationary buses are within 150 m.
 */
export function detectStationaryClusters(
  vehicles: ClusterVehiclePoint[],
  radiusMeters = DEPOT_CLUSTER_RADIUS_METERS,
  minNeighbors = DEPOT_CLUSTER_MIN_STATIONARY_NEIGHBORS
): Map<string, StationaryClusterResult> {
  // ~0.0015 deg ≈ 165 m at Hyderabad latitude (~17.4 N)
  const cellDeg = Math.max(0.0015, radiusMeters / 100_000);
  const grid = new Map<string, ClusterVehiclePoint[]>();

  for (const v of vehicles) {
    if (!v.isStationary) continue;
    const gx = Math.floor(v.lat / cellDeg);
    const gy = Math.floor(v.lng / cellDeg);
    const key = `${gx}:${gy}`;
    const bucket = grid.get(key);
    if (bucket) bucket.push(v);
    else grid.set(key, [v]);
  }

  const results = new Map<string, StationaryClusterResult>();
  for (const v of vehicles) {
    const gx = Math.floor(v.lat / cellDeg);
    const gy = Math.floor(v.lng / cellDeg);
    let count = 0;

    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = grid.get(`${gx + dx}:${gy + dy}`);
        if (!bucket) continue;
        for (const other of bucket) {
          if (other.vehicleId === v.vehicleId) continue;
          const dist = haversineMeters(v.lat, v.lng, other.lat, other.lng);
          if (dist <= radiusMeters) {
            count++;
          }
        }
      }
    }

    results.set(v.vehicleId, {
      inStationaryCluster: count >= minNeighbors,
      nearbyStationaryCount: count,
    });
  }

  return results;
}

export interface StrictGpsMovingEvaluation {
  isStrictMoving: boolean;
  reason: string;
  maxAllowedPingAgeSec: number | null;
  displacement10mMeters: number | null;
  span10mSec: number;
  isDepotStationary30m: boolean;
  isStationary: boolean;
}

/**
 * Strict GPS-only "Moving" rule (zero shortcuts, no single speed reading):
 * A GPS-only bus is "Moving" ONLY IF ALL THREE hold:
 * 1) Ping age < 2.5 × its own median ping interval
 * 2) Displacement > 250 m across pings spanning at least 5 minutes (>= 300 s)
 * 3) Not inside a stationary cluster (>= 5 other stationary buses within 150 m)
 */
export function evaluateStrictGpsOnlyMoving(params: {
  gpsAgeSeconds: number | null;
  busMedianPingIntervalSec: number | null;
  pings: VehiclePingSample[];
  speedKmh: number;
  inStationaryCluster: boolean;
  nearbyStationaryCount?: number;
}): StrictGpsMovingEvaluation {
  const {
    gpsAgeSeconds,
    busMedianPingIntervalSec,
    pings,
    speedKmh,
    inStationaryCluster,
    nearbyStationaryCount = 0,
  } = params;

  const motion = computeTenMinMotionMetrics(pings);
  const isStationary =
    motion.isDepotStationary30m ||
    (motion.span10mSec >= STRICT_MOVING_MIN_SPAN_SEC &&
      motion.displacement10mMeters !== null &&
      motion.displacement10mMeters < 50 &&
      speedKmh < MOVING_MIN_SPEED_KMH) ||
    (motion.pingCount10m < 2 && speedKmh < MOVING_MIN_SPEED_KMH);

  const maxAllowedPingAgeSec =
    busMedianPingIntervalSec !== null && busMedianPingIntervalSec > 0
      ? Number((ACTIVE_INTERVAL_MULTIPLIER * busMedianPingIntervalSec).toFixed(1))
      : null;

  if (inStationaryCluster) {
    return {
      isStrictMoving: false,
      reason: `In stationary cluster (${nearbyStationaryCount} buses within 150m)`,
      maxAllowedPingAgeSec,
      displacement10mMeters: motion.displacement10mMeters,
      span10mSec: motion.span10mSec,
      isDepotStationary30m: motion.isDepotStationary30m,
      isStationary: true,
    };
  }

  if (motion.span10mSec < STRICT_MOVING_MIN_SPAN_SEC) {
    const spanMin = (motion.span10mSec / 60).toFixed(1);
    return {
      isStrictMoving: false,
      reason: `Ping span ${spanMin}m (<5m required)`,
      maxAllowedPingAgeSec,
      displacement10mMeters: motion.displacement10mMeters,
      span10mSec: motion.span10mSec,
      isDepotStationary30m: motion.isDepotStationary30m,
      isStationary,
    };
  }

  if (
    motion.displacement10mMeters === null ||
    motion.displacement10mMeters <= STRICT_MOVING_MIN_DISPLACEMENT_METERS
  ) {
    const disp = motion.displacement10mMeters ?? 0;
    return {
      isStrictMoving: false,
      reason: `Displacement ${Math.round(disp)}m (<=250m over ${(motion.span10mSec / 60).toFixed(1)}m)`,
      maxAllowedPingAgeSec,
      displacement10mMeters: motion.displacement10mMeters,
      span10mSec: motion.span10mSec,
      isDepotStationary30m: motion.isDepotStationary30m,
      isStationary,
    };
  }

  if (
    gpsAgeSeconds === null ||
    maxAllowedPingAgeSec === null ||
    gpsAgeSeconds >= maxAllowedPingAgeSec
  ) {
    const ageStr = gpsAgeSeconds !== null ? `${Math.round(gpsAgeSeconds)}s` : "n/a";
    const limStr = maxAllowedPingAgeSec !== null ? `${Math.round(maxAllowedPingAgeSec)}s` : "n/a";
    return {
      isStrictMoving: false,
      reason: `Ping age ${ageStr} >= 2.5x median (${limStr})`,
      maxAllowedPingAgeSec,
      displacement10mMeters: motion.displacement10mMeters,
      span10mSec: motion.span10mSec,
      isDepotStationary30m: motion.isDepotStationary30m,
      isStationary: false,
    };
  }

  return {
    isStrictMoving: true,
    reason: `Moved ${Math.round(motion.displacement10mMeters)}m in ${(motion.span10mSec / 60).toFixed(1)}m (age ${Math.round(gpsAgeSeconds)}s < ${Math.round(maxAllowedPingAgeSec)}s, non-cluster)`,
    maxAllowedPingAgeSec,
    displacement10mMeters: motion.displacement10mMeters,
    span10mSec: motion.span10mSec,
    isDepotStationary30m: false,
    isStationary: false,
  };
}

export function createEmptyBreakdownBuckets(): GpsOnlyBreakdownBuckets {
  return {
    total: 0,
    pingAge: {
      under2m: 0,
      twoTo5m: 0,
      fiveTo10m: 0,
      tenTo15m: 0,
      over15m: 0,
    },
    speedKmh: {
      zero: 0,
      oneTo5: 0,
      fiveTo20: 0,
      over20: 0,
    },
    displacement10m: {
      under50m: 0,
      fiftyTo100m: 0,
      hundredTo300m: 0,
      over300m: 0,
    },
    inStationaryCluster: 0,
  };
}

export function recordBreakdownEntry(
  buckets: GpsOnlyBreakdownBuckets,
  entry: {
    gpsAgeSeconds: number | null;
    speedKmh: number;
    displacement10mMeters: number | null;
    inStationaryCluster: boolean;
  }
): void {
  buckets.total++;

  if (entry.gpsAgeSeconds === null || entry.gpsAgeSeconds >= 900) {
    buckets.pingAge.over15m++;
  } else if (entry.gpsAgeSeconds < 120) {
    buckets.pingAge.under2m++;
  } else if (entry.gpsAgeSeconds < 300) {
    buckets.pingAge.twoTo5m++;
  } else if (entry.gpsAgeSeconds < 600) {
    buckets.pingAge.fiveTo10m++;
  } else {
    buckets.pingAge.tenTo15m++;
  }

  if (entry.speedKmh < 1) {
    buckets.speedKmh.zero++;
  } else if (entry.speedKmh < 5) {
    buckets.speedKmh.oneTo5++;
  } else if (entry.speedKmh < 20) {
    buckets.speedKmh.fiveTo20++;
  } else {
    buckets.speedKmh.over20++;
  }

  const disp = entry.displacement10mMeters ?? 0;
  if (disp < 50) {
    buckets.displacement10m.under50m++;
  } else if (disp < 100) {
    buckets.displacement10m.fiftyTo100m++;
  } else if (disp < 300) {
    buckets.displacement10m.hundredTo300m++;
  } else {
    buckets.displacement10m.over300m++;
  }

  if (entry.inStationaryCluster) {
    buckets.inStationaryCluster++;
  }
}

export interface HysteresisEntry {
  bus: BusTelemetry;
  missedPolls: number;
}

/**
 * Keeps a bus in the active Map for up to `maxMissedPolls - 1` consecutive missed polls
 * (with default 3: missed 1 or 2 polls stays in the list; missed 3rd poll removes it).
 */
export function applyBusHysteresis(params: {
  previous: Map<string, HysteresisEntry>;
  incoming: BusTelemetry[];
  maxMissedPolls?: number;
  nowUnix?: number;
}): {
  nextMap: Map<string, HysteresisEntry>;
  buses: BusTelemetry[];
} {
  const maxMissed = params.maxMissedPolls ?? HYSTERESIS_MAX_MISSED_POLLS;
  const nowUnix = params.nowUnix ?? Math.floor(Date.now() / 1000);
  const nextMap = new Map<string, HysteresisEntry>();
  const incomingIds = new Set<string>();

  for (const bus of params.incoming) {
    incomingIds.add(bus.id);
    nextMap.set(bus.id, {
      bus: { ...bus, missedPollCount: 0 },
      missedPolls: 0,
    });
  }

  for (const [id, entry] of params.previous.entries()) {
    if (incomingIds.has(id)) continue;
    const missedPolls = entry.missedPolls + 1;
    if (missedPolls >= maxMissed) {
      continue; // Dropped only after 3 consecutive missed polls
    }

    const updatedAgeSec =
      typeof entry.bus.gpsUpdatedAt === "number"
        ? Math.max(entry.bus.gpsAgeSeconds ?? 0, Math.max(0, nowUnix - entry.bus.gpsUpdatedAt))
        : entry.bus.gpsAgeSeconds;

    nextMap.set(id, {
      missedPolls,
      bus: {
        ...entry.bus,
        gpsAgeSeconds: updatedAgeSec,
        missedPollCount: missedPolls,
      },
    });
  }

  return {
    nextMap,
    buses: Array.from(nextMap.values()).map((e) => e.bus),
  };
}

/**
 * Client-side completeness guard:
 * Ignores an incoming response with < 50% of previous bus count unless two polls in a row
 * confirm the drop.
 */
export function shouldAcceptClientDrop(params: {
  previousCount: number;
  incomingCount: number;
  pendingLowCountConfirmed: boolean;
  minCountForGuard?: number;
}): {
  accept: boolean;
  nextPendingLowCount: boolean;
  ignoredAsUnconfirmedDrop: boolean;
} {
  const minCount = params.minCountForGuard ?? CLIENT_MIN_COUNT_FOR_DROP_GUARD;
  if (
    params.previousCount >= minCount &&
    params.incomingCount < params.previousCount * SNAPSHOT_MIN_COMPLETENESS_RATIO
  ) {
    if (params.pendingLowCountConfirmed) {
      return {
        accept: true,
        nextPendingLowCount: false,
        ignoredAsUnconfirmedDrop: false,
      };
    }
    return {
      accept: false,
      nextPendingLowCount: true,
      ignoredAsUnconfirmedDrop: true,
    };
  }

  return {
    accept: true,
    nextPendingLowCount: false,
    ignoredAsUnconfirmedDrop: false,
  };
}
