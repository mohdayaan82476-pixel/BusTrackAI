import GtfsRealtimeBindings from "gtfs-realtime-bindings";
import { BusStop, BusTelemetry, LatLng } from "@/types/transit";
import {
  calculateBearing,
  classifyDelay,
  classifyMotionState,
  classifyServiceType,
  computeEtaMinutes,
  formatIstSecondsTo12h,
  haversineKm,
  isInHyderabadBounds,
  isNightServiceIST,
} from "@/lib/server/etaEngine";
import {
  ensureGtfsStaticLoading,
  getGtfsStaticIfReady,
  GtfsStaticData,
  waitForGtfsStatic,
} from "@/lib/server/gtfsStatic";

const DEFAULT_RT_BASE_URL = "https://maps.reclaim.city/tgsrtc/rt";
const CACHE_TTL_MS = 10_000;
const UPSTREAM_TIMEOUT_MS = 5_000;
const RECENT_BUS_RETENTION_MS = 10 * 60_000; // 10 min for SIGNAL_LOST / TRIP_ENDED tracking

export interface StopTimePrediction {
  stopId: string | null;
  stopSequence: number | null;
  arrivalUnix: number | null;
  departureUnix: number | null;
  delaySeconds: number | null;
}

export interface ParsedTripUpdate {
  tripId: string;
  routeId: string | null;
  delaySeconds: number | null;
  stopUpdatesByStopId: Map<string, StopTimePrediction>;
  stopUpdatesBySeq: Map<number, StopTimePrediction>;
}

export interface LiveFeedSnapshot {
  buses: BusTelemetry[];
  busesById: Map<string, BusTelemetry>;
  tripUpdates: Map<string, ParsedTripUpdate>;
  fetchedAtMs: number;
  feedHeaderTimestampSec: number | null;
  rawVehicleCount: number;
  enrichedWithGtfs: boolean;
  stale: boolean;
  lastError: string | null;
}

export type LiveFeedResult =
  | { ok: true; snapshot: LiveFeedSnapshot }
  | { ok: false; error: string };

interface LiveRealtimeGlobalStore {
  lastGood: LiveFeedSnapshot | null;
  recentlySeen: Map<string, { bus: BusTelemetry; seenAtMs: number }>;
  inFlight: Promise<LiveFeedResult> | null;
  lastError: string | null;
  lastAttemptAtMs: number | null;
}

const GLOBAL_KEY = "__SMARTBUS_GTFS_RT_V1__";

function getStore(): LiveRealtimeGlobalStore {
  const g = globalThis as unknown as Record<string, LiveRealtimeGlobalStore | undefined>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      lastGood: null,
      recentlySeen: new Map(),
      inFlight: null,
      lastError: null,
      lastAttemptAtMs: null,
    };
  }
  return g[GLOBAL_KEY]!;
}

export function getRealtimeFeedUrls(): {
  vehiclePositionsUrl: string;
  tripUpdatesUrl: string;
} {
  const baseUrl = (
    process.env.GTFS_RT_BASE_URL?.trim() || DEFAULT_RT_BASE_URL
  ).replace(/\/+$/, "");

  const vehiclePositionsUrl =
    process.env.TGSRTC_VEHICLE_POSITIONS_URL?.trim() ||
    `${baseUrl}/vehicle_positions.pb`;

  const tripUpdatesUrl =
    process.env.TGSRTC_TRIP_UPDATES_URL?.trim() ||
    `${baseUrl}/trip_updates.pb`;

  return { vehiclePositionsUrl, tripUpdatesUrl };
}

function toNumber(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "object" && "toNumber" in (val as Record<string, unknown>)) {
    const num = (val as { toNumber: () => number }).toNumber();
    return Number.isFinite(num) ? num : null;
  }
  const parsed = Number(val);
  return Number.isFinite(parsed) ? parsed : null;
}

async function fetchProtobufFeed(
  url: string,
  timeoutMs = UPSTREAM_TIMEOUT_MS
): Promise<GtfsRealtimeBindings.transit_realtime.FeedMessage> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      cache: "no-store",
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${url}`);
    }
    const buf = await res.arrayBuffer();
    return GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(
      new Uint8Array(buf)
    );
  } finally {
    clearTimeout(timer);
  }
}

function parseTripUpdatesFeed(
  feed: GtfsRealtimeBindings.transit_realtime.FeedMessage
): Map<string, ParsedTripUpdate> {
  const map = new Map<string, ParsedTripUpdate>();
  for (const entity of feed.entity ?? []) {
    const tu = entity.tripUpdate;
    const tripId = tu?.trip?.tripId?.trim();
    if (!tu || !tripId) continue;

    const stopUpdatesByStopId = new Map<string, StopTimePrediction>();
    const stopUpdatesBySeq = new Map<number, StopTimePrediction>();
    let firstDelay: number | null = toNumber(tu.delay);

    for (const stu of tu.stopTimeUpdate ?? []) {
      const stopId = stu.stopId?.trim() || null;
      const stopSequence = toNumber(stu.stopSequence);
      const arrivalUnix = toNumber(stu.arrival?.time);
      const departureUnix = toNumber(stu.departure?.time);
      const delaySeconds =
        toNumber(stu.arrival?.delay) ?? toNumber(stu.departure?.delay);

      if (firstDelay === null && delaySeconds !== null) {
        firstDelay = delaySeconds;
      }

      const pred: StopTimePrediction = {
        stopId,
        stopSequence,
        arrivalUnix,
        departureUnix,
        delaySeconds,
      };
      if (stopId) stopUpdatesByStopId.set(stopId, pred);
      if (stopSequence !== null) stopUpdatesBySeq.set(stopSequence, pred);
    }

    map.set(tripId, {
      tripId,
      routeId: tu.trip?.routeId?.trim() || null,
      delaySeconds: firstDelay,
      stopUpdatesByStopId,
      stopUpdatesBySeq,
    });
  }
  return map;
}

function mapOccupancyStatus(
  status: number | null | undefined
): "Low" | "Moderate" | "Crowded" {
  if (status === 0 || status === 1) return "Low";
  if (status === 3 || status === 4 || status === 5 || status === 6) return "Crowded";
  return "Moderate";
}

function buildBusTelemetryFromFeed(
  vpFeed: GtfsRealtimeBindings.transit_realtime.FeedMessage,
  tripUpdates: Map<string, ParsedTripUpdate>,
  gtfs: GtfsStaticData | null,
  fetchedAtMs: number
): {
  buses: BusTelemetry[];
  busesById: Map<string, BusTelemetry>;
  feedHeaderTimestampSec: number | null;
  rawVehicleCount: number;
} {
  const nowUnix = Math.floor(fetchedAtMs / 1000);
  const feedHeaderTimestampSec = toNumber(vpFeed.header?.timestamp);
  const nightService = isNightServiceIST(fetchedAtMs);
  const buses: BusTelemetry[] = [];
  const busesById = new Map<string, BusTelemetry>();
  let rawVehicleCount = 0;

  for (const entity of vpFeed.entity ?? []) {
    const vp = entity.vehicle;
    if (!vp?.position) continue;
    rawVehicleCount++;

    const lat = toNumber(vp.position.latitude);
    const lng = toNumber(vp.position.longitude);
    if (lat === null || lng === null || !isInHyderabadBounds(lat, lng)) {
      continue;
    }

    const vehicleId = (
      vp.vehicle?.id?.trim() ||
      entity.id?.trim() ||
      ""
    );
    if (!vehicleId) continue;

    // Strictly use vehicle's own GPS telemetry timestamp (Unix seconds).
    const rawVehicleTs = toNumber(vp.timestamp);
    const gpsUpdatedAt =
      rawVehicleTs !== null && rawVehicleTs > 1_000_000_000
        ? Math.floor(rawVehicleTs)
        : feedHeaderTimestampSec !== null && feedHeaderTimestampSec > 1_000_000_000
          ? Math.floor(feedHeaderTimestampSec)
          : null;

    const gpsAgeSeconds =
      gpsUpdatedAt !== null ? Math.max(0, Math.floor(nowUnix - gpsUpdatedAt)) : null;

    // Speed in GTFS-RT is m/s; convert to km/h (if feed supplies valid speed).
    const rawSpeedMs = toNumber(vp.position.speed);
    const hasSpeed = rawSpeedMs !== null && rawSpeedMs >= 0;
    const speedKmh = hasSpeed
      ? Number(Math.min(85, Math.max(0, rawSpeedMs * 3.6)).toFixed(1))
      : 0;

    const rawBearing = toNumber(vp.position.bearing);
    let bearing =
      rawBearing !== null ? Math.round(((rawBearing % 360) + 360) % 360) : 0;

    const tripId = vp.trip?.tripId?.trim() || null;
    const staticTrip = tripId && gtfs ? gtfs.trips.get(tripId) : undefined;
    const routeId = vp.trip?.routeId?.trim() || staticTrip?.routeId || null;

    // Skip unassigned/depot vehicles with neither routeId nor tripId
    if (!routeId && !tripId) {
      continue;
    }

    // When GTFS static is loaded, require the route or trip to exist in TGSRTC GTFS
    if (gtfs && !(routeId && gtfs.routes.has(routeId)) && !staticTrip) {
      continue;
    }

    // Skip stale parked vehicles (> 5 min old) from the active fleet snapshot
    if (gpsAgeSeconds !== null && gpsAgeSeconds > 300) {
      continue;
    }

    const staticRoute = routeId && gtfs ? gtfs.routes.get(routeId) : undefined;

    const routeNumber =
      staticRoute?.shortName ||
      routeId ||
      vp.vehicle?.label?.trim() ||
      vehicleId;

    const origin = staticRoute?.origin || "";
    const destination = staticRoute?.destination || "";
    const routeName =
      staticRoute?.longName ||
      (origin && destination ? `${origin} → ${destination}` : `Route ${routeNumber}`);
    const serviceType = classifyServiceType(routeNumber, routeName);

    const tripUpdate = tripId ? tripUpdates.get(tripId) : undefined;

    // Build stops and path from GTFS static if available
    const canonicalStops = routeId && gtfs ? gtfs.routeCanonicalStops.get(routeId) : undefined;
    const busStops: BusStop[] = [];
    let currentStopIdx = 0;

    if (canonicalStops && gtfs && canonicalStops.length > 0) {
      let bestDist = Infinity;
      const vpStopId = vp.stopId?.trim() || null;
      const vpSeq = toNumber(vp.currentStopSequence);
      let matchedByFeed = -1;

      for (let i = 0; i < canonicalStops.length; i++) {
        const entry = canonicalStops[i];
        const st = gtfs.stops.get(entry.stopId);
        if (!st) continue;
        const idx = busStops.length;
        busStops.push({
          id: st.id,
          name: st.name,
          lat: st.lat,
          lng: st.lng,
        });
        if (vpStopId && st.id === vpStopId) {
          matchedByFeed = idx;
        } else if (vpSeq !== null && entry.seq === vpSeq && matchedByFeed < 0) {
          matchedByFeed = idx;
        }
        const d = haversineKm(lat, lng, st.lat, st.lng);
        if (d < bestDist) {
          bestDist = d;
          currentStopIdx = idx;
        }
      }

      if (matchedByFeed >= 0) {
        currentStopIdx = matchedByFeed;
      }

      // Derive heading toward next stop if vehicle GPS didn't include bearing
      if (rawBearing === null && busStops.length > currentStopIdx + 1) {
        const ahead = busStops[currentStopIdx + 1];
        bearing = calculateBearing(lat, lng, ahead.lat, ahead.lng);
      }
    }

    const nextStopObj =
      busStops[currentStopIdx] ??
      (vp.stopId && gtfs ? gtfs.stops.get(vp.stopId.trim()) : undefined) ??
      null;

    const nextStopName = nextStopObj?.name || destination || "En route";
    const distToNextStopKm = nextStopObj
      ? Number(haversineKm(lat, lng, nextStopObj.lat, nextStopObj.lng).toFixed(2))
      : 0;

    const nextStopTu = nextStopObj
      ? tripUpdate?.stopUpdatesByStopId.get(nextStopObj.id)
      : undefined;

    const etaMinutes = computeEtaMinutes({
      distanceKm: distToNextStopKm,
      speedKmh: hasSpeed ? speedKmh : null,
      tripUpdateArrivalUnix: nextStopTu?.arrivalUnix ?? nextStopTu?.departureUnix ?? null,
      nowUnix,
    });

    const delaySeconds =
      nextStopTu?.delaySeconds ?? tripUpdate?.delaySeconds ?? null;
    const actualDelayMins =
      delaySeconds !== null ? Math.round(delaySeconds / 60) : null;
    const delayMinutes = actualDelayMins ?? 0;
    const { severity, statusLabel } = classifyDelay(delayMinutes);

    const lastStopObj = busStops.length > 0 ? busStops[busStops.length - 1] : null;
    const distToFinalKm = lastStopObj
      ? haversineKm(lat, lng, lastStopObj.lat, lastStopObj.lng)
      : undefined;
    const motionState = classifyMotionState(speedKmh, distToFinalKm);

    const tripWindow = tripId && gtfs ? gtfs.tripWindows.get(tripId) : undefined;
    const scheduledStartIST = tripWindow ? formatIstSecondsTo12h(tripWindow[0]) : null;
    const scheduledEndIST = tripWindow ? formatIstSecondsTo12h(tripWindow[1]) : null;

    const shapePath = routeId && gtfs ? gtfs.routeShapes.get(routeId) : undefined;
    const routePath: LatLng[] =
      shapePath && shapePath.length >= 2
        ? shapePath
        : busStops.length >= 2
          ? busStops.map((s) => ({ lat: s.lat, lng: s.lng }))
          : [{ lat, lng }];

    const pathProgress =
      busStops.length > 1
        ? Number((currentStopIdx / (busStops.length - 1)).toFixed(3))
        : 0;

    const vehiclePlate =
      vp.vehicle?.licensePlate?.trim() || vp.vehicle?.label?.trim() || "";

    const bus: BusTelemetry = {
      id: vehicleId,
      routeNumber,
      routeName,
      origin: origin || (busStops[0]?.name ?? ""),
      destination: destination || (lastStopObj?.name ?? ""),
      corridor:
        serviceType === "pushpak"
          ? "Pushpak Airport"
          : origin && destination
            ? `${origin} – ${destination}`
            : "Hyderabad TGSRTC",
      lat,
      lng,
      bearing,
      speedKmh,
      motionState,
      serviceType,
      isNightService: nightService,
      distanceKm: distToNextStopKm,
      etaMinutes,
      delayMinutes,
      statusLabel,
      severity,
      nextStop: nextStopName,
      occupancy: mapOccupancyStatus(vp.occupancyStatus),
      vehiclePlate,
      routePath,
      stops: busStops,
      pathProgress,
      updatedAt:
        gpsUpdatedAt !== null
          ? new Date(gpsUpdatedAt * 1000).toISOString()
          : new Date(fetchedAtMs).toISOString(),
      gpsUpdatedAt,
      gpsAgeSeconds,
      scheduledStartIST,
      scheduledEndIST,
      hasTripUpdate: Boolean(tripUpdate),
      tripId,
      routeId,
      serverTimestampMs: fetchedAtMs,
      lifecycleState:
        gpsAgeSeconds !== null && gpsAgeSeconds >= 60 ? "signal_lost" : "live",
      tripCompleted: motionState === "arrived",
      actualDelayMins,
    };

    // Deduplicate if feed repeats a vehicleId (keep fresher timestamp)
    const prev = busesById.get(vehicleId);
    if (!prev || (bus.gpsUpdatedAt ?? 0) >= (prev.gpsUpdatedAt ?? 0)) {
      busesById.set(vehicleId, bus);
    }
  }

  for (const bus of busesById.values()) {
    buses.push(bus);
  }

  return {
    buses,
    busesById,
    feedHeaderTimestampSec,
    rawVehicleCount,
  };
}

/**
 * Fetches live GTFS-RT feeds with 10s module cache, 5s timeout, and in-flight deduplication.
 * On upstream failure, returns last known good snapshot with stale: true (or { ok: false } if none).
 */
export async function getLiveTransitSnapshot(): Promise<LiveFeedResult> {
  const store = getStore();
  const nowMs = Date.now();

  // Trigger background static GTFS load once so subsequent/current requests enrich cleanly
  void ensureGtfsStaticLoading();

  const staticReadyNow = Boolean(getGtfsStaticIfReady());
  const cacheStillValid =
    store.lastGood &&
    nowMs - store.lastGood.fetchedAtMs < CACHE_TTL_MS &&
    (store.lastGood.enrichedWithGtfs || !staticReadyNow);

  if (cacheStillValid && store.lastGood) {
    return {
      ok: true,
      snapshot: { ...store.lastGood, stale: false },
    };
  }

  if (store.inFlight) {
    return store.inFlight;
  }

  store.inFlight = (async (): Promise<LiveFeedResult> => {
    store.lastAttemptAtMs = Date.now();
    const { vehiclePositionsUrl, tripUpdatesUrl } = getRealtimeFeedUrls();

    try {
      const [vpRes, tuRes, gtfs] = await Promise.all([
        fetchProtobufFeed(vehiclePositionsUrl, UPSTREAM_TIMEOUT_MS).then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason) => ({ status: "rejected" as const, reason })
        ),
        fetchProtobufFeed(tripUpdatesUrl, UPSTREAM_TIMEOUT_MS).then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason) => ({ status: "rejected" as const, reason })
        ),
        waitForGtfsStatic(6000),
      ]);

      if (vpRes.status === "rejected") {
        throw vpRes.reason instanceof Error
          ? vpRes.reason
          : new Error(String(vpRes.reason));
      }

      const tripUpdates =
        tuRes.status === "fulfilled"
          ? parseTripUpdatesFeed(tuRes.value)
          : new Map<string, ParsedTripUpdate>();

      const tuErrorNote =
        tuRes.status === "rejected"
          ? `trip_updates unavailable: ${
              tuRes.reason instanceof Error ? tuRes.reason.message : String(tuRes.reason)
            }`
          : null;

      const fetchedAtMs = Date.now();
      const built = buildBusTelemetryFromFeed(
        vpRes.value,
        tripUpdates,
        gtfs,
        fetchedAtMs
      );

      const snapshot: LiveFeedSnapshot = {
        buses: built.buses,
        busesById: built.busesById,
        tripUpdates,
        fetchedAtMs,
        feedHeaderTimestampSec: built.feedHeaderTimestampSec,
        rawVehicleCount: built.rawVehicleCount,
        enrichedWithGtfs: Boolean(gtfs),
        stale: false,
        lastError: tuErrorNote,
      };

      store.lastGood = snapshot;
      store.lastError = tuErrorNote;

      // Update recently seen map for graceful SIGNAL_LOST tracking
      for (const bus of built.buses) {
        store.recentlySeen.set(bus.id, { bus, seenAtMs: fetchedAtMs });
      }
      for (const [id, entry] of store.recentlySeen.entries()) {
        if (fetchedAtMs - entry.seenAtMs > RECENT_BUS_RETENTION_MS) {
          store.recentlySeen.delete(id);
        }
      }

      return { ok: true, snapshot };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      store.lastError = message;

      if (store.lastGood) {
        const staleSnapshot: LiveFeedSnapshot = {
          ...store.lastGood,
          stale: true,
          lastError: message,
        };
        return { ok: true, snapshot: staleSnapshot };
      }

      return { ok: false, error: message };
    } finally {
      store.inFlight = null;
    }
  })();

  return store.inFlight;
}

export function getRecentlySeenBus(busId: string): BusTelemetry | null {
  const store = getStore();
  const entry = store.recentlySeen.get(busId);
  if (!entry) return null;
  const nowUnix = Math.floor(Date.now() / 1000);
  const ageSec =
    typeof entry.bus.gpsUpdatedAt === "number"
      ? Math.max(0, nowUnix - entry.bus.gpsUpdatedAt)
      : Math.max(0, Math.floor((Date.now() - entry.seenAtMs) / 1000));
  return {
    ...entry.bus,
    gpsAgeSeconds: ageSec,
    lifecycleState: ageSec >= 600 ? "trip_ended" : "signal_lost",
  };
}

export function getLiveFeedHealthMeta(): {
  hasSnapshot: boolean;
  vehicleCount: number;
  rawVehicleCount: number;
  feedAgeSeconds: number | null;
  lastPollAt: string | null;
  lastError: string | null;
  stale: boolean;
} {
  const store = getStore();
  const snap = store.lastGood;
  if (!snap) {
    return {
      hasSnapshot: false,
      vehicleCount: 0,
      rawVehicleCount: 0,
      feedAgeSeconds: null,
      lastPollAt: null,
      lastError: store.lastError,
      stale: false,
    };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const feedAgeSeconds =
    snap.feedHeaderTimestampSec !== null
      ? Math.max(0, nowSec - snap.feedHeaderTimestampSec)
      : Math.max(0, Math.floor((Date.now() - snap.fetchedAtMs) / 1000));

  return {
    hasSnapshot: true,
    vehicleCount: snap.buses.length,
    rawVehicleCount: snap.rawVehicleCount,
    feedAgeSeconds,
    lastPollAt: new Date(snap.fetchedAtMs).toISOString(),
    lastError: store.lastError,
    stale: Date.now() - snap.fetchedAtMs > CACHE_TTL_MS * 2 && Boolean(store.lastError),
  };
}
