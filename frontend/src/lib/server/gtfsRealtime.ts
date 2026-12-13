import crypto from "crypto";
import GtfsRealtimeBindings from "gtfs-realtime-bindings";
import {
  ActiveFilterFunnel,
  BusCategoryCounts,
  BusDiagnostics,
  BusDirectionStatus,
  BusStop,
  BusTelemetry,
  BusVerificationCategory,
  FailedBusSample,
  GpsOnlyBreakdownReport,
  GpsOnlySampleBus,
  LatLng,
  PollLogEntry,
  RawFeedEntitySnapshot,
  UnknownIdentitySample,
  VehiclePingSample,
} from "@/types/transit";
import {
  calculateBearing,
  classifyDelay,
  classifyMotionState,
  classifyServiceType,
  computeEtaMinutes,
  haversineKm,
  isInHyderabadBounds,
  isNightServiceIST,
} from "@/lib/server/etaEngine";
import {
  type CanonicalStopEntry,
  ensureGtfsStaticLoading,
  evaluateMatchedTripDirection,
  findNearestStaticStopWithinMeters,
  getDirectionCandidatesForRoute,
  getGtfsStaticIfReady,
  GtfsStaticData,
  resolveTripShapeAndStops,
} from "@/lib/server/gtfsStatic";
import {
  getPersistenceMode,
  loadSharedPingHistory,
  type PersistenceMode,
  saveSharedPingHistory,
} from "@/lib/server/sharedStateStore";
import {
  computeAdaptiveLiveThresholdSec,
  computeBusMedianPingIntervalSec,
  computeFleetMedianPingIntervalSec,
  DEFAULT_FLEET_MEDIAN_PING_SEC,
  evaluateBusPlausibility,
  evaluateParkedState,
  findNextStopIndexOnShape,
  matchStaticTrip,
  MAX_SERVER_PING_HISTORY,
  MOVING_MIN_SPEED_KMH,
  resolveVehicleIdentityAndPlate,
} from "@/lib/transitPlausibility";
import {
  ACTIVE_INTERVAL_MULTIPLIER,
  ACTIVE_MIN_WINDOW_SEC,
  applyBusHysteresis,
  computeTenMinMotionMetrics,
  createEmptyBreakdownBuckets,
  detectStationaryClusters,
  evaluateStrictGpsOnlyMoving,
  type HysteresisEntry,
  recordBreakdownEntry,
  SCHEDULE_UNAVAILABLE_NOTE,
  selectTripUpdatesWithFallback,
  TRIP_UPDATES_MAX_STALE_MS,
  UNVERIFIED_NOTE,
  validateIncomingSnapshot,
} from "@/lib/snapshotStability";

const DEFAULT_RT_BASE_URL = "https://maps.reclaim.city/tgsrtc/rt";
const CACHE_TTL_MS = 8_000;
const UPSTREAM_TIMEOUT_MS = 8_000;
const RECENT_BUS_RETENTION_MS = 10 * 60_000;
const VEHICLE_HISTORY_RETENTION_MS = 45 * 60_000; // Keep 45 min history for 30+ min depot stationary checks
const MAX_POLL_LOGS = 20;
const MAX_STORED_UNVERIFIED = 400;

export type FeedFetchStatus =
  | "idle"
  | "ok"
  | "http_error"
  | "timeout"
  | "parse_error"
  | "egress_blocked"
  | "network_error";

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
  startDate: string | null;
  startTime: string | null;
  delaySeconds: number | null;
  stopUpdatesByStopId: Map<string, StopTimePrediction>;
  stopUpdatesBySeq: Map<number, StopTimePrediction>;
}

export interface LiveFeedSnapshot {
  buses: BusTelemetry[];
  unverifiedBuses: BusTelemetry[];
  busesById: Map<string, BusTelemetry>;
  tripUpdates: Map<string, ParsedTripUpdate>;
  fetchedAtMs: number;
  feedHeaderTimestampSec: number | null;
  rawVehicleCount: number;
  hyderabadVehicleCount: number;
  categoryCounts: BusCategoryCounts;
  hysteresisRetainedCount: number;
  fleetMedianPingIntervalSec: number;
  funnel: ActiveFilterFunnel;
  enrichedWithGtfs: boolean;
  stale: boolean;
  lastError: string | null;
}

export type LiveFeedResult =
  | { ok: true; snapshot: LiveFeedSnapshot }
  | { ok: false; error: string; egressBlocked: boolean };

interface VehicleHistoryEntry {
  pings: VehiclePingSample[];
  lastSeenAtMs: number;
}

interface LiveRealtimeGlobalStore {
  instanceId: string;
  pollSeq: number;
  pollLogs: PollLogEntry[];
  lastGood: LiveFeedSnapshot | null;
  lastGoodTripUpdates: Map<string, ParsedTripUpdate> | null;
  lastGoodTripUpdatesAtMs: number | null;
  lastTripUpdatesMeta: {
    httpStatus: number | null;
    bytes: number | null;
    entityCount: number;
    durationMs: number;
    error: string | null;
  } | null;
  lastVehiclePositionsMeta: {
    httpStatus: number | null;
    bytes: number | null;
    entityCount: number;
    durationMs: number;
    error: string | null;
  } | null;
  activeRegistry: Map<string, HysteresisEntry>;
  recentlySeen: Map<string, { bus: BusTelemetry; seenAtMs: number }>;
  vehicleHistory: Map<string, VehicleHistoryEntry>;
  sharedHistoryLoaded: boolean;
  fleetMedianPingIntervalSec: number;
  inFlight: Promise<LiveFeedResult> | null;
  coldStartMs: number | null;
  lastError: string | null;
  lastAttemptAtMs: number | null;
  feedFetchStatus: FeedFetchStatus;
  httpStatus: number | null;
  tripUpdatesHttpStatus: number | null;
  responseBytes: number | null;
  egressBlocked: boolean;
}

const GLOBAL_KEY = "__SMARTBUS_GTFS_RT_V4__";

function createProcessInstanceId(): string {
  return `inst-${crypto.randomBytes(6).toString("hex")}`;
}

function getStore(): LiveRealtimeGlobalStore {
  const g = globalThis as unknown as Record<string, LiveRealtimeGlobalStore | undefined>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      instanceId: createProcessInstanceId(),
      pollSeq: 0,
      pollLogs: [],
      lastGood: null,
      lastGoodTripUpdates: null,
      lastGoodTripUpdatesAtMs: null,
      lastTripUpdatesMeta: null,
      lastVehiclePositionsMeta: null,
      activeRegistry: new Map(),
      recentlySeen: new Map(),
      vehicleHistory: new Map(),
      sharedHistoryLoaded: false,
      fleetMedianPingIntervalSec: DEFAULT_FLEET_MEDIAN_PING_SEC,
      inFlight: null,
      coldStartMs: null,
      lastError: null,
      lastAttemptAtMs: null,
      feedFetchStatus: "idle",
      httpStatus: null,
      tripUpdatesHttpStatus: null,
      responseBytes: null,
      egressBlocked: false,
    };
  }
  return g[GLOBAL_KEY]!;
}

export function getRealtimeFeedUrls(): {
  baseUrl: string;
  vehiclePositionsUrl: string;
  tripUpdatesUrl: string;
} {
  const rawBase = (process.env.GTFS_RT_BASE_URL ?? "")
    .trim()
    .replace(/\/+$/, "");
  const baseUrl = rawBase || DEFAULT_RT_BASE_URL;

  const rawVp = (process.env.TGSRTC_VEHICLE_POSITIONS_URL ?? "").trim();
  const rawTu = (process.env.TGSRTC_TRIP_UPDATES_URL ?? "").trim();

  const vehiclePositionsUrl = (rawVp || `${baseUrl}/vehicle_positions.pb`).replace(
    /([^:]\/)\/+/g,
    "$1"
  );
  const tripUpdatesUrl = (rawTu || `${baseUrl}/trip_updates.pb`).replace(
    /([^:]\/)\/+/g,
    "$1"
  );

  return { baseUrl, vehiclePositionsUrl, tripUpdatesUrl };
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

function formatNowIstTime(ms: number): string {
  try {
    return new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

class FeedFetchError extends Error {
  readonly statusKind: FeedFetchStatus;
  readonly httpStatus: number | null;
  readonly responseBytes: number | null;
  readonly durationMs: number;
  readonly egressBlocked: boolean;

  constructor(
    message: string,
    opts: {
      statusKind: FeedFetchStatus;
      httpStatus?: number | null;
      responseBytes?: number | null;
      durationMs?: number;
      egressBlocked?: boolean;
    }
  ) {
    super(message);
    this.name = "FeedFetchError";
    this.statusKind = opts.statusKind;
    this.httpStatus = opts.httpStatus ?? null;
    this.responseBytes = opts.responseBytes ?? null;
    this.durationMs = opts.durationMs ?? 0;
    this.egressBlocked = Boolean(opts.egressBlocked);
  }
}

const EGRESS_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EACCES",
  "EPERM",
  "ERR_NETWORK",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

function extractNetworkCauseCode(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { code?: unknown; cause?: unknown };
  if (typeof e.code === "string" && e.code) return e.code;
  if (e.cause && typeof e.cause === "object") {
    const c = e.cause as { code?: unknown };
    if (typeof c.code === "string" && c.code) return c.code;
  }
  return null;
}

async function fetchProtobufFeed(
  url: string,
  timeoutMs = UPSTREAM_TIMEOUT_MS
): Promise<{
  feed: GtfsRealtimeBindings.transit_realtime.FeedMessage;
  httpStatus: number;
  bytes: number;
  durationMs: number;
}> {
  const startMs = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let httpStatus: number | null = null;
  let bytes: number | null = null;

  try {
    const res = await fetch(url, {
      cache: "no-store",
      headers: {
        "User-Agent": "SmartBusApp/1.0",
        Accept: "application/octet-stream",
      },
      signal: controller.signal,
    });
    httpStatus = res.status;
    const buf = await res.arrayBuffer();
    bytes = buf.byteLength;
    const durationMs = Date.now() - startMs;

    if (!res.ok) {
      const msg = `Feed returned ${res.status}`;
      console.error("[GTFS-RT] Upstream HTTP error", {
        url,
        httpStatus,
        bytes,
        durationMs,
        error: msg,
      });
      throw new FeedFetchError(msg, {
        statusKind: "http_error",
        httpStatus,
        responseBytes: bytes,
        durationMs,
      });
    }

    try {
      const feed = GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(
        new Uint8Array(buf)
      );
      return { feed, httpStatus, bytes, durationMs };
    } catch (parseErr: unknown) {
      const detail = parseErr instanceof Error ? parseErr.message : String(parseErr);
      console.error("[GTFS-RT] Protobuf parse error", {
        url,
        httpStatus,
        bytes,
        durationMs,
        parseError: detail,
      });
      throw new FeedFetchError(`Parse error: ${detail}`, {
        statusKind: "parse_error",
        httpStatus,
        responseBytes: bytes,
        durationMs,
      });
    }
  } catch (err: unknown) {
    if (err instanceof FeedFetchError) {
      throw err;
    }

    const durationMs = Date.now() - startMs;
    const isAbort =
      (err instanceof Error && err.name === "AbortError") ||
      (err instanceof Error && err.message.toLowerCase().includes("aborted"));

    if (isAbort) {
      const msg = "Timed out";
      console.error("[GTFS-RT] Upstream timeout", { url, timeoutMs, durationMs, error: msg });
      throw new FeedFetchError(msg, {
        statusKind: "timeout",
        httpStatus,
        responseBytes: bytes,
        durationMs,
      });
    }

    const code = extractNetworkCauseCode(err);
    const rawMsg = err instanceof Error ? err.message : String(err);
    const egressBlocked = Boolean(code && EGRESS_ERROR_CODES.has(code));
    const msg = egressBlocked
      ? `Outgoing requests blocked by sandbox (${code})`
      : code
        ? `${rawMsg} (${code})`
        : rawMsg;

    console.error("[GTFS-RT] Upstream network exception", {
      url,
      httpStatus,
      bytes,
      durationMs,
      code,
      egressBlocked,
      error: rawMsg,
    });

    throw new FeedFetchError(msg, {
      statusKind: egressBlocked ? "egress_blocked" : "network_error",
      httpStatus,
      responseBytes: bytes,
      durationMs,
      egressBlocked,
    });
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
      startDate: tu.trip?.startDate?.trim() || null,
      startTime: tu.trip?.startTime?.trim() || null,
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

function recordVehiclePing(
  store: LiveRealtimeGlobalStore,
  vehicleId: string,
  sample: VehiclePingSample,
  seenAtMs: number
): VehiclePingSample[] {
  const stampedSample: VehiclePingSample = {
    ...sample,
    serverSeenAtMs: sample.serverSeenAtMs ?? seenAtMs,
  };
  const existing = store.vehicleHistory.get(vehicleId);
  if (!existing) {
    const pings = [stampedSample];
    store.vehicleHistory.set(vehicleId, { pings, lastSeenAtMs: seenAtMs });
    return pings;
  }

  existing.lastSeenAtMs = seenAtMs;
  const last = existing.pings[existing.pings.length - 1];
  if (!last || stampedSample.tsUnix > last.tsUnix) {
    existing.pings.push(stampedSample);
    if (existing.pings.length > MAX_SERVER_PING_HISTORY) {
      existing.pings = existing.pings.slice(-MAX_SERVER_PING_HISTORY);
    }
  } else if (stampedSample.tsUnix === last.tsUnix) {
    // Preserve the FIRST moment our server observed this ping timestamp
    existing.pings[existing.pings.length - 1] = {
      ...stampedSample,
      serverSeenAtMs: last.serverSeenAtMs ?? stampedSample.serverSeenAtMs,
    };
  }
  return existing.pings;
}

function pruneVehicleHistory(store: LiveRealtimeGlobalStore, nowMs: number): void {
  for (const [vid, entry] of store.vehicleHistory.entries()) {
    if (nowMs - entry.lastSeenAtMs > VEHICLE_HISTORY_RETENTION_MS) {
      store.vehicleHistory.delete(vid);
    }
  }
}

interface RawVehicleCandidate {
  vp: GtfsRealtimeBindings.transit_realtime.IVehiclePosition;
  vehicleId: string;
  rawVehicleId: string | null;
  rawVehicleLabel: string | null;
  rawLicensePlate: string | null;
  rawTimestampUnix: number | null;
  rawSpeedMs: number | null;
  lat: number;
  lng: number;
  gpsUpdatedAt: number | null;
  gpsAgeSeconds: number | null;
  hasSpeed: boolean;
  speedKmh: number;
  rawBearing: number | null;
  tripId: string | null;
  rtRouteId: string | null;
  rtStartDate: string | null;
  rtStartTime: string | null;
  pings: VehiclePingSample[];
}

function pickRandomSamples<T>(items: T[], count: number): T[] {
  if (items.length <= count) return [...items];
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy.slice(0, count);
}

function buildBusTelemetryFromFeed(
  vpFeed: GtfsRealtimeBindings.transit_realtime.FeedMessage,
  tripUpdates: Map<string, ParsedTripUpdate>,
  gtfs: GtfsStaticData | null,
  fetchedAtMs: number,
  store: LiveRealtimeGlobalStore
): {
  buses: BusTelemetry[];
  unverifiedBuses: BusTelemetry[];
  busesById: Map<string, BusTelemetry>;
  feedHeaderTimestampSec: number | null;
  rawVehicleCount: number;
  hyderabadVehicleCount: number;
  categoryCounts: BusCategoryCounts;
  fleetMedianPingIntervalSec: number;
  funnel: ActiveFilterFunnel;
} {
  const nowUnix = Math.floor(fetchedAtMs / 1000);
  const feedHeaderTimestampSec = toNumber(vpFeed.header?.timestamp);
  const nightService = isNightServiceIST(fetchedAtMs);
  const buses: BusTelemetry[] = [];
  const unverifiedPool: BusTelemetry[] = [];
  const busesById = new Map<string, BusTelemetry>();
  let rawVehicleCount = 0;
  let hyderabadVehicleCount = 0;

  // Funnel counters across all Hyderabad vehicles
  let noTripIdInVp = 0;
  let tripIdMissingInTu = 0;
  let noStaticTripMatch = 0;
  let pingOlderThanThreshold = 0;
  let neverMovedOrDepot = 0;
  let inStationaryClusterCount = 0;
  let outOfServiceEnded = 0;
  let directionSwitchedCount = 0;
  let directionSuppressedCount = 0;

  const categoryCounts: BusCategoryCounts = {
    scheduledInService: 0,
    movingGpsOnly: 0,
    parked: 0,
    unknownIdentity: 0,
    unverified: 0,
    outOfService: 0,
  };

  const movingGpsOnlyBreakdown = createEmptyBreakdownBuckets();
  const allGpsOnlyBreakdown = createEmptyBreakdownBuckets();

  const strictMovingSamplesPool: GpsOnlySampleBus[] = [];
  const otherGpsOnlySamplesPool: GpsOnlySampleBus[] = [];
  const unknownIdentitySamplesPool: UnknownIdentitySample[] = [];

  const failedSamplesAge: FailedBusSample[] = [];
  const failedSamplesStationary: FailedBusSample[] = [];
  const failedSamplesEnded: FailedBusSample[] = [];

  // Pass 1: Collect all Hyderabad vehicles & record server-side ping history
  const candidates = new Map<string, RawVehicleCandidate>();

  for (const entity of vpFeed.entity ?? []) {
    const vp = entity.vehicle;
    if (!vp?.position) continue;
    rawVehicleCount++;

    const lat = toNumber(vp.position.latitude);
    const lng = toNumber(vp.position.longitude);
    if (lat === null || lng === null || !isInHyderabadBounds(lat, lng)) {
      continue;
    }
    hyderabadVehicleCount++;

    const rawVehicleId = vp.vehicle?.id?.trim() || null;
    const rawVehicleLabel = vp.vehicle?.label?.trim() || null;
    const rawLicensePlate = vp.vehicle?.licensePlate?.trim() || null;
    const vehicleId = rawVehicleId || entity.id?.trim() || "";
    if (!vehicleId) continue;

    const rawVehicleTs = toNumber(vp.timestamp);
    const rawTimestampUnix =
      rawVehicleTs !== null && rawVehicleTs > 0 ? Math.floor(rawVehicleTs) : null;
    const gpsUpdatedAt =
      rawVehicleTs !== null && rawVehicleTs > 1_000_000_000
        ? Math.floor(rawVehicleTs)
        : feedHeaderTimestampSec !== null && feedHeaderTimestampSec > 1_000_000_000
          ? Math.floor(feedHeaderTimestampSec)
          : null;

    const gpsAgeSeconds =
      gpsUpdatedAt !== null ? Math.max(0, Math.floor(nowUnix - gpsUpdatedAt)) : null;

    const rawSpeedMs = toNumber(vp.position.speed);
    const hasSpeed = rawSpeedMs !== null && rawSpeedMs >= 0;
    const speedKmh = hasSpeed
      ? Number(Math.min(85, Math.max(0, rawSpeedMs * 3.6)).toFixed(1))
      : 0;

    const rawBearing = toNumber(vp.position.bearing);
    const tripId = vp.trip?.tripId?.trim() || null;
    const rtRouteId = vp.trip?.routeId?.trim() || null;
    const rtStartDate = vp.trip?.startDate?.trim() || null;
    const rtStartTime = vp.trip?.startTime?.trim() || null;

    const pings =
      gpsUpdatedAt !== null
        ? recordVehiclePing(
            store,
            vehicleId,
            { tsUnix: gpsUpdatedAt, lat, lng, speedKmh },
            fetchedAtMs
          )
        : store.vehicleHistory.get(vehicleId)?.pings ?? [];

    const prev = candidates.get(vehicleId);
    if (!prev || (gpsUpdatedAt ?? 0) >= (prev.gpsUpdatedAt ?? 0)) {
      candidates.set(vehicleId, {
        vp,
        vehicleId,
        rawVehicleId,
        rawVehicleLabel,
        rawLicensePlate,
        rawTimestampUnix,
        rawSpeedMs,
        lat,
        lng,
        gpsUpdatedAt,
        gpsAgeSeconds,
        hasSpeed,
        speedKmh,
        rawBearing,
        tripId,
        rtRouteId,
        rtStartDate,
        rtStartTime,
        pings: [...pings],
      });
    }
  }

  hyderabadVehicleCount = candidates.size;

  pruneVehicleHistory(store, fetchedAtMs);

  const fleetMedianPingIntervalSec = computeFleetMedianPingIntervalSec(
    Array.from(store.vehicleHistory.values()).map((entry) => entry.pings)
  );
  store.fleetMedianPingIntervalSec = fleetMedianPingIntervalSec;

  // Pass 1.5: Detect stationary depot clusters (>= 5 other stationary buses within 150 m)
  const clusterPoints = Array.from(candidates.values()).map((c) => {
    const m = computeTenMinMotionMetrics(c.pings);
    const isStationary =
      c.speedKmh < MOVING_MIN_SPEED_KMH ||
      (m.span10mSec >= 120 &&
        m.displacement10mMeters !== null &&
        m.displacement10mMeters < 50);
    return {
      vehicleId: c.vehicleId,
      lat: c.lat,
      lng: c.lng,
      isStationary,
    };
  });
  const clusterMap = detectStationaryClusters(clusterPoints);

  // Pass 2: Strictly classify EVERY Hyderabad candidate into one of the 5 categories:
  // "scheduled_in_service" | "moving_gps_only" | "parked" | "unverified" | "out_of_service"
  for (const cand of candidates.values()) {
    const {
      vp,
      vehicleId,
      rawVehicleId,
      rawVehicleLabel,
      rawLicensePlate,
      rawTimestampUnix,
      rawSpeedMs,
      lat,
      lng,
      gpsUpdatedAt,
      gpsAgeSeconds,
      hasSpeed,
      speedKmh,
      rawBearing,
      tripId,
      rtRouteId,
      rtStartDate,
      rtStartTime,
      pings,
    } = cand;

    if (!tripId) noTripIdInVp++;
    if (tripId && !tripUpdates.has(tripId)) tripIdMissingInTu++;

    const clusterInfo = clusterMap.get(vehicleId) ?? {
      inStationaryCluster: false,
      nearbyStationaryCount: 0,
    };
    if (clusterInfo.inStationaryCluster) {
      inStationaryClusterCount++;
    }

    const staticTripEntry = tripId && gtfs ? gtfs.trips.get(tripId) : undefined;
    const staticTripWindow = tripId && gtfs ? gtfs.tripWindows.get(tripId) : undefined;
    const staticTripFreqs = tripId && gtfs ? gtfs.tripFrequencies.get(tripId) : undefined;

    const tripMatch = matchStaticTrip({
      rtTripId: tripId,
      rtRouteId,
      rtStartDate,
      rtStartTime,
      staticTrip: staticTripEntry
        ? {
            tripId: tripId!,
            routeId: staticTripEntry.routeId,
            firstSec: staticTripWindow ? staticTripWindow[0] : null,
            lastSec: staticTripWindow ? staticTripWindow[1] : null,
            frequencies: staticTripFreqs,
          }
        : null,
      nowUnix,
    });

    if (!tripMatch.matched) {
      noStaticTripMatch++;
    }

    const pingTimestampsSec = pings.map((p) => p.tsUnix);
    const busMedianSec = computeBusMedianPingIntervalSec(pingTimestampsSec);
    const strictMoving = evaluateStrictGpsOnlyMoving({
      gpsAgeSeconds,
      busMedianPingIntervalSec: busMedianSec,
      pings,
      speedKmh,
      inStationaryCluster: clusterInfo.inStationaryCluster,
      nearbyStationaryCount: clusterInfo.nearbyStationaryCount,
    });

    const routeId =
      rtRouteId || (tripMatch.matched && staticTripEntry ? staticTripEntry.routeId : null);
    const staticRoute = routeId && gtfs ? gtfs.routes.get(routeId) : undefined;
    const hasExactTripAndRouteMatch = Boolean(tripMatch.matched && staticRoute);

    // Strictly resolve authentic plate (license_plate -> label -> never hash/ID) & displayed name
    const identity = resolveVehicleIdentityAndPlate({
      vehicleId,
      rawLicensePlate,
      rawVehicleLabel,
      rtTripId: tripId,
      rtRouteId,
      staticRouteShortName: staticRoute?.shortName ?? null,
      tripMatched: hasExactTripAndRouteMatch,
    });

    const routeNumber = identity.displayedName;
    const origin = hasExactTripAndRouteMatch ? staticRoute?.origin || "" : "";
    const destination = hasExactTripAndRouteMatch ? staticRoute?.destination || "" : "";
    const routeName =
      hasExactTripAndRouteMatch && staticRoute?.longName
        ? staticRoute.longName
        : origin && destination
          ? `${origin} → ${destination}`
          : identity.plate
            ? `Vehicle ${identity.plate}`
            : `Vehicle ${identity.displayedName}`;
    const serviceType = classifyServiceType(routeNumber, routeName);

    const tripUpdate = tripId && tripMatch.matched ? tripUpdates.get(tripId) : undefined;
    const effectiveInterval =
      busMedianSec !== null && busMedianSec > 0
        ? busMedianSec
        : fleetMedianPingIntervalSec;
    const scheduledMaxAgeSec = Math.max(
      ACTIVE_MIN_WINDOW_SEC,
      ACTIVE_INTERVAL_MULTIPLIER * effectiveInterval
    );

    const routeFirstTripStartSec =
      routeId && gtfs ? gtfs.routeFirstTripStartSec.get(routeId) ?? null : null;
    const routeLastTripEndSec =
      routeId && gtfs ? gtfs.routeLastTripEndSec.get(routeId) ?? null : null;

    // Pre-classify before touching lazy GTFS route-data shards so parked, stale,
    // out-of-service, and unverified vehicles don't pull all shards into memory at startup.
    const prelimParked = evaluateParkedState({ pings });
    const prelimDelaySecs = tripUpdate?.delaySeconds ?? null;
    const prelimDelayMins =
      prelimDelaySecs !== null ? Math.round(prelimDelaySecs / 60) : null;
    const prelimDecision = evaluateBusPlausibility({
      tripMatch,
      rawDelayMins: prelimDelayMins,
      routeFirstTripStartSec,
      routeLastTripEndSec,
      parked: prelimParked,
      gpsAgeSeconds,
      busPingTimestampsSec: pingTimestampsSec,
      fleetMedianPingIntervalSec,
      nowUnix,
    });
    const isStaleMatched =
      gpsAgeSeconds !== null && gpsAgeSeconds > scheduledMaxAgeSec;
    const shouldResolveRouteShape =
      hasExactTripAndRouteMatch &&
      !prelimDecision.isOutOfService &&
      !prelimDecision.isParked &&
      !clusterInfo.inStationaryCluster &&
      !isStaleMatched;

    let resolvedDirectionId: 0 | 1 | null = null;
    let resolvedShapeId: string | null = null;
    let resolvedShape: LatLng[] | null = null;
    let canonicalStops: CanonicalStopEntry[] = [];
    let directionStatus: BusDirectionStatus = "normal";
    let projectionSuppressed = false;

    if (shouldResolveRouteShape && tripId && gtfs) {
      const tripGeo = resolveTripShapeAndStops(gtfs, tripId);
      if (tripGeo) {
        resolvedDirectionId = tripGeo.directionId;
        resolvedShapeId = tripGeo.shapeId;
        resolvedShape = tripGeo.shape;
        canonicalStops = tripGeo.stops;

        // Direction sanity check on exact-matched trips: if last 3+ pings (3+ min)
        // move backwards > 150 m along trip shape, lazily test sibling shapes (within 50 m
        // & forward) or suppress projection completely.
        if (resolvedShape && resolvedShape.length >= 2) {
          const dirEval = evaluateMatchedTripDirection({
            pings,
            tripShape: resolvedShape,
            tripShapeId: resolvedShapeId,
            siblingCandidates: () =>
              routeId ? getDirectionCandidatesForRoute(gtfs, routeId, true) : [],
          });
          if (dirEval.status === "switched" && dirEval.switchedCandidate) {
            directionStatus = "switched";
            resolvedDirectionId = dirEval.switchedCandidate.directionId;
            resolvedShapeId = dirEval.switchedCandidate.shapeId;
            resolvedShape = dirEval.switchedCandidate.shape;
            canonicalStops = dirEval.switchedCandidate.stops;
            directionSwitchedCount++;
          } else if (dirEval.status === "suppressed") {
            directionStatus = "suppressed";
            projectionSuppressed = true;
            resolvedDirectionId = null;
            resolvedShapeId = null;
            resolvedShape = null;
            canonicalStops = [];
            directionSuppressedCount++;
          }
        }
      }
    }

    // Never connect stops with straight lines when no valid GTFS shape exists
    const routePath: LatLng[] =
      resolvedShape && resolvedShape.length >= 2 ? resolvedShape : [];

    const hasValidShape = routePath.length >= 2;
    const shapeProjection =
      hasValidShape && canonicalStops.length > 0 && gtfs
        ? findNextStopIndexOnShape({
            busPos: { lat, lng },
            stops: canonicalStops
              .map((c) => gtfs.stops.get(c.stopId))
              .filter((x): x is NonNullable<typeof x> => Boolean(x)),
            shape: routePath,
          })
        : { currentStopIndex: 0, busAlongMeters: null, stopAlongMeters: [] };

    const busStops: BusStop[] = [];
    if (gtfs && canonicalStops.length > 0) {
      for (const entry of canonicalStops) {
        const st = gtfs.stops.get(entry.stopId);
        if (!st) continue;
        busStops.push({
          id: st.id,
          name: st.name,
          lat: st.lat,
          lng: st.lng,
        });
      }
    }
    const currentStopIdx = shapeProjection.currentStopIndex;

    let bearing =
      rawBearing !== null ? Math.round(((rawBearing % 360) + 360) % 360) : 0;
    if (
      rawBearing === null &&
      shapeProjection.busAlongMeters !== null &&
      busStops.length > currentStopIdx + 1
    ) {
      const ahead = busStops[currentStopIdx + 1];
      bearing = calculateBearing(lat, lng, ahead.lat, ahead.lng);
    }

    const nextStopObj =
      shapeProjection.busAlongMeters !== null
        ? (busStops[currentStopIdx] ?? null)
        : null;
    const alongDeltaMeters =
      shapeProjection.busAlongMeters !== null &&
      typeof shapeProjection.stopAlongMeters[currentStopIdx] === "number"
        ? Math.max(0, shapeProjection.stopAlongMeters[currentStopIdx] - shapeProjection.busAlongMeters)
        : null;
    const distToNextStopKm = nextStopObj
      ? Number(
          (alongDeltaMeters !== null
            ? alongDeltaMeters / 1000
            : haversineKm(lat, lng, nextStopObj.lat, nextStopObj.lng)
          ).toFixed(2)
        )
      : 0;

    const nextStopTu = nextStopObj
      ? tripUpdate?.stopUpdatesByStopId.get(nextStopObj.id)
      : undefined;
    const rawDelaySeconds =
      nextStopTu?.delaySeconds ?? tripUpdate?.delaySeconds ?? null;
    const rawDelayMins =
      rawDelaySeconds !== null ? Math.round(rawDelaySeconds / 60) : null;

    const parked =
      routePath.length >= 2
        ? evaluateParkedState({
            pings,
            shape: routePath,
          })
        : prelimParked;

    const decision =
      routePath.length >= 2 || rawDelayMins !== prelimDelayMins
        ? evaluateBusPlausibility({
            tripMatch,
            rawDelayMins,
            routeFirstTripStartSec,
            routeLastTripEndSec,
            parked,
            gpsAgeSeconds,
            busPingTimestampsSec: pingTimestampsSec,
            fleetMedianPingIntervalSec,
            nowUnix,
          })
        : prelimDecision;

    // Determine the single canonical verificationCategory for this Hyderabad vehicle
    let verificationCategory: BusVerificationCategory;
    let activeReason: string;

    if (hasExactTripAndRouteMatch) {
      if (decision.isOutOfService) {
        verificationCategory = "out_of_service";
        outOfServiceEnded++;
        activeReason =
          decision.plausibilityReason === "scheduled_end_passed_20m"
            ? "Scheduled trip ended >20m ago"
            : decision.plausibilityReason === "delay_exceeds_45m"
              ? "Implausible delay (>45m)"
              : "Past route last trip end (+30m)";
        if (failedSamplesEnded.length < 2) {
          failedSamplesEnded.push({
            vehicleId,
            lastPingAgeSec: gpsAgeSeconds,
            speedKmh,
            tripId,
            failingReason: activeReason,
          });
        }
      } else if (decision.isParked || clusterInfo.inStationaryCluster) {
        verificationCategory = "parked";
        neverMovedOrDepot++;
        activeReason = clusterInfo.inStationaryCluster
          ? `Parked in depot cluster (${clusterInfo.nearbyStationaryCount} stationary within 150m)`
          : "Parked / stationary >=10m";
      } else if (gpsAgeSeconds !== null && gpsAgeSeconds > scheduledMaxAgeSec) {
        verificationCategory = "unverified";
        pingOlderThanThreshold++;
        activeReason = `Ping ${Math.round(gpsAgeSeconds / 60)}m old (> ${Math.round(scheduledMaxAgeSec / 60)}m threshold)`;
      } else {
        verificationCategory = "scheduled_in_service";
        activeReason = `Matched static trip ${tripId} (${tripMatch.matchMethod})`;
      }
    } else {
      // Unmatched vehicle (no exact static trip + route match)
      recordBreakdownEntry(allGpsOnlyBreakdown, {
        gpsAgeSeconds,
        speedKmh,
        displacement10mMeters: strictMoving.displacement10mMeters,
        inStationaryCluster: clusterInfo.inStationaryCluster,
      });

      if (identity.isUnknownIdentity) {
        verificationCategory = "unknown_identity";
        activeReason = "Unknown identity (no trip, no route, no license_plate or label)";
        unknownIdentitySamplesPool.push({
          vehicleId: rawVehicleId,
          vehicleLabel: rawVehicleLabel,
          licensePlate: rawLicensePlate,
          tripId,
          routeId: rtRouteId,
          startTime: rtStartTime,
          startDate: rtStartDate,
          lat: Number(lat.toFixed(6)),
          lng: Number(lng.toFixed(6)),
          speedMps: rawSpeedMs !== null ? Number(rawSpeedMs.toFixed(2)) : null,
          speedKmh,
          timestampUnix: rawTimestampUnix,
          timestampIST: rawTimestampUnix ? formatNowIstTime(rawTimestampUnix * 1000) : null,
        });
      } else if (strictMoving.isStrictMoving) {
        verificationCategory = "moving_gps_only";
        activeReason = strictMoving.reason;
        recordBreakdownEntry(movingGpsOnlyBreakdown, {
          gpsAgeSeconds,
          speedKmh,
          displacement10mMeters: strictMoving.displacement10mMeters,
          inStationaryCluster: false,
        });
        strictMovingSamplesPool.push({
          vehicleId,
          pingAgeSec: gpsAgeSeconds,
          speedKmh,
          displacement10mMeters: strictMoving.displacement10mMeters,
          span10mSec: strictMoving.span10mSec,
          inStationaryCluster: false,
          nearbyStationaryCount: clusterInfo.nearbyStationaryCount,
          category: "moving_gps_only",
          reason: activeReason,
        });
      } else if (
        clusterInfo.inStationaryCluster ||
        parked.isParked ||
        strictMoving.isDepotStationary30m
      ) {
        verificationCategory = "parked";
        neverMovedOrDepot++;
        activeReason = clusterInfo.inStationaryCluster
          ? `Parked in stationary cluster (${clusterInfo.nearbyStationaryCount} within 150m)`
          : strictMoving.isDepotStationary30m
            ? "Depot stationary (30+ min, no trip)"
            : "Parked / stationary >=10m";
        if (failedSamplesStationary.length < 3) {
          failedSamplesStationary.push({
            vehicleId,
            lastPingAgeSec: gpsAgeSeconds,
            speedKmh,
            tripId,
            failingReason: activeReason,
          });
        }
        otherGpsOnlySamplesPool.push({
          vehicleId,
          pingAgeSec: gpsAgeSeconds,
          speedKmh,
          displacement10mMeters: strictMoving.displacement10mMeters,
          span10mSec: strictMoving.span10mSec,
          inStationaryCluster: clusterInfo.inStationaryCluster,
          nearbyStationaryCount: clusterInfo.nearbyStationaryCount,
          category: "parked",
          reason: activeReason,
        });
      } else {
        verificationCategory = "unverified";
        activeReason = strictMoving.reason;
        if (gpsAgeSeconds !== null && gpsAgeSeconds > scheduledMaxAgeSec) {
          pingOlderThanThreshold++;
          if (failedSamplesAge.length < 3) {
            failedSamplesAge.push({
              vehicleId,
              lastPingAgeSec: gpsAgeSeconds,
              speedKmh,
              tripId,
              failingReason: `Ping ${Math.round(gpsAgeSeconds / 60)}m old (> ${Math.round(scheduledMaxAgeSec / 60)}m threshold)`,
            });
          }
        } else if (failedSamplesStationary.length < 3) {
          failedSamplesStationary.push({
            vehicleId,
            lastPingAgeSec: gpsAgeSeconds,
            speedKmh,
            tripId,
            failingReason: activeReason,
          });
        }
        otherGpsOnlySamplesPool.push({
          vehicleId,
          pingAgeSec: gpsAgeSeconds,
          speedKmh,
          displacement10mMeters: strictMoving.displacement10mMeters,
          span10mSec: strictMoving.span10mSec,
          inStationaryCluster: clusterInfo.inStationaryCluster,
          nearbyStationaryCount: clusterInfo.nearbyStationaryCount,
          category: "unverified",
          reason: activeReason,
        });
      }
    }

    switch (verificationCategory) {
      case "scheduled_in_service":
        categoryCounts.scheduledInService++;
        break;
      case "moving_gps_only":
        categoryCounts.movingGpsOnly++;
        break;
      case "parked":
        categoryCounts.parked++;
        break;
      case "unknown_identity":
        categoryCounts.unknownIdentity++;
        break;
      case "unverified":
        categoryCounts.unverified++;
        break;
      case "out_of_service":
        categoryCounts.outOfService++;
        break;
    }

    // Verified bucket: ONLY exact trip+route matched Scheduled vehicles (plus matched out_of_service/parked).
    // Unknown identity AND all GPS-only vehicles (moving_gps_only, unverified, unmatched parked)
    // go into unverifiedPool so they stay hidden by default until "Show unverified vehicles" is enabled.
    const isVerifiedBucket =
      verificationCategory === "scheduled_in_service" ||
      verificationCategory === "out_of_service" ||
      (verificationCategory === "parked" && hasExactTripAndRouteMatch);

    const isUnverifiedCandidate =
      verificationCategory === "moving_gps_only" ||
      verificationCategory === "unknown_identity" ||
      verificationCategory === "unverified" ||
      (verificationCategory === "parked" && !hasExactTripAndRouteMatch);

    const scheduleUnavailable =
      verificationCategory === "moving_gps_only" ||
      verificationCategory === "unknown_identity" ||
      verificationCategory === "unverified" ||
      (!hasExactTripAndRouteMatch && verificationCategory !== "out_of_service");

    const resolvedStatusNote =
      verificationCategory === "unknown_identity"
        ? `${UNVERIFIED_NOTE} (${activeReason})`
        : verificationCategory === "unverified"
          ? `${UNVERIFIED_NOTE} (${activeReason})`
          : verificationCategory === "moving_gps_only"
            ? `${UNVERIFIED_NOTE} (${SCHEDULE_UNAVAILABLE_NOTE})`
            : decision.statusNote;

    const isActuallyMoving =
      verificationCategory === "moving_gps_only" ||
      (verificationCategory === "scheduled_in_service" &&
        hasSpeed &&
        speedKmh >= MOVING_MIN_SPEED_KMH);

    const tripUpdateArrivalUnix =
      !projectionSuppressed &&
      verificationCategory === "scheduled_in_service" &&
      decision.allowEtas &&
      isActuallyMoving
        ? nextStopTu?.arrivalUnix ?? nextStopTu?.departureUnix ?? null
        : null;

    const etaMinutes =
      !projectionSuppressed &&
      verificationCategory === "scheduled_in_service" &&
      decision.allowEtas &&
      hasExactTripAndRouteMatch &&
      isActuallyMoving &&
      (nextStopObj !== null || tripUpdateArrivalUnix !== null)
        ? computeEtaMinutes({
            distanceKm: distToNextStopKm,
            speedKmh,
            tripUpdateArrivalUnix,
            nowUnix,
          })
        : null;

    const actualDelayMins =
      verificationCategory === "scheduled_in_service" && decision.allowDelay
        ? decision.sanitizedDelayMins
        : null;
    const delayMinutes = actualDelayMins ?? 0;

    const { severity, statusLabel } =
      verificationCategory === "out_of_service"
        ? { severity: "on_time" as const, statusLabel: "Out of service" }
        : verificationCategory === "parked"
          ? { severity: "on_time" as const, statusLabel: "Parked" }
          : verificationCategory === "unknown_identity" ||
              verificationCategory === "unverified" ||
              verificationCategory === "moving_gps_only"
            ? { severity: "on_time" as const, statusLabel: "Unverified" }
            : actualDelayMins !== null
              ? classifyDelay(actualDelayMins)
              : { severity: "on_time" as const, statusLabel: "Scheduled in service" };

    const scheduledStartIST =
      verificationCategory === "scheduled_in_service" && decision.allowScheduledTimes
        ? tripMatch.matchedTripFirstStopIST
        : null;
    const scheduledEndIST =
      verificationCategory === "scheduled_in_service" && decision.allowScheduledTimes
        ? tripMatch.matchedTripLastStopIST
        : null;

    const nextStopName =
      !projectionSuppressed &&
      verificationCategory === "scheduled_in_service" &&
      decision.allowNextStop &&
      nextStopObj?.name
        ? nextStopObj.name
        : "";

    const lastStopObj = busStops.length > 0 ? busStops[busStops.length - 1] : null;
    const distToFinalKm = lastStopObj
      ? haversineKm(lat, lng, lastStopObj.lat, lastStopObj.lng)
      : undefined;
    const motionState =
      verificationCategory === "parked" || decision.isParked
        ? "stopped"
        : classifyMotionState(speedKmh, distToFinalKm);

    const pathProgress =
      busStops.length > 1
        ? Number((currentStopIdx / (busStops.length - 1)).toFixed(3))
        : 0;

    const vehiclePlate = identity.plate;

    const resolvedServiceStatus =
      verificationCategory === "out_of_service"
        ? ("not_in_service" as const)
        : verificationCategory === "parked"
          ? ("parked" as const)
          : decision.serviceStatus === "signal_lost"
            ? ("signal_lost" as const)
            : ("live" as const);

    const lifecycleState =
      resolvedServiceStatus === "not_in_service"
        ? ("trip_ended" as const)
        : resolvedServiceStatus === "signal_lost"
          ? ("signal_lost" as const)
          : ("live" as const);

    const rawFeedEntity: RawFeedEntitySnapshot = {
      vehicleId: rawVehicleId,
      vehicleLabel: rawVehicleLabel,
      licensePlate: rawLicensePlate,
      tripId,
      routeId: rtRouteId,
      startTime: rtStartTime,
      startDate: rtStartDate,
      latitude: Number(lat.toFixed(6)),
      longitude: Number(lng.toFixed(6)),
      bearing: rawBearing !== null ? Number(rawBearing.toFixed(1)) : null,
      speedMps: rawSpeedMs !== null ? Number(rawSpeedMs.toFixed(2)) : null,
      speedKmh,
      timestampUnix: rawTimestampUnix,
      timestampIST: rawTimestampUnix ? formatNowIstTime(rawTimestampUnix * 1000) : null,
      displayedName: identity.displayedName,
      displayedNameSource: identity.displayedNameSource,
      plateDisplay: identity.plateDisplay,
      plateSource: identity.plateSource,
    };

    const diagnostics: BusDiagnostics = {
      vehicleId,
      tripId,
      routeId,
      startDate: rtStartDate,
      startTime: rtStartTime,
      tripMatchMethod: tripMatch.matchMethod,
      matchedTripFirstStopTime: tripMatch.matchedTripFirstStopTime,
      matchedTripLastStopTime: tripMatch.matchedTripLastStopTime,
      matchedTripFirstStopIST: tripMatch.matchedTripFirstStopIST,
      matchedTripLastStopIST: tripMatch.matchedTripLastStopIST,
      scheduledEndUnix: tripMatch.scheduledEndUnix,
      routeLastTripEndUnix: decision.routeLastTripEndUnix,
      rawDelayMins,
      plausibilityReason: decision.plausibilityReason,
      lastPings: pings,
      displacementMeters10m: strictMoving.displacement10mMeters,
      routeProgressMeters10m: parked.routeProgressMeters10m,
      zeroSpeedStreak: parked.zeroSpeedStreak,
      busMedianPingIntervalSec: decision.busMedianPingIntervalSec,
      fleetMedianPingIntervalSec: decision.fleetMedianPingIntervalSec,
      liveThresholdSec: decision.liveThresholdSec,
      rawFeedEntity,
    };

    const nearestStaticStop = findNearestStaticStopWithinMeters(
      gtfs,
      lat,
      lng,
      300
    );

    const bus: BusTelemetry = {
      id: vehicleId,
      routeNumber,
      routeName,
      origin: origin || (hasExactTripAndRouteMatch ? busStops[0]?.name ?? "" : ""),
      destination:
        destination || (hasExactTripAndRouteMatch ? lastStopObj?.name ?? "" : ""),
      corridor:
        serviceType === "pushpak"
          ? "Pushpak Airport"
          : origin && destination
            ? `${origin} – ${destination}`
            : verificationCategory === "unknown_identity"
              ? "Unknown identity"
              : verificationCategory === "moving_gps_only"
                ? "Moving (GPS only)"
                : verificationCategory === "unverified"
                  ? "Unverified GPS"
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
      statusLabel:
        verificationCategory === "unknown_identity" ||
        verificationCategory === "moving_gps_only" ||
        verificationCategory === "unverified"
          ? "Unverified"
          : statusLabel,
      severity,
      nextStop: nextStopName,
      nearestStopName: nearestStaticStop ? nearestStaticStop.name : null,
      nearestStopDistanceM: nearestStaticStop ? nearestStaticStop.distanceM : null,
      occupancy: mapOccupancyStatus(vp.occupancyStatus),
      vehiclePlate,
      displayedName: identity.displayedName,
      displayedNameSource: identity.displayedNameSource,
      plateDisplay: identity.plateDisplay,
      plateSource: identity.plateSource,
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
      hasTripUpdate: Boolean(
        !projectionSuppressed &&
          tripUpdate &&
          verificationCategory === "scheduled_in_service" &&
          decision.allowEtas
      ),
      tripId,
      routeId,
      directionId: resolvedDirectionId,
      shapeId: resolvedShapeId,
      hasShape: routePath.length >= 2 && resolvedShapeId !== null,
      directionStatus,
      projectionSuppressed,
      serverTimestampMs: fetchedAtMs,
      serverFirstSeenPingMs:
        pings.length > 0
          ? pings[pings.length - 1].serverSeenAtMs ?? fetchedAtMs
          : fetchedAtMs,
      lifecycleState,
      serviceStatus: resolvedServiceStatus,
      statusNote: resolvedStatusNote,
      tripMatchMethod: tripMatch.matchMethod,
      isOutOfService: verificationCategory === "out_of_service",
      isParked: verificationCategory === "parked",
      pingTimestampsSec,
      fleetMedianPingIntervalSec: decision.fleetMedianPingIntervalSec,
      busMedianPingIntervalSec: decision.busMedianPingIntervalSec,
      liveThresholdSec: decision.liveThresholdSec,
      missedPollCount: 0,
      scheduleUnavailable,
      verificationCategory,
      inStationaryCluster: clusterInfo.inStationaryCluster,
      nearbyStationaryCount: clusterInfo.nearbyStationaryCount,
      displacement10mMeters: strictMoving.displacement10mMeters,
      pingSpan10mSec: strictMoving.span10mSec,
      activeReason,
      diagnostics,
      tripCompleted: verificationCategory === "out_of_service",
      actualDelayMins,
    };

    busesById.set(vehicleId, bus);
    if (isVerifiedBucket) {
      buses.push(bus);
    } else if (isUnverifiedCandidate) {
      unverifiedPool.push(bus);
    }
  }

  // Sort unverified pool: moving GPS-only first, then unknown identity, then unverified, then parked
  const unvPriority = (cat?: BusVerificationCategory): number => {
    if (cat === "moving_gps_only") return 0;
    if (cat === "unknown_identity") return 1;
    if (cat === "unverified") return 2;
    return 3;
  };
  unverifiedPool.sort((a, b) => {
    const pDiff = unvPriority(a.verificationCategory) - unvPriority(b.verificationCategory);
    if (pDiff !== 0) return pDiff;
    return (a.gpsAgeSeconds ?? 999999) - (b.gpsAgeSeconds ?? 999999);
  });
  const unverifiedBuses = unverifiedPool.slice(0, MAX_STORED_UNVERIFIED);

  const gpsOnlySamples: GpsOnlySampleBus[] =
    strictMovingSamplesPool.length >= 10
      ? pickRandomSamples(strictMovingSamplesPool, 10)
      : [
          ...pickRandomSamples(strictMovingSamplesPool, strictMovingSamplesPool.length),
          ...pickRandomSamples(
            otherGpsOnlySamplesPool,
            10 - strictMovingSamplesPool.length
          ),
        ];

  const unknownIdentitySamples: UnknownIdentitySample[] = pickRandomSamples(
    unknownIdentitySamplesPool,
    10
  );

  const failedSamples: FailedBusSample[] = [
    ...failedSamplesStationary.slice(0, 2),
    ...failedSamplesAge.slice(0, 2),
    ...failedSamplesEnded.slice(0, 2),
    ...failedSamplesStationary.slice(2),
    ...failedSamplesAge.slice(2),
  ].slice(0, 5);

  const gpsOnlyBreakdown: GpsOnlyBreakdownReport = {
    movingOnly: movingGpsOnlyBreakdown,
    allGpsOnly: allGpsOnlyBreakdown,
  };

  const funnel: ActiveFilterFunnel = {
    rawFeed: rawVehicleCount,
    afterHyderabad: hyderabadVehicleCount,
    afterActive: categoryCounts.scheduledInService,
    hysteresisRetained: 0,
    directionSwitchedCount,
    directionSuppressedCount,
    categoryCounts,
    noTripIdInVp,
    tripIdMissingInTu,
    noStaticTripMatch,
    pingOlderThanThreshold,
    neverMovedOrDepot,
    inStationaryClusterCount,
    outOfServiceEnded,
    gpsOnlyBreakdown,
    gpsOnlySamples,
    unknownIdentitySamples,
    failedSamples,
  };

  return {
    buses,
    unverifiedBuses,
    busesById,
    feedHeaderTimestampSec,
    rawVehicleCount,
    hyderabadVehicleCount,
    categoryCounts,
    fleetMedianPingIntervalSec,
    funnel,
  };
}

function appendPollLog(store: LiveRealtimeGlobalStore, entry: PollLogEntry): void {
  store.pollLogs.unshift(entry);
  if (store.pollLogs.length > MAX_POLL_LOGS) {
    store.pollLogs = store.pollLogs.slice(0, MAX_POLL_LOGS);
  }
  console.info("[SmartBus Poll]", {
    pollSeq: entry.pollSeq,
    tsIST: entry.timestampIST,
    instanceId: entry.instanceId,
    pingHistorySize: entry.pingHistorySize,
    accepted: entry.accepted,
    rejectionReason: entry.rejectionReason,
    staleServed: entry.staleServed,
    vp: entry.vehiclePositions,
    tu: entry.tripUpdates,
    funnel: entry.funnel,
  });
}

async function performUpstreamRefresh(store: LiveRealtimeGlobalStore): Promise<LiveFeedResult> {
  store.lastAttemptAtMs = Date.now();
  const { vehiclePositionsUrl, tripUpdatesUrl } = getRealtimeFeedUrls();

  // Seed shared ping history on first cold start if KV/Redis is configured
  if (!store.sharedHistoryLoaded) {
    store.sharedHistoryLoaded = true;
    const remoteHistory = await loadSharedPingHistory();
    if (remoteHistory && remoteHistory.size > 0) {
      for (const [vid, entry] of remoteHistory.entries()) {
        if (!store.vehicleHistory.has(vid)) {
          store.vehicleHistory.set(vid, entry);
        }
      }
    }
  }

  let vpStart = Date.now();
  let tuStart = Date.now();

  try {
    vpStart = Date.now();
    tuStart = Date.now();
    const [vpRes, tuRes] = await Promise.all([
      fetchProtobufFeed(vehiclePositionsUrl, UPSTREAM_TIMEOUT_MS).then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason) => ({ status: "rejected" as const, reason })
      ),
      fetchProtobufFeed(tripUpdatesUrl, UPSTREAM_TIMEOUT_MS).then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason) => ({ status: "rejected" as const, reason })
      ),
    ]);

    const tuDurationFallback = Date.now() - tuStart;
    let freshTripUpdates: Map<string, ParsedTripUpdate> | null = null;
    let tuMeta: LiveRealtimeGlobalStore["lastTripUpdatesMeta"];

    if (tuRes.status === "fulfilled") {
      freshTripUpdates = parseTripUpdatesFeed(tuRes.value.feed);
      store.tripUpdatesHttpStatus = tuRes.value.httpStatus;
      store.lastGoodTripUpdates = freshTripUpdates;
      store.lastGoodTripUpdatesAtMs = Date.now();
      tuMeta = {
        httpStatus: tuRes.value.httpStatus,
        bytes: tuRes.value.bytes,
        entityCount: tuRes.value.feed.entity?.length ?? 0,
        durationMs: tuRes.value.durationMs,
        error: null,
      };
    } else {
      const fErr = tuRes.reason instanceof FeedFetchError ? tuRes.reason : null;
      const errMsg = tuRes.reason instanceof Error ? tuRes.reason.message : String(tuRes.reason);
      store.tripUpdatesHttpStatus = fErr?.httpStatus ?? null;
      tuMeta = {
        httpStatus: fErr?.httpStatus ?? null,
        bytes: fErr?.responseBytes ?? null,
        entityCount: 0,
        durationMs: fErr?.durationMs ?? tuDurationFallback,
        error: errMsg,
      };
    }
    store.lastTripUpdatesMeta = tuMeta;

    if (vpRes.status === "rejected") {
      throw vpRes.reason;
    }

    const vpValue = vpRes.value;
    store.lastVehiclePositionsMeta = {
      httpStatus: vpValue.httpStatus,
      bytes: vpValue.bytes,
      entityCount: vpValue.feed.entity?.length ?? 0,
      durationMs: vpValue.durationMs,
      error: null,
    };
    store.feedFetchStatus = "ok";
    store.httpStatus = vpValue.httpStatus;
    store.responseBytes = vpValue.bytes;
    store.egressBlocked = false;

    const nowMs = Date.now();
    const tuSelection = selectTripUpdatesWithFallback({
      freshTripUpdates,
      lastGoodTripUpdates: store.lastGoodTripUpdates,
      lastGoodFetchedAtMs: store.lastGoodTripUpdatesAtMs,
      nowMs,
      maxStaleMs: TRIP_UPDATES_MAX_STALE_MS,
    });

    const tuErrorNote =
      tuRes.status === "rejected"
        ? `trip_updates ${tuSelection.usedFallback ? "(using cached <5m)" : "(unavailable)"}: ${
            tuMeta.error ?? "failed"
          }`
        : null;

    const gtfs = getGtfsStaticIfReady();
    const fetchedAtMs = Date.now();
    const built = buildBusTelemetryFromFeed(
      vpValue.feed,
      tuSelection.tripUpdates,
      gtfs,
      fetchedAtMs,
      store
    );

    // Snapshot validation (HTTP 200, non-decreasing header timestamp, >= 50% completeness)
    const validation = validateIncomingSnapshot({
      httpStatus: vpValue.httpStatus,
      rawVehicleCount: built.rawVehicleCount,
      hyderabadVehicleCount: built.hyderabadVehicleCount,
      feedHeaderTimestampSec: built.feedHeaderTimestampSec,
      prevRawVehicleCount: store.lastGood?.rawVehicleCount ?? null,
      prevHyderabadVehicleCount: store.lastGood?.hyderabadVehicleCount ?? null,
      prevFeedHeaderTimestampSec: store.lastGood?.feedHeaderTimestampSec ?? null,
    });

    if (!validation.valid && store.lastGood) {
      const rejectMsg = `Snapshot rejected (${validation.reason}); serving last good snapshot`;
      store.lastError = rejectMsg;
      const staleSnapshot: LiveFeedSnapshot = {
        ...store.lastGood,
        stale: true,
        lastError: rejectMsg,
      };
      const seq = ++store.pollSeq;
      appendPollLog(store, {
        pollSeq: seq,
        timestampIso: new Date(fetchedAtMs).toISOString(),
        timestampIST: formatNowIstTime(fetchedAtMs),
        instanceId: store.instanceId,
        pingHistorySize: store.vehicleHistory.size,
        accepted: false,
        rejectionReason: validation.reason,
        staleServed: true,
        vehiclePositions: {
          httpStatus: vpValue.httpStatus,
          bytes: vpValue.bytes,
          entityCount: built.rawVehicleCount,
          durationMs: vpValue.durationMs,
          fromCache: false,
        },
        tripUpdates: {
          httpStatus: tuMeta.httpStatus,
          bytes: tuMeta.bytes,
          entityCount: tuMeta.entityCount,
          durationMs: tuMeta.durationMs,
          fromCache: tuSelection.usedFallback,
          error: tuMeta.error,
        },
        funnel: {
          rawFeed: built.rawVehicleCount,
          afterHyderabad: built.hyderabadVehicleCount,
          scheduledInService: built.categoryCounts.scheduledInService,
          movingGpsOnly: built.categoryCounts.movingGpsOnly,
          parked: built.categoryCounts.parked,
          unknownIdentity: built.categoryCounts.unknownIdentity,
          unverified: built.categoryCounts.unverified,
          outOfService: built.categoryCounts.outOfService,
          hysteresisRetained: store.lastGood.hysteresisRetainedCount,
          finalAfterHysteresis: store.lastGood.buses.filter(
            (b) => b.verificationCategory === "scheduled_in_service"
          ).length,
        },
      });
      return { ok: true, snapshot: staleSnapshot };
    }

    // Apply 3-missed-poll hysteresis so verified Scheduled buses never vanish on a single missed poll
    const hyst = applyBusHysteresis({
      previous: store.activeRegistry,
      incoming: built.buses,
      nowUnix: Math.floor(fetchedAtMs / 1000),
    });
    store.activeRegistry = hyst.nextMap;

    const finalBuses = hyst.buses;
    const finalById = new Map<string, BusTelemetry>(built.busesById);
    let scheduledAfterHyst = 0;
    let hysteresisRetainedCount = 0;

    for (const b of finalBuses) {
      finalById.set(b.id, b);
      if (b.verificationCategory === "scheduled_in_service") scheduledAfterHyst++;
      if ((b.missedPollCount ?? 0) > 0) hysteresisRetainedCount++;
    }

    // Keep categoryCounts strictly from the SAME poll so:
    // sum(categoryCounts) === built.hyderabadVehicleCount ALWAYS holds.
    // Hysteresis-retained buses are reported separately in hysteresisRetained / hysteresisRetainedCount.
    const samePollCategoryCounts: BusCategoryCounts = {
      ...built.categoryCounts,
    };

    const snapshot: LiveFeedSnapshot = {
      buses: finalBuses,
      unverifiedBuses: built.unverifiedBuses,
      busesById: finalById,
      tripUpdates: tuSelection.tripUpdates,
      fetchedAtMs,
      feedHeaderTimestampSec: built.feedHeaderTimestampSec,
      rawVehicleCount: built.rawVehicleCount,
      hyderabadVehicleCount: built.hyderabadVehicleCount,
      categoryCounts: samePollCategoryCounts,
      hysteresisRetainedCount,
      fleetMedianPingIntervalSec: built.fleetMedianPingIntervalSec,
      funnel: {
        ...built.funnel,
        afterActive: samePollCategoryCounts.scheduledInService,
        hysteresisRetained: hysteresisRetainedCount,
        categoryCounts: samePollCategoryCounts,
      },
      enrichedWithGtfs: Boolean(gtfs),
      stale: false,
      lastError: tuErrorNote,
    };

    if (store.coldStartMs === null) {
      store.coldStartMs = Math.max(1, Date.now() - vpStart);
    }
    store.lastGood = snapshot;
    store.lastError = tuErrorNote;

    // Persist shared ping history asynchronously if Redis/KV is configured
    void saveSharedPingHistory(store.vehicleHistory);

    for (const bus of finalBuses) {
      store.recentlySeen.set(bus.id, { bus, seenAtMs: fetchedAtMs });
    }
    for (const [id, entry] of store.recentlySeen.entries()) {
      if (fetchedAtMs - entry.seenAtMs > RECENT_BUS_RETENTION_MS) {
        store.recentlySeen.delete(id);
      }
    }

    const seq = ++store.pollSeq;
    appendPollLog(store, {
      pollSeq: seq,
      timestampIso: new Date(fetchedAtMs).toISOString(),
      timestampIST: formatNowIstTime(fetchedAtMs),
      instanceId: store.instanceId,
      pingHistorySize: store.vehicleHistory.size,
      accepted: true,
      rejectionReason: null,
      staleServed: false,
      vehiclePositions: {
        httpStatus: vpValue.httpStatus,
        bytes: vpValue.bytes,
        entityCount: built.rawVehicleCount,
        durationMs: vpValue.durationMs,
        fromCache: false,
      },
      tripUpdates: {
        httpStatus: tuMeta.httpStatus,
        bytes: tuMeta.bytes,
        entityCount: tuMeta.entityCount,
        durationMs: tuMeta.durationMs,
        fromCache: tuSelection.usedFallback,
        error: tuMeta.error,
      },
      funnel: {
        rawFeed: built.rawVehicleCount,
        afterHyderabad: built.hyderabadVehicleCount,
        scheduledInService: samePollCategoryCounts.scheduledInService,
        movingGpsOnly: samePollCategoryCounts.movingGpsOnly,
        parked: samePollCategoryCounts.parked,
        unknownIdentity: samePollCategoryCounts.unknownIdentity,
        unverified: samePollCategoryCounts.unverified,
        outOfService: samePollCategoryCounts.outOfService,
        hysteresisRetained: hysteresisRetainedCount,
        finalAfterHysteresis: scheduledAfterHyst,
      },
    });

    return { ok: true, snapshot };
  } catch (err: unknown) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    console.error("[GTFS-RT] Live feed poll error:", rawMessage);
    const vpDuration = Date.now() - vpStart;
    let safeMessage = "Live transit feed temporarily unavailable";
    if (err instanceof FeedFetchError) {
      store.feedFetchStatus = err.statusKind;
      store.httpStatus = err.httpStatus;
      store.responseBytes = err.responseBytes;
      store.egressBlocked = err.egressBlocked;
      if (err.statusKind === "timeout") {
        safeMessage = "Live transit feed timed out";
      } else if (err.egressBlocked) {
        safeMessage = "Live transit feed egress blocked";
      } else if (err.httpStatus) {
        safeMessage = `Live transit feed returned HTTP ${err.httpStatus}`;
      }
      store.lastVehiclePositionsMeta = {
        httpStatus: err.httpStatus,
        bytes: err.responseBytes,
        entityCount: 0,
        durationMs: err.durationMs || vpDuration,
        error: safeMessage,
      };
    } else {
      store.feedFetchStatus = "network_error";
      store.httpStatus = null;
      store.egressBlocked = false;
      store.lastVehiclePositionsMeta = {
        httpStatus: null,
        bytes: null,
        entityCount: 0,
        durationMs: vpDuration,
        error: safeMessage,
      };
    }
    store.lastError = safeMessage;

    const failNowMs = Date.now();
    const seq = ++store.pollSeq;
    appendPollLog(store, {
      pollSeq: seq,
      timestampIso: new Date(failNowMs).toISOString(),
      timestampIST: formatNowIstTime(failNowMs),
      instanceId: store.instanceId,
      pingHistorySize: store.vehicleHistory.size,
      accepted: false,
      rejectionReason: safeMessage,
      staleServed: Boolean(store.lastGood),
      vehiclePositions: {
        httpStatus: store.lastVehiclePositionsMeta.httpStatus,
        bytes: store.lastVehiclePositionsMeta.bytes,
        entityCount: 0,
        durationMs: store.lastVehiclePositionsMeta.durationMs,
        fromCache: false,
        error: safeMessage,
      },
      tripUpdates: {
        httpStatus: store.lastTripUpdatesMeta?.httpStatus ?? null,
        bytes: store.lastTripUpdatesMeta?.bytes ?? null,
        entityCount: store.lastTripUpdatesMeta?.entityCount ?? 0,
        durationMs: store.lastTripUpdatesMeta?.durationMs ?? 0,
        fromCache: false,
        error: store.lastTripUpdatesMeta?.error
          ? "Trip updates temporarily unavailable"
          : null,
      },
      funnel: {
        rawFeed: store.lastGood?.rawVehicleCount ?? 0,
        afterHyderabad: store.lastGood?.hyderabadVehicleCount ?? 0,
        scheduledInService: store.lastGood?.categoryCounts.scheduledInService ?? 0,
        movingGpsOnly: store.lastGood?.categoryCounts.movingGpsOnly ?? 0,
        parked: store.lastGood?.categoryCounts.parked ?? 0,
        unknownIdentity: store.lastGood?.categoryCounts.unknownIdentity ?? 0,
        unverified: store.lastGood?.categoryCounts.unverified ?? 0,
        outOfService: store.lastGood?.categoryCounts.outOfService ?? 0,
        hysteresisRetained: store.lastGood?.hysteresisRetainedCount ?? 0,
        finalAfterHysteresis:
          store.lastGood?.buses.filter(
            (b) => b.verificationCategory === "scheduled_in_service"
          ).length ?? 0,
      },
    });

    if (store.lastGood) {
      const staleSnapshot: LiveFeedSnapshot = {
        ...store.lastGood,
        stale: true,
        lastError: safeMessage,
      };
      return { ok: true, snapshot: staleSnapshot };
    }

    return {
      ok: false,
      error: safeMessage,
      egressBlocked: store.egressBlocked,
    };
  } finally {
    store.inFlight = null;
  }
}

/**
 * Fetches live GTFS-RT feeds with:
 * - 10s cache TTL + in-flight request deduplication
 * - Stale-While-Revalidate (returns lastGood immediately while refreshing in background)
 * - Snapshot completeness/timestamp validation & 3-poll hysteresis
 */
export async function getLiveTransitSnapshot(): Promise<LiveFeedResult> {
  const store = getStore();
  const nowMs = Date.now();

  void ensureGtfsStaticLoading();

  const staticNow = getGtfsStaticIfReady();
  const cacheAgeMs = store.lastGood ? nowMs - store.lastGood.fetchedAtMs : Infinity;
  const cacheStillValid =
    store.lastGood &&
    cacheAgeMs < CACHE_TTL_MS &&
    (store.lastGood.enrichedWithGtfs || !staticNow);

  if (cacheStillValid && store.lastGood) {
    return {
      ok: true,
      snapshot: { ...store.lastGood, stale: false },
    };
  }

  // Trigger single deduplicated upstream refresh if none is active
  if (!store.inFlight) {
    store.inFlight = performUpstreamRefresh(store);
  }

  // Fresh-first with fast SWR fallback: wait up to 2.5s for the in-flight refresh
  // (upstream usually finishes in 350-600ms) so callers get fresh pings immediately
  // instead of waiting an entire extra client poll cycle; fall back to lastGood if slow.
  if (store.lastGood) {
    const FAST_FRESH_WAIT_MS = 2_500;
    const raceResult = await Promise.race<LiveFeedResult | "timeout">([
      store.inFlight,
      new Promise<"timeout">((resolve) =>
        setTimeout(() => resolve("timeout"), FAST_FRESH_WAIT_MS)
      ),
    ]);

    if (raceResult !== "timeout") {
      return raceResult;
    }

    return {
      ok: true,
      snapshot: {
        ...store.lastGood,
        stale: cacheAgeMs > CACHE_TTL_MS * 2 || Boolean(store.lastError),
      },
    };
  }

  // Cold start (no snapshot yet): await the deduplicated upstream fetch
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

  const history = store.vehicleHistory.get(busId)?.pings ?? [];
  const sig = computeAdaptiveLiveThresholdSec({
    busPingTimestampsSec: history.map((p) => p.tsUnix),
    fleetMedianPingIntervalSec: store.fleetMedianPingIntervalSec,
  });

  if (entry.bus.isOutOfService || entry.bus.serviceStatus === "not_in_service") {
    return {
      ...entry.bus,
      gpsAgeSeconds: ageSec,
      lifecycleState: "trip_ended",
      serviceStatus: "not_in_service",
    };
  }

  const isLost = ageSec >= sig.liveThresholdSec;
  return {
    ...entry.bus,
    gpsAgeSeconds: ageSec,
    liveThresholdSec: sig.liveThresholdSec,
    fleetMedianPingIntervalSec: sig.fleetMedianSec,
    busMedianPingIntervalSec: sig.busMedianSec,
    lifecycleState: ageSec >= 600 ? "trip_ended" : isLost ? "signal_lost" : "live",
    serviceStatus: isLost
      ? "signal_lost"
      : entry.bus.isParked
        ? "parked"
        : "live",
  };
}

export function getLiveFeedHealthMeta(): {
  hasSnapshot: boolean;
  instanceId: string;
  persistenceMode: PersistenceMode;
  pingHistorySize: number;
  pollLogs: PollLogEntry[];
  funnel: ActiveFilterFunnel | null;
  feedFetchStatus: FeedFetchStatus;
  httpStatus: number | null;
  tripUpdatesHttpStatus: number | null;
  responseBytes: number | null;
  feedHeaderTimestamp: number | null;
  feedHeaderTimestampIso: string | null;
  vehicleCount: number;
  categoryCounts: BusCategoryCounts;
  hysteresisRetainedCount: number;
  rawVehicleCount: number;
  hyderabadVehicleCount: number;
  fleetMedianPingIntervalSec: number;
  feedAgeSeconds: number | null;
  coldStartMs: number | null;
  lastPollAt: string | null;
  lastError: string | null;
  stale: boolean;
  egressBlocked: boolean;
  vehiclePositionsUrl: string;
  tripUpdatesUrl: string;
} {
  const store = getStore();
  const snap = store.lastGood;
  const { vehiclePositionsUrl, tripUpdatesUrl } = getRealtimeFeedUrls();
  const persistenceMode = getPersistenceMode();

  const emptyCategoryCounts: BusCategoryCounts = {
    scheduledInService: 0,
    movingGpsOnly: 0,
    parked: 0,
    unknownIdentity: 0,
    unverified: 0,
    outOfService: 0,
  };

  if (!snap) {
    return {
      hasSnapshot: false,
      instanceId: store.instanceId,
      persistenceMode,
      pingHistorySize: store.vehicleHistory.size,
      pollLogs: store.pollLogs,
      funnel: null,
      feedFetchStatus: store.feedFetchStatus,
      httpStatus: store.httpStatus,
      tripUpdatesHttpStatus: store.tripUpdatesHttpStatus,
      responseBytes: store.responseBytes,
      feedHeaderTimestamp: null,
      feedHeaderTimestampIso: null,
      vehicleCount: 0,
      categoryCounts: emptyCategoryCounts,
      hysteresisRetainedCount: 0,
      rawVehicleCount: 0,
      hyderabadVehicleCount: 0,
      fleetMedianPingIntervalSec: store.fleetMedianPingIntervalSec,
      feedAgeSeconds: null,
      coldStartMs: store.coldStartMs,
      lastPollAt: store.lastAttemptAtMs
        ? new Date(store.lastAttemptAtMs).toISOString()
        : null,
      lastError: store.lastError,
      stale: false,
      egressBlocked: store.egressBlocked,
      vehiclePositionsUrl,
      tripUpdatesUrl,
    };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const feedAgeSeconds =
    snap.feedHeaderTimestampSec !== null
      ? Math.max(0, nowSec - snap.feedHeaderTimestampSec)
      : Math.max(0, Math.floor((Date.now() - snap.fetchedAtMs) / 1000));

  return {
    hasSnapshot: true,
    instanceId: store.instanceId,
    persistenceMode,
    pingHistorySize: store.vehicleHistory.size,
    pollLogs: store.pollLogs,
    funnel: snap.funnel,
    feedFetchStatus: store.feedFetchStatus,
    httpStatus: store.httpStatus,
    tripUpdatesHttpStatus: store.tripUpdatesHttpStatus,
    responseBytes: store.responseBytes,
    feedHeaderTimestamp: snap.feedHeaderTimestampSec,
    feedHeaderTimestampIso:
      snap.feedHeaderTimestampSec !== null
        ? new Date(snap.feedHeaderTimestampSec * 1000).toISOString()
        : null,
    vehicleCount: snap.categoryCounts.scheduledInService,
    categoryCounts: snap.categoryCounts,
    hysteresisRetainedCount: snap.hysteresisRetainedCount,
    rawVehicleCount: snap.rawVehicleCount,
    hyderabadVehicleCount: snap.hyderabadVehicleCount,
    fleetMedianPingIntervalSec: snap.fleetMedianPingIntervalSec,
    feedAgeSeconds,
    coldStartMs: store.coldStartMs,
    lastPollAt: new Date(snap.fetchedAtMs).toISOString(),
    lastError: store.lastError,
    stale:
      Date.now() - snap.fetchedAtMs > CACHE_TTL_MS * 2 &&
      Boolean(store.lastError),
    egressBlocked: store.egressBlocked,
    vehiclePositionsUrl,
    tripUpdatesUrl,
  };
}
