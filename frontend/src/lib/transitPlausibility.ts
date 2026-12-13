import type {
  BusServiceStatus,
  LatLng,
  TripMatchType,
  VehiclePingSample,
} from "@/types/transit";

// ============================================================================
// Centralized Transit Plausibility, Service-Day, Parked, and Signal Constants
// ============================================================================

export const IST_TIMEZONE = "Asia/Kolkata";
export const IST_OFFSET_SEC = 5 * 3600 + 30 * 60; // UTC+05:30

// STEP 3: Plausibility rules
export const STALE_TRIP_PAST_END_MINS = 20;
export const MAX_PLAUSIBLE_DELAY_MINS = 45;
export const ROUTE_SERVICE_END_GRACE_MINS = 30;
export const ROUTE_SERVICE_PRE_START_GRACE_MINS = 30;

// STEP 4: Parked vs Moving rules
export const PARKED_WINDOW_SEC = 10 * 60; // 10 minutes
export const PARKED_MIN_DISPLACEMENT_METERS = 100;
export const PARKED_ZERO_SPEED_PING_STREAK = 3;
export const MOVING_MIN_SPEED_KMH = 2;
export const SHAPE_STOP_PASS_TOLERANCE_METERS = 30;

// STEP 5: Signal state rules
export const DEFAULT_FLEET_MEDIAN_PING_SEC = 150;
export const MIN_LIVE_THRESHOLD_SEC = 300; // Never show Signal lost for < 5 minutes
export const SIGNAL_INTERVAL_MULTIPLIER = 2.5;
export const MIN_PINGS_FOR_BUS_MEDIAN = 3;
export const MAX_SERVER_PING_HISTORY = 10;
export const MAX_VALID_PING_GAP_SEC = 900; // Ignore gaps > 15 min in fleet cadence median
export const MIN_VALID_PING_GAP_SEC = 10; // Ignore duplicate/sub-10s bursts in fleet median

export const NOT_IN_SERVICE_NOTE = "Not in service · trip data not updated";
export const PARKED_NOTE = "Parked / not moving";

// ============================================================================
// GTFS Service-Day & Past-Midnight Time Helpers (Asia/Kolkata everywhere)
// ============================================================================

/**
 * Parses GTFS HH:MM:SS (supporting hours >= 24 such as "25:10:00") into seconds
 * since the start of the GTFS service day (00:00:00 IST).
 */
export function parseGtfsTimeSeconds(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const match = trimmed.match(/^(\d{1,3}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return null;
  const h = Number.parseInt(match[1], 10);
  const m = Number.parseInt(match[2], 10);
  const s = match[3] ? Number.parseInt(match[3], 10) : 0;
  if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s)) {
    return null;
  }
  if (h < 0 || h > 48 || m < 0 || m > 59 || s < 0 || s > 59) {
    return null;
  }
  return h * 3600 + m * 60 + s;
}

/**
 * Formats seconds since service-day midnight back to GTFS HH:MM:SS (e.g. 90600 -> "25:10:00").
 */
export function formatGtfsSecondsRaw(totalSec: number | null | undefined): string | null {
  if (typeof totalSec !== "number" || !Number.isFinite(totalSec) || totalSec < 0) {
    return null;
  }
  const rounded = Math.round(totalSec);
  const h = Math.floor(rounded / 3600);
  const m = Math.floor((rounded % 3600) / 60);
  const s = rounded % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * Formats GTFS service-day seconds (including >= 86400) as a 12-hour IST clock label.
 * Example: 90600 (25:10:00) -> "1:10 AM".
 */
export function formatIstSecondsTo12h(totalSec: number): string {
  const norm = ((Math.round(totalSec) % 86400) + 86400) % 86400;
  const hour24 = Math.floor(norm / 3600);
  const minute = Math.floor((norm % 3600) / 60);
  const meridiem = hour24 >= 12 ? "PM" : "AM";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${String(minute).padStart(2, "0")} ${meridiem}`;
}

/**
 * Converts a YYYYMMDD GTFS service date into Unix seconds at 00:00:00 Asia/Kolkata.
 */
export function istServiceDateToMidnightUnix(
  startDate: string | null | undefined
): number | null {
  if (!startDate) return null;
  const clean = startDate.trim().replace(/-/g, "");
  if (!/^\d{8}$/.test(clean)) return null;
  const year = Number.parseInt(clean.slice(0, 4), 10);
  const month = Number.parseInt(clean.slice(4, 6), 10);
  const day = Number.parseInt(clean.slice(6, 8), 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const utcMidnightMs = Date.UTC(year, month - 1, day, 0, 0, 0);
  // Validate date didn't roll over (e.g. Feb 30)
  const check = new Date(utcMidnightMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return Math.floor(utcMidnightMs / 1000) - IST_OFFSET_SEC;
}

/**
 * Returns YYYYMMDD for the Asia/Kolkata calendar day of a given Unix timestamp (seconds).
 */
export function getIstDateYmd(unixSec: number): string {
  const d = new Date((unixSec + IST_OFFSET_SEC) * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

/**
 * Returns Unix seconds for 00:00:00 IST of the calendar day containing `unixSec`.
 */
export function getIstTodayMidnightUnix(unixSec: number): number {
  const istShifted = unixSec + IST_OFFSET_SEC;
  const dayStartIst = istShifted - (((istShifted % 86400) + 86400) % 86400);
  return dayStartIst - IST_OFFSET_SEC;
}

/**
 * Resolves the Unix timestamp of service-day 00:00:00 IST for a trip.
 * - If GTFS-RT specifies `startDate` (YYYYMMDD), honors it strictly.
 * - Otherwise infers yesterday's service day if the trip spans past midnight (>= 24:00:00)
 *   and `nowUnix` falls in the early-morning window of that overnight trip.
 */
export function resolveServiceDayMidnightUnix(params: {
  startDate?: string | null;
  tripFirstSec?: number | null;
  tripLastSec?: number | null;
  nowUnix: number;
}): number {
  const explicit = istServiceDateToMidnightUnix(params.startDate);
  if (explicit !== null) {
    return explicit;
  }

  const todayMidnight = getIstTodayMidnightUnix(params.nowUnix);
  const yesterdayMidnight = todayMidnight - 86400;
  const { tripFirstSec, tripLastSec, nowUnix } = params;

  if (typeof tripLastSec === "number" && tripLastSec >= 86400) {
    const yStart = yesterdayMidnight + (tripFirstSec ?? 0);
    const yEnd = yesterdayMidnight + tripLastSec;
    if (
      nowUnix >= yStart - 15 * 60 &&
      nowUnix <= yEnd + (STALE_TRIP_PAST_END_MINS + 30) * 60
    ) {
      return yesterdayMidnight;
    }
  }

  return todayMidnight;
}

// ============================================================================
// STEP 2: Strict Trip Matching (trip_id + start_date [+ start_time if repeating])
// ============================================================================

export interface StaticTripLookupRecord {
  tripId: string;
  routeId: string;
  firstSec: number | null;
  lastSec: number | null;
  /** Optional frequency windows for repeating trips (frequencies.txt) */
  frequencies?: { startSec: number; endSec: number; headwaySec: number }[];
}

export interface TripMatchResult {
  matched: boolean;
  matchMethod: TripMatchType;
  serviceDayMidnightUnix: number | null;
  effectiveFirstSec: number | null;
  effectiveLastSec: number | null;
  scheduledStartUnix: number | null;
  scheduledEndUnix: number | null;
  matchedTripFirstStopTime: string | null;
  matchedTripLastStopTime: string | null;
  matchedTripFirstStopIST: string | null;
  matchedTripLastStopIST: string | null;
}

/**
 * Matches a GTFS-RT trip descriptor strictly against static GTFS by `trip_id`
 * plus `start_date` (and `start_time` when supplied / repeating).
 * Never falls back to route + nearest scheduled time.
 */
export function matchStaticTrip(params: {
  rtTripId: string | null | undefined;
  rtRouteId?: string | null | undefined;
  rtStartDate?: string | null | undefined;
  rtStartTime?: string | null | undefined;
  staticTrip: StaticTripLookupRecord | null | undefined;
  nowUnix: number;
}): TripMatchResult {
  const unmatched: TripMatchResult = {
    matched: false,
    matchMethod: "unmatched",
    serviceDayMidnightUnix: null,
    effectiveFirstSec: null,
    effectiveLastSec: null,
    scheduledStartUnix: null,
    scheduledEndUnix: null,
    matchedTripFirstStopTime: null,
    matchedTripLastStopTime: null,
    matchedTripFirstStopIST: null,
    matchedTripLastStopIST: null,
  };

  const tripId = params.rtTripId?.trim() || "";
  const staticTrip = params.staticTrip;
  if (!tripId || !staticTrip || staticTrip.tripId !== tripId) {
    return unmatched;
  }

  // If RT includes a routeId and it contradicts the static trip's routeId, do not force match
  const rtRouteId = params.rtRouteId?.trim() || "";
  if (rtRouteId && staticTrip.routeId && rtRouteId !== staticTrip.routeId) {
    return unmatched;
  }

  // Validate explicit startDate if supplied (must be valid YYYYMMDD)
  const rawStartDate = params.rtStartDate?.trim() || "";
  if (rawStartDate && istServiceDateToMidnightUnix(rawStartDate) === null) {
    return unmatched;
  }

  const rawStartTime = params.rtStartTime?.trim() || "";
  let matchMethod: TripMatchType = "exact_trip_id";
  let effectiveFirstSec = staticTrip.firstSec;
  let effectiveLastSec = staticTrip.lastSec;

  if (rawStartTime) {
    const rtStartSec = parseGtfsTimeSeconds(rawStartTime);
    if (rtStartSec === null) {
      return unmatched;
    }

    const durationSec =
      staticTrip.firstSec !== null && staticTrip.lastSec !== null
        ? Math.max(0, staticTrip.lastSec - staticTrip.firstSec)
        : null;

    if (staticTrip.frequencies && staticTrip.frequencies.length > 0) {
      const inFreqWindow = staticTrip.frequencies.some(
        (f) => rtStartSec >= f.startSec - 60 && rtStartSec <= f.endSec + 60
      );
      if (!inFreqWindow) {
        return unmatched;
      }
      effectiveFirstSec = rtStartSec;
      effectiveLastSec = durationSec !== null ? rtStartSec + durationSec : null;
      matchMethod = "exact_trip_id_start_time";
    } else if (staticTrip.firstSec !== null) {
      if (Math.abs(rtStartSec - staticTrip.firstSec) > 60) {
        // Explicit start_time contradicts static trip's scheduled departure -> unmatched
        return unmatched;
      }
      matchMethod = "exact_trip_id_start_time";
    } else {
      effectiveFirstSec = rtStartSec;
      matchMethod = "exact_trip_id_start_time";
    }
  } else if (staticTrip.frequencies && staticTrip.frequencies.length > 0) {
    // Repeating frequency trip without start_time cannot be uniquely matched
    return unmatched;
  }

  const serviceDayMidnightUnix = resolveServiceDayMidnightUnix({
    startDate: rawStartDate || null,
    tripFirstSec: effectiveFirstSec,
    tripLastSec: effectiveLastSec,
    nowUnix: params.nowUnix,
  });

  const scheduledStartUnix =
    effectiveFirstSec !== null ? serviceDayMidnightUnix + effectiveFirstSec : null;
  const scheduledEndUnix =
    effectiveLastSec !== null ? serviceDayMidnightUnix + effectiveLastSec : null;

  return {
    matched: true,
    matchMethod,
    serviceDayMidnightUnix,
    effectiveFirstSec,
    effectiveLastSec,
    scheduledStartUnix,
    scheduledEndUnix,
    matchedTripFirstStopTime: formatGtfsSecondsRaw(effectiveFirstSec),
    matchedTripLastStopTime: formatGtfsSecondsRaw(effectiveLastSec),
    matchedTripFirstStopIST:
      effectiveFirstSec !== null ? formatIstSecondsTo12h(effectiveFirstSec) : null,
    matchedTripLastStopIST:
      effectiveLastSec !== null ? formatIstSecondsTo12h(effectiveLastSec) : null,
  };
}

// ============================================================================
// STEP 4: Route Shape Projection & Parked vs Moving Detection
// ============================================================================

export function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const r = 6_371_000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

export interface PolylineProjection {
  alongMeters: number;
  crossTrackMeters: number;
  segmentIndex: number;
  totalLengthMeters: number;
}

/**
 * Projects a WGS84 point onto a polyline using local equirectangular tangent
 * coordinates (accurate to < 1m across Hyderabad's ~40 km span).
 */
export function projectPointOntoPolyline(
  point: LatLng,
  polyline: LatLng[]
): PolylineProjection | null {
  if (!polyline || polyline.length < 2) return null;

  const cosLat = Math.cos((point.lat * Math.PI) / 180);
  const metersPerDegLat = 111_320;
  const metersPerDegLng = 111_320 * cosLat;

  const px = point.lng * metersPerDegLng;
  const py = point.lat * metersPerDegLat;

  let cumulative = 0;
  let bestAlong = 0;
  let bestDistSq = Infinity;
  let bestSeg = 0;

  for (let i = 0; i < polyline.length - 1; i++) {
    const a = polyline[i];
    const b = polyline[i + 1];
    const ax = a.lng * metersPerDegLng;
    const ay = a.lat * metersPerDegLat;
    const bx = b.lng * metersPerDegLng;
    const by = b.lat * metersPerDegLat;

    const dx = bx - ax;
    const dy = by - ay;
    const segLenSq = dx * dx + dy * dy;
    const segLen = Math.sqrt(segLenSq);

    let t = 0;
    if (segLenSq > 1e-6) {
      t = ((px - ax) * dx + (py - ay) * dy) / segLenSq;
      t = Math.max(0, Math.min(1, t));
    }

    const projX = ax + t * dx;
    const projY = ay + t * dy;
    const distSq = (px - projX) ** 2 + (py - projY) ** 2;

    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestAlong = cumulative + t * segLen;
      bestSeg = i;
    }

    cumulative += segLen;
  }

  return {
    alongMeters: bestAlong,
    crossTrackMeters: Math.sqrt(bestDistSq),
    segmentIndex: bestSeg,
    totalLengthMeters: cumulative,
  };
}

/**
 * Determines the next stop index by projecting both the bus position and every stop
 * onto the bus's validated route shape. Never synthesizes straight lines between stops.
 */
export function findNextStopIndexOnShape(params: {
  busPos: LatLng;
  stops: { lat: number; lng: number }[];
  shape?: LatLng[];
}): { currentStopIndex: number; busAlongMeters: number | null; stopAlongMeters: number[] } {
  const { busPos, stops, shape } = params;
  if (stops.length === 0) {
    return { currentStopIndex: 0, busAlongMeters: null, stopAlongMeters: [] };
  }

  const polyline = shape && shape.length >= 2 ? shape : null;

  if (!polyline) {
    return { currentStopIndex: 0, busAlongMeters: null, stopAlongMeters: [] };
  }

  const busProj = projectPointOntoPolyline(busPos, polyline);
  if (!busProj) {
    return { currentStopIndex: 0, busAlongMeters: null, stopAlongMeters: [] };
  }

  // Enforce monotonically non-decreasing along-route stop positions to handle loops cleanly
  const stopAlongMeters: number[] = [];
  let prevAlong = 0;
  for (let i = 0; i < stops.length; i++) {
    const sp = projectPointOntoPolyline(stops[i], polyline);
    const along = sp ? Math.max(prevAlong, sp.alongMeters) : prevAlong;
    stopAlongMeters.push(along);
    prevAlong = along;
  }

  // Next stop is the first stop at or ahead of the bus (with 30m tolerance)
  let nextIdx = stops.length - 1;
  for (let i = 0; i < stopAlongMeters.length; i++) {
    if (stopAlongMeters[i] >= busProj.alongMeters - SHAPE_STOP_PASS_TOLERANCE_METERS) {
      nextIdx = i;
      break;
    }
  }

  return {
    currentStopIndex: nextIdx,
    busAlongMeters: busProj.alongMeters,
    stopAlongMeters,
  };
}

export interface ParkedEvaluation {
  isParked: boolean;
  reason: "parked_low_displacement" | "parked_zero_speed" | null;
  displacementMeters10m: number | null;
  routeProgressMeters10m: number | null;
  zeroSpeedStreak: number;
}

/**
 * Evaluates whether a vehicle is parked / not moving:
 * - Over the last 10 min of pings, if route-shape progress (or straight-line displacement)
 *   is under 100 m (across >= 2 distinct pings), OR
 * - Speed is 0 (< MOVING_MIN_SPEED_KMH) for 3+ consecutive recent pings.
 */
export function evaluateParkedState(params: {
  pings: VehiclePingSample[];
  shape?: LatLng[];
}): ParkedEvaluation {
  const { pings, shape } = params;
  if (pings.length === 0) {
    return {
      isParked: false,
      reason: null,
      displacementMeters10m: null,
      routeProgressMeters10m: null,
      zeroSpeedStreak: 0,
    };
  }

  // Count consecutive trailing pings with speed == 0 (< MOVING_MIN_SPEED_KMH)
  let zeroSpeedStreak = 0;
  for (let i = pings.length - 1; i >= 0; i--) {
    if (pings[i].speedKmh < MOVING_MIN_SPEED_KMH) {
      zeroSpeedStreak++;
    } else {
      break;
    }
  }

  const latest = pings[pings.length - 1];
  const windowStartTs = latest.tsUnix - PARKED_WINDOW_SEC;
  const windowPings = pings.filter((p) => p.tsUnix >= windowStartTs);

  let displacementMeters10m: number | null = null;
  let routeProgressMeters10m: number | null = null;

  if (windowPings.length >= 2) {
    const earliest = windowPings[0];
    displacementMeters10m = Number(
      haversineMeters(earliest.lat, earliest.lng, latest.lat, latest.lng).toFixed(1)
    );

    if (shape && shape.length >= 2) {
      const p0 = projectPointOntoPolyline(
        { lat: earliest.lat, lng: earliest.lng },
        shape
      );
      const p1 = projectPointOntoPolyline(
        { lat: latest.lat, lng: latest.lng },
        shape
      );
      if (p0 && p1) {
        routeProgressMeters10m = Number(
          Math.abs(p1.alongMeters - p0.alongMeters).toFixed(1)
        );
      }
    }
  }

  if (zeroSpeedStreak >= PARKED_ZERO_SPEED_PING_STREAK) {
    return {
      isParked: true,
      reason: "parked_zero_speed",
      displacementMeters10m,
      routeProgressMeters10m,
      zeroSpeedStreak,
    };
  }

  const effectiveProgress =
    routeProgressMeters10m !== null ? routeProgressMeters10m : displacementMeters10m;
  const spanSec =
    windowPings.length >= 2
      ? windowPings[windowPings.length - 1].tsUnix - windowPings[0].tsUnix
      : 0;

  if (
    effectiveProgress !== null &&
    spanSec >= 60 &&
    effectiveProgress < PARKED_MIN_DISPLACEMENT_METERS
  ) {
    return {
      isParked: true,
      reason: "parked_low_displacement",
      displacementMeters10m,
      routeProgressMeters10m,
      zeroSpeedStreak,
    };
  }

  return {
    isParked: false,
    reason: null,
    displacementMeters10m,
    routeProgressMeters10m,
    zeroSpeedStreak,
  };
}

// ============================================================================
// STEP 5: Fleet-Wide & Per-Bus Median Ping Interval + Signal Threshold
// ============================================================================

export function computeMedian(values: number[]): number | null {
  const valid = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const mid = Math.floor(valid.length / 2);
  if (valid.length % 2 === 1) return valid[mid];
  return (valid[mid - 1] + valid[mid]) / 2;
}

/**
 * Computes median interval in seconds across ascending Unix-second ping timestamps.
 * Returns null unless there are at least `MIN_PINGS_FOR_BUS_MEDIAN` (3) pings.
 */
export function computeBusMedianPingIntervalSec(
  pingTimestampsSec: number[]
): number | null {
  if (pingTimestampsSec.length < MIN_PINGS_FOR_BUS_MEDIAN) return null;
  const gaps: number[] = [];
  for (let i = 1; i < pingTimestampsSec.length; i++) {
    const dt = pingTimestampsSec[i] - pingTimestampsSec[i - 1];
    if (dt >= MIN_VALID_PING_GAP_SEC && dt <= MAX_VALID_PING_GAP_SEC) {
      gaps.push(dt);
    }
  }
  return computeMedian(gaps.slice(-5));
}

/**
 * Computes fleet-wide median ping interval across all tracked vehicles.
 * Falls back to `DEFAULT_FLEET_MEDIAN_PING_SEC` (150s) until >= 3 valid gaps exist.
 */
export function computeFleetMedianPingIntervalSec(
  allVehicleHistories: Iterable<VehiclePingSample[]>
): number {
  const gaps: number[] = [];
  for (const history of allVehicleHistories) {
    if (history.length < 2) continue;
    for (let i = 1; i < history.length; i++) {
      const dt = history[i].tsUnix - history[i - 1].tsUnix;
      if (dt >= MIN_VALID_PING_GAP_SEC && dt <= MAX_VALID_PING_GAP_SEC) {
        gaps.push(dt);
      }
    }
  }
  if (gaps.length < 3) {
    return DEFAULT_FLEET_MEDIAN_PING_SEC;
  }
  const median = computeMedian(gaps);
  if (median === null) return DEFAULT_FLEET_MEDIAN_PING_SEC;
  return Math.round(Math.max(30, Math.min(600, median)));
}

/**
 * Dynamic LIVE signal threshold:
 * LIVE if age < max(300s, 2.5 * effectiveMedianSec).
 * Uses the bus's own median when it has >= 3 pings; otherwise uses fleetMedianSec (default 150s).
 * Never returns under 300s (5 minutes).
 */
export function computeAdaptiveLiveThresholdSec(params: {
  busPingTimestampsSec: number[];
  fleetMedianPingIntervalSec?: number | null;
}): {
  busMedianSec: number | null;
  fleetMedianSec: number;
  liveThresholdSec: number;
} {
  const fleetMedianSec =
    typeof params.fleetMedianPingIntervalSec === "number" &&
    Number.isFinite(params.fleetMedianPingIntervalSec) &&
    params.fleetMedianPingIntervalSec > 0
      ? params.fleetMedianPingIntervalSec
      : DEFAULT_FLEET_MEDIAN_PING_SEC;

  const busMedianSec = computeBusMedianPingIntervalSec(params.busPingTimestampsSec);
  const effectiveMedian = busMedianSec !== null ? busMedianSec : fleetMedianSec;
  const liveThresholdSec = Math.max(
    MIN_LIVE_THRESHOLD_SEC,
    SIGNAL_INTERVAL_MULTIPLIER * effectiveMedian
  );

  return {
    busMedianSec,
    fleetMedianSec,
    liveThresholdSec,
  };
}

// ============================================================================
// STEP 3: Route Service Window Check + Unified Plausibility Evaluator
// ============================================================================

/**
 * Checks whether `nowUnix` is after a route's last scheduled trip end + 30 min
 * (handling overnight routes whose last trip ends after 24:00:00 cleanly in IST).
 */
export function evaluateRouteServiceWindow(params: {
  routeFirstTripStartSec: number | null | undefined;
  routeLastTripEndSec: number | null | undefined;
  nowUnix: number;
}): { isAfterRouteServiceEnd: boolean; routeLastTripEndUnix: number | null } {
  const { routeFirstTripStartSec, routeLastTripEndSec, nowUnix } = params;
  if (
    typeof routeLastTripEndSec !== "number" ||
    !Number.isFinite(routeLastTripEndSec)
  ) {
    return { isAfterRouteServiceEnd: false, routeLastTripEndUnix: null };
  }

  const todayMidnight = getIstTodayMidnightUnix(nowUnix);
  const yesterdayMidnight = todayMidnight - 86400;
  const graceSec = ROUTE_SERVICE_END_GRACE_MINS * 60;
  const preStartGraceSec = ROUTE_SERVICE_PRE_START_GRACE_MINS * 60;

  const firstStartSec =
    typeof routeFirstTripStartSec === "number" &&
    Number.isFinite(routeFirstTripStartSec)
      ? routeFirstTripStartSec
      : 4 * 3600;

  const todayFirstStartUnix = todayMidnight + firstStartSec;
  const todayLastEndUnix = todayMidnight + routeLastTripEndSec;
  const yesterdayLastEndUnix = yesterdayMidnight + routeLastTripEndSec;

  // Before today's first service starts (early morning hours, e.g. 00:00–04:30 IST):
  // Check whether yesterday's overnight service is still within its end + 30 min window.
  if (nowUnix < todayFirstStartUnix - preStartGraceSec) {
    const stillInYesterdayOvernight = nowUnix <= yesterdayLastEndUnix + graceSec;
    return {
      isAfterRouteServiceEnd: !stillInYesterdayOvernight,
      routeLastTripEndUnix: yesterdayLastEndUnix,
    };
  }

  // During / after today's service day
  if (nowUnix > todayLastEndUnix + graceSec) {
    return {
      isAfterRouteServiceEnd: true,
      routeLastTripEndUnix: todayLastEndUnix,
    };
  }

  return {
    isAfterRouteServiceEnd: false,
    routeLastTripEndUnix: todayLastEndUnix,
  };
}

export interface PlausibilityDecision {
  serviceStatus: BusServiceStatus;
  statusNote: string | null;
  isOutOfService: boolean;
  isParked: boolean;
  isSignalLost: boolean;
  plausibilityReason: string | null;
  allowScheduledTimes: boolean;
  allowDelay: boolean;
  allowEtas: boolean;
  allowNextStop: boolean;
  sanitizedDelayMins: number | null;
  routeLastTripEndUnix: number | null;
  liveThresholdSec: number;
  busMedianPingIntervalSec: number | null;
  fleetMedianPingIntervalSec: number;
}

/**
 * Single centralized decision engine for a bus's canonical status and which
 * fields are permitted to render. Enforces every rule in Steps 2–5.
 */
export function evaluateBusPlausibility(params: {
  tripMatch: TripMatchResult;
  rawDelayMins: number | null;
  routeFirstTripStartSec?: number | null;
  routeLastTripEndSec?: number | null;
  parked: ParkedEvaluation;
  gpsAgeSeconds: number | null;
  busPingTimestampsSec: number[];
  fleetMedianPingIntervalSec?: number | null;
  nowUnix: number;
}): PlausibilityDecision {
  const {
    tripMatch,
    rawDelayMins,
    routeFirstTripStartSec,
    routeLastTripEndSec,
    parked,
    gpsAgeSeconds,
    busPingTimestampsSec,
    fleetMedianPingIntervalSec,
    nowUnix,
  } = params;

  const signalCalc = computeAdaptiveLiveThresholdSec({
    busPingTimestampsSec,
    fleetMedianPingIntervalSec,
  });

  const routeWindow = evaluateRouteServiceWindow({
    routeFirstTripStartSec,
    routeLastTripEndSec,
    nowUnix,
  });

  // 1. Check STALE / NOT IN SERVICE rules (highest priority)
  const pastScheduledEnd =
    tripMatch.matched &&
    tripMatch.scheduledEndUnix !== null &&
    nowUnix - tripMatch.scheduledEndUnix > STALE_TRIP_PAST_END_MINS * 60;

  const implausibleDelay =
    tripMatch.matched &&
    rawDelayMins !== null &&
    Number.isFinite(rawDelayMins) &&
    Math.abs(rawDelayMins) > MAX_PLAUSIBLE_DELAY_MINS;

  if (pastScheduledEnd || implausibleDelay || routeWindow.isAfterRouteServiceEnd) {
    const reason = pastScheduledEnd
      ? "scheduled_end_passed_20m"
      : implausibleDelay
        ? "delay_exceeds_45m"
        : "after_route_service_end";

    return {
      serviceStatus: "not_in_service",
      statusNote: NOT_IN_SERVICE_NOTE,
      isOutOfService: true,
      isParked: parked.isParked,
      isSignalLost: false,
      plausibilityReason: reason,
      allowScheduledTimes: false,
      allowDelay: false,
      allowEtas: false,
      allowNextStop: false,
      sanitizedDelayMins: null,
      routeLastTripEndUnix: routeWindow.routeLastTripEndUnix,
      liveThresholdSec: signalCalc.liveThresholdSec,
      busMedianPingIntervalSec: signalCalc.busMedianSec,
      fleetMedianPingIntervalSec: signalCalc.fleetMedianSec,
    };
  }

  // 2. Check SIGNAL LOST (never under 300s / 5 minutes)
  const isSignalLost =
    gpsAgeSeconds !== null &&
    Number.isFinite(gpsAgeSeconds) &&
    gpsAgeSeconds >= signalCalc.liveThresholdSec;

  const delayPlausible =
    tripMatch.matched &&
    rawDelayMins !== null &&
    Number.isFinite(rawDelayMins) &&
    Math.abs(rawDelayMins) <= MAX_PLAUSIBLE_DELAY_MINS;

  const sanitizedDelayMins = delayPlausible ? Math.round(rawDelayMins!) : null;

  if (isSignalLost) {
    return {
      serviceStatus: "signal_lost",
      statusNote: "ETAs are last known",
      isOutOfService: false,
      isParked: parked.isParked,
      isSignalLost: true,
      plausibilityReason: tripMatch.matched ? null : "unmatched_trip",
      allowScheduledTimes: tripMatch.matched,
      allowDelay: delayPlausible,
      allowEtas: !parked.isParked,
      allowNextStop: tripMatch.matched && !parked.isParked,
      sanitizedDelayMins,
      routeLastTripEndUnix: routeWindow.routeLastTripEndUnix,
      liveThresholdSec: signalCalc.liveThresholdSec,
      busMedianPingIntervalSec: signalCalc.busMedianSec,
      fleetMedianPingIntervalSec: signalCalc.fleetMedianSec,
    };
  }

  // 3. Check PARKED / NOT MOVING
  if (parked.isParked) {
    return {
      serviceStatus: "parked",
      statusNote: PARKED_NOTE,
      isOutOfService: false,
      isParked: true,
      isSignalLost: false,
      plausibilityReason: parked.reason,
      allowScheduledTimes: tripMatch.matched,
      allowDelay: delayPlausible,
      allowEtas: false,
      allowNextStop: false,
      sanitizedDelayMins,
      routeLastTripEndUnix: routeWindow.routeLastTripEndUnix,
      liveThresholdSec: signalCalc.liveThresholdSec,
      busMedianPingIntervalSec: signalCalc.busMedianSec,
      fleetMedianPingIntervalSec: signalCalc.fleetMedianSec,
    };
  }

  // 4. LIVE (moving, fresh ping, plausible)
  return {
    serviceStatus: "live",
    statusNote: null,
    isOutOfService: false,
    isParked: false,
    isSignalLost: false,
    plausibilityReason: tripMatch.matched ? null : "unmatched_trip",
    allowScheduledTimes: tripMatch.matched,
    allowDelay: delayPlausible,
    allowEtas: true,
    allowNextStop: tripMatch.matched,
    sanitizedDelayMins,
    routeLastTripEndUnix: routeWindow.routeLastTripEndUnix,
    liveThresholdSec: signalCalc.liveThresholdSec,
    busMedianPingIntervalSec: signalCalc.busMedianSec,
    fleetMedianPingIntervalSec: signalCalc.fleetMedianSec,
  };
}

// ============================================================================
// STEP 7: Strict Vehicle Plate, Displayed Name & Unknown Identity Rules
// ============================================================================

export const NO_PLATE_REPORTED = "No plate reported";

export interface VehicleIdentityResolution {
  /** Authentic license plate from vehicle.license_plate -> vehicle.label, or "" if none. Never from hash or internal ID. */
  plate: string;
  /** Human-facing plate string: authentic plate or "No plate reported". */
  plateDisplay: string;
  plateSource: "vehicle.license_plate" | "vehicle.label" | "none";
  /** Displayed route/vehicle name. If falling back to vehicle.id, strictly formatted as "ID <vehicleId>". */
  displayedName: string;
  /** Exact provenance explaining which field was chosen as displayedName and why. */
  displayedNameSource: string;
  /** True when the vehicle has no trip_id, no route_id, and no authentic license_plate or label. */
  isUnknownIdentity: boolean;
}

function isAuthenticPlateValue(raw: string | null | undefined, vehicleId: string): boolean {
  const val = (raw ?? "").trim();
  if (!val) return false;
  // Never treat internal vehicle.id or purely numeric/hex internal IDs as a license plate
  if (vehicleId && val === vehicleId) return false;
  if (/^\d+$/.test(val)) return false;
  if (/^[0-9a-f]{8,}$/i.test(val)) return false;
  // Require at least one letter and one digit (real registration plate/label)
  if (!/[A-Za-z]/.test(val) || !/\d/.test(val)) return false;
  return true;
}

/**
 * Resolves vehicle plate and displayed name strictly from raw GTFS-RT & matched static GTFS fields:
 * - Plate comes ONLY from vehicle.license_plate, then vehicle.label — NEVER from a hash or internal ID.
 * - If no authentic plate exists, plate="" and plateDisplay="No plate reported".
 * - Displayed name prefers exact matched static route_short_name, then vehicle.license_plate,
 *   then vehicle.label, and finally "ID <vehicle.id>" (never presenting vehicle.id as a plate).
 * - Unknown identity = no trip_id, no route_id, and no authentic license_plate or label.
 */
export function resolveVehicleIdentityAndPlate(params: {
  vehicleId: string;
  rawLicensePlate: string | null | undefined;
  rawVehicleLabel: string | null | undefined;
  rtTripId: string | null | undefined;
  rtRouteId: string | null | undefined;
  staticRouteShortName: string | null | undefined;
  tripMatched: boolean;
}): VehicleIdentityResolution {
  const vid = (params.vehicleId ?? "").trim();
  const rawPlate = (params.rawLicensePlate ?? "").trim();
  const rawLabel = (params.rawVehicleLabel ?? "").trim();
  const rtTripId = (params.rtTripId ?? "").trim();
  const rtRouteId = (params.rtRouteId ?? "").trim();
  const staticShort = (params.staticRouteShortName ?? "").trim();

  let plate = "";
  let plateSource: "vehicle.license_plate" | "vehicle.label" | "none" = "none";

  if (isAuthenticPlateValue(rawPlate, vid)) {
    plate = rawPlate;
    plateSource = "vehicle.license_plate";
  } else if (isAuthenticPlateValue(rawLabel, vid)) {
    plate = rawLabel;
    plateSource = "vehicle.label";
  }

  const plateDisplay = plate || NO_PLATE_REPORTED;

  let displayedName: string;
  let displayedNameSource: string;

  const isHashOrInternal = (val: string): boolean =>
    !val || val === vid || /^\d+$/.test(val) || /^[0-9a-f]{8,}$/i.test(val);

  if (params.tripMatched && staticShort) {
    displayedName = staticShort;
    displayedNameSource = `static GTFS route_short_name (${staticShort}) via exact trip + route match`;
  } else if (plateSource === "vehicle.license_plate" && plate) {
    displayedName = plate;
    displayedNameSource = "vehicle.license_plate (no exact static route match)";
  } else if (plateSource === "vehicle.label" && plate) {
    displayedName = plate;
    displayedNameSource = "vehicle.label (no exact static route match)";
  } else if (rawLabel && !isHashOrInternal(rawLabel)) {
    displayedName = rawLabel;
    displayedNameSource = "vehicle.label (no trip/route/plate)";
  } else if (vid) {
    displayedName = `ID ${vid}`;
    displayedNameSource = "vehicle.id fallback (no trip, route, license_plate, or label — labelled as ID)";
  } else {
    displayedName = "Unknown";
    displayedNameSource = "missing all identity fields";
  }

  const hasAnyRawPlateOrLabel =
    plateSource !== "none" ||
    !isHashOrInternal(rawLabel) ||
    !isHashOrInternal(rawPlate);
  const isUnknownIdentity = !rtTripId && !rtRouteId && !hasAnyRawPlateOrLabel;

  return {
    plate,
    plateDisplay,
    plateSource,
    displayedName,
    displayedNameSource,
    isUnknownIdentity,
  };
}

/**
 * Returns true if the vehicle should be hidden by default and shown with a grey
 * "Unverified" badge + grey map marker (never green Live, never brand red marker).
 */
export function isUnverifiedVehicleCategory(
  category: string | undefined | null
): boolean {
  return (
    category === "unknown_identity" ||
    category === "moving_gps_only" ||
    category === "unverified"
  );
}

