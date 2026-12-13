import type { BusTelemetry, LatLng } from "@/types/transit";
import {
  computeAdaptiveLiveThresholdSec,
  DEFAULT_FLEET_MEDIAN_PING_SEC,
  MAX_SERVER_PING_HISTORY,
  MIN_LIVE_THRESHOLD_SEC,
  MIN_PINGS_FOR_BUS_MEDIAN,
  MOVING_MIN_SPEED_KMH,
} from "./transitPlausibility.ts";

export type LifecyclePhase =
  | "LIVE"
  | "SIGNAL_LOST"
  | "PARKED"
  | "NOT_IN_SERVICE";

export interface TelemetryTimestampInfo {
  raw: string | number | null;
  source: "gpsUpdatedAt" | "updatedAt" | "none";
  parsedMs: number | null;
  parsedIST: string | null;
}

export interface BusTrackerLifecycleState {
  bus: BusTelemetry | null;
  phase: LifecyclePhase;
  consecutiveMissingPolls: number;
  zeroSpeedStreak: number;
  isStoppedConfirmed: boolean;
  lastKnownTimestampMs: number;
  lastLiveSeenMs: number;
  /** Up to the last 10 distinct ascending telemetry ping timestamps (ms). */
  pingTimestampsMs: number[];
  /** Per-bus median interval in seconds (>= 3 pings), or null when < 3 pings. */
  medianPingIntervalSec: number | null;
  /** Fleet-wide median ping interval in seconds (default 150s). */
  fleetMedianPingIntervalSec: number;
  /** Adaptive LIVE threshold: max(300s, 2.5 * effectiveMedianSec). */
  liveThresholdSec: number;
  /** Last computed age in seconds from telemetry timestamp (not fetch time). */
  lastComputedAgeSec: number;
  reconnecting: boolean;
  missingToastMessage: string | null;
}

export type LifecyclePollInput =
  | { kind: "telemetry"; bus: BusTelemetry; nowMs?: number }
  | { kind: "missing"; nowMs?: number }
  | { kind: "empty_response"; nowMs?: number }
  | { kind: "error"; nowMs?: number };

const IST_OFFSET_MS = 5.5 * 3600 * 1000;
const SIGNAL_LOST_MAX_SEC = 600; // 10 minutes
const MAX_STORED_PINGS = MAX_SERVER_PING_HISTORY; // Keep up to 10 pings

// Per-bus ping timestamp history so reopening the same bus retains its cadence
const busPingHistoryMap = new Map<string, number[]>();

/**
 * Parses telemetry timestamps cleanly handling Unix seconds/ms, UTC ('Z' or offsets),
 * and naive date-time strings interpreted explicitly in Asia/Kolkata (+05:30).
 */
export function parseTelemetryTimestampMs(
  raw: string | number | null | undefined
): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return raw < 1_000_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
  }
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const num = Number(s);
    if (!Number.isFinite(num) || num <= 0) return null;
    return num < 1_000_000_000_000 ? Math.round(num * 1000) : Math.round(num);
  }
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const normalized = s.includes("T") ? s : s.replace(" ", "T");
  const parsedAsIst = Date.parse(`${normalized}+05:30`);
  return Number.isFinite(parsedAsIst) ? parsedAsIst : null;
}

/**
 * Formats an epoch timestamp explicitly in Asia/Kolkata (IST) for diagnostics.
 */
export function formatTimestampIST(tsMs: number | null): string | null {
  if (tsMs === null || !Number.isFinite(tsMs) || tsMs <= 0) return null;
  try {
    return new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    }).format(new Date(tsMs));
  } catch {
    return new Date(tsMs + IST_OFFSET_MS).toISOString().replace("Z", "+05:30");
  }
}

/**
 * Extracts raw telemetry timestamp strictly from GPS/telemetry fields (never fetch time).
 */
export function extractTelemetryTimestamp(
  bus: BusTelemetry | null | undefined
): TelemetryTimestampInfo {
  if (!bus) {
    return { raw: null, source: "none", parsedMs: null, parsedIST: null };
  }
  if (bus.gpsUpdatedAt !== null && bus.gpsUpdatedAt !== undefined) {
    const parsedMs = parseTelemetryTimestampMs(bus.gpsUpdatedAt);
    if (parsedMs !== null) {
      return {
        raw: bus.gpsUpdatedAt,
        source: "gpsUpdatedAt",
        parsedMs,
        parsedIST: formatTimestampIST(parsedMs),
      };
    }
  }
  if (bus.updatedAt) {
    const parsedMs = parseTelemetryTimestampMs(bus.updatedAt);
    if (parsedMs !== null) {
      return {
        raw: bus.updatedAt,
        source: "updatedAt",
        parsedMs,
        parsedIST: formatTimestampIST(parsedMs),
      };
    }
  }
  return { raw: null, source: "none", parsedMs: null, parsedIST: null };
}

/**
 * Merges and deduplicates ascending ping timestamps (ms), keeping the last `MAX_STORED_PINGS`.
 */
export function mergePingTimestampsMs(
  existingMs: number[],
  serverPingsSec?: number[] | null,
  latestTsMs?: number | null
): number[] {
  const unique = new Set<number>();
  for (const ts of existingMs) {
    if (Number.isFinite(ts) && ts > 0) unique.add(Math.round(ts));
  }
  if (Array.isArray(serverPingsSec)) {
    for (const sec of serverPingsSec) {
      if (typeof sec === "number" && Number.isFinite(sec) && sec > 0) {
        unique.add(sec < 1_000_000_000_000 ? Math.round(sec * 1000) : Math.round(sec));
      }
    }
  }
  if (typeof latestTsMs === "number" && Number.isFinite(latestTsMs) && latestTsMs > 0) {
    unique.add(Math.round(latestTsMs));
  }
  const sorted = Array.from(unique).sort((a, b) => a - b);
  return sorted.length > MAX_STORED_PINGS
    ? sorted.slice(sorted.length - MAX_STORED_PINGS)
    : sorted;
}

/**
 * Records a new ascending ping timestamp and keeps at most the last 10 pings.
 */
export function appendPingTimestamp(
  history: number[],
  tsMs: number | null
): number[] {
  if (tsMs === null || !Number.isFinite(tsMs) || tsMs <= 0) return history;
  if (history.length > 0 && tsMs <= history[history.length - 1]) {
    return history;
  }
  const next = [...history, tsMs];
  return next.length > MAX_STORED_PINGS
    ? next.slice(next.length - MAX_STORED_PINGS)
    : next;
}

/**
 * Computes the median interval (in seconds) between consecutive ping timestamps.
 * Returns null unless there are at least `MIN_PINGS_FOR_BUS_MEDIAN` (3) distinct pings.
 */
export function computeMedianPingIntervalSec(
  pingTimestampsMs: number[]
): number | null {
  if (pingTimestampsMs.length < MIN_PINGS_FOR_BUS_MEDIAN) return null;
  const sec = pingTimestampsMs.map((ms) => Math.round(ms / 1000));
  return computeAdaptiveLiveThresholdSec({
    busPingTimestampsSec: sec,
  }).busMedianSec;
}

/**
 * Dynamic LIVE threshold: max(300s, 2.5 * effectiveMedianSec).
 * Uses fleetMedianSec (default 150s) when the bus has fewer than 3 pings.
 */
export function computeLiveThresholdSec(
  pingTimestampsMs: number[],
  fleetMedianPingIntervalSec = DEFAULT_FLEET_MEDIAN_PING_SEC
): number {
  const sec = pingTimestampsMs.map((ms) => Math.round(ms / 1000));
  return computeAdaptiveLiveThresholdSec({
    busPingTimestampsSec: sec,
    fleetMedianPingIntervalSec,
  }).liveThresholdSec;
}

/**
 * Computes live telemetry age strictly from the telemetry timestamp (not fetch time).
 */
export function computeTelemetryAgeSec(
  telemetryTsMs: number | null,
  nowMs = Date.now()
): number {
  if (telemetryTsMs === null || !Number.isFinite(telemetryTsMs) || telemetryTsMs <= 0) {
    return 0;
  }
  return Math.max(0, (nowMs - telemetryTsMs) / 1000);
}

/**
 * Logs full STEP 1 diagnostics for the selected bus:
 * trip descriptor, match method, scheduled window, last pings, speed history, and signal threshold.
 */
export function logSelectedBusSignal(
  bus: BusTelemetry,
  state: BusTrackerLifecycleState,
  nowMs = Date.now()
): void {
  if (typeof console === "undefined") return;
  const tsInfo = extractTelemetryTimestamp(bus);
  const ageSec = Number(
    computeTelemetryAgeSec(
      tsInfo.parsedMs ?? (state.lastKnownTimestampMs || null),
      nowMs
    ).toFixed(1)
  );
  const diag = bus.diagnostics;
  console.info("[SmartBus Diagnostics]", {
    vehicleId: diag?.vehicleId ?? bus.id,
    routeNumber: bus.routeNumber,
    tripId: diag?.tripId ?? bus.tripId ?? null,
    routeId: diag?.routeId ?? bus.routeId ?? null,
    startDate: diag?.startDate ?? null,
    startTime: diag?.startTime ?? null,
    tripMatchMethod: diag?.tripMatchMethod ?? bus.tripMatchMethod ?? "unmatched",
    matchedTripFirstStopTime: diag?.matchedTripFirstStopTime ?? null,
    matchedTripLastStopTime: diag?.matchedTripLastStopTime ?? null,
    matchedTripFirstStopIST: diag?.matchedTripFirstStopIST ?? bus.scheduledStartIST ?? null,
    matchedTripLastStopIST: diag?.matchedTripLastStopIST ?? bus.scheduledEndIST ?? null,
    plausibilityReason: diag?.plausibilityReason ?? null,
    rawDelayMins: diag?.rawDelayMins ?? null,
    rawTimestamp: tsInfo.raw,
    timestampField: tsInfo.source,
    parsedTimeIST: tsInfo.parsedIST,
    ageSeconds: ageSec,
    displacementMeters10m: diag?.displacementMeters10m ?? null,
    routeProgressMeters10m: diag?.routeProgressMeters10m ?? null,
    speedHistoryKmh: diag?.lastPings.map((p) => p.speedKmh) ?? [bus.speedKmh],
    lastPingsCount: diag?.lastPings.length ?? state.pingTimestampsMs.length,
    busMedianPingIntervalSec: state.medianPingIntervalSec,
    fleetMedianPingIntervalSec: state.fleetMedianPingIntervalSec,
    liveThresholdSec: Number(state.liveThresholdSec.toFixed(1)),
    phase: state.phase,
  });
}

/**
 * Parses IST clock label like "5:05 PM" into epoch ms on the reference IST calendar day.
 */
export function parseScheduledIstEndMs(
  scheduledEndIST: string | null | undefined,
  referenceNowMs: number
): number | null {
  if (!scheduledEndIST) return null;
  const match = scheduledEndIST
    .trim()
    .match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!match) return null;
  let hour = Number.parseInt(match[1], 10);
  const minute = Number.parseInt(match[2], 10);
  const meridiem = match[3].toUpperCase();
  if (meridiem === "PM" && hour < 12) hour += 12;
  if (meridiem === "AM" && hour === 12) hour = 0;

  const istShifted = new Date(referenceNowMs + IST_OFFSET_MS);
  const year = istShifted.getUTCFullYear();
  const month = istShifted.getUTCMonth();
  const day = istShifted.getUTCDate();
  return Date.UTC(year, month, day, hour, minute, 0) - IST_OFFSET_MS;
}

export function haversineDistanceMeters(a: LatLng, b: LatLng): number {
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

export function isNearFinalStop(bus: BusTelemetry | null, maxMeters = 300): boolean {
  if (!bus || !bus.stops || bus.stops.length === 0) return false;
  const finalStop = bus.stops[bus.stops.length - 1];
  return (
    haversineDistanceMeters(
      { lat: bus.lat, lng: bus.lng },
      { lat: finalStop.lat, lng: finalStop.lng }
    ) <= maxMeters
  );
}

export function getCachedPingHistory(busId: string): number[] {
  return busPingHistoryMap.get(busId) ?? [];
}

export function saveCachedPingHistory(busId: string, history: number[]): void {
  if (!busId) return;
  busPingHistoryMap.set(busId, history);
}

export function clearCachedPingHistory(busId?: string): void {
  if (busId) {
    busPingHistoryMap.delete(busId);
  } else {
    busPingHistoryMap.clear();
  }
}

function resolvePhaseFromBus(params: {
  bus: BusTelemetry;
  ageSec: number;
  liveThresholdSec: number;
  nowMs: number;
  hasTimestamp: boolean;
}): LifecyclePhase {
  const { bus, ageSec, liveThresholdSec, nowMs, hasTimestamp } = params;

  if (
    bus.serviceStatus === "not_in_service" ||
    bus.isOutOfService ||
    bus.tripCompleted ||
    bus.lifecycleState === "trip_ended"
  ) {
    return "NOT_IN_SERVICE";
  }

  if (hasTimestamp && ageSec >= liveThresholdSec) {
    const schedEndMs =
      typeof bus.diagnostics?.scheduledEndUnix === "number"
        ? bus.diagnostics.scheduledEndUnix * 1000
        : parseScheduledIstEndMs(bus.scheduledEndIST, nowMs);
    const schedPassed = schedEndMs !== null && nowMs >= schedEndMs;
    if (ageSec >= SIGNAL_LOST_MAX_SEC && schedPassed && isNearFinalStop(bus, 300)) {
      return "NOT_IN_SERVICE";
    }
    return "SIGNAL_LOST";
  }

  if (bus.serviceStatus === "parked" || bus.isParked) {
    return "PARKED";
  }

  return "LIVE";
}

export function createInitialLifecycleState(
  initialBus: BusTelemetry | null = null,
  nowMs = Date.now(),
  initialPingHistory?: number[]
): BusTrackerLifecycleState {
  if (!initialBus) {
    const defaultThreshold = Math.max(
      MIN_LIVE_THRESHOLD_SEC,
      2.5 * DEFAULT_FLEET_MEDIAN_PING_SEC
    );
    return {
      bus: null,
      phase: "LIVE",
      consecutiveMissingPolls: 0,
      zeroSpeedStreak: 0,
      isStoppedConfirmed: false,
      lastKnownTimestampMs: 0,
      lastLiveSeenMs: nowMs,
      pingTimestampsMs: [],
      medianPingIntervalSec: null,
      fleetMedianPingIntervalSec: DEFAULT_FLEET_MEDIAN_PING_SEC,
      liveThresholdSec: defaultThreshold,
      lastComputedAgeSec: 0,
      reconnecting: false,
      missingToastMessage: null,
    };
  }

  const tsInfo = extractTelemetryTimestamp(initialBus);
  const tsMs = tsInfo.parsedMs ?? 0;
  const seededHistory = initialPingHistory ?? getCachedPingHistory(initialBus.id);
  const pingTimestampsMs = mergePingTimestampsMs(
    seededHistory,
    initialBus.pingTimestampsSec,
    tsMs || null
  );
  const fleetMedianPingIntervalSec =
    typeof initialBus.fleetMedianPingIntervalSec === "number" &&
    initialBus.fleetMedianPingIntervalSec > 0
      ? initialBus.fleetMedianPingIntervalSec
      : DEFAULT_FLEET_MEDIAN_PING_SEC;

  const sig = computeAdaptiveLiveThresholdSec({
    busPingTimestampsSec: pingTimestampsMs.map((ms) => Math.round(ms / 1000)),
    fleetMedianPingIntervalSec,
  });

  // Compute age strictly from telemetry timestamp (never from fetch time)
  const ageSec = tsMs > 0 ? computeTelemetryAgeSec(tsMs, nowMs) : 0;

  const phase = resolvePhaseFromBus({
    bus: initialBus,
    ageSec,
    liveThresholdSec: sig.liveThresholdSec,
    nowMs,
    hasTimestamp: tsMs > 0,
  });

  return {
    bus: initialBus,
    phase,
    consecutiveMissingPolls: 0,
    zeroSpeedStreak:
      initialBus.diagnostics?.zeroSpeedStreak ??
      (initialBus.speedKmh < MOVING_MIN_SPEED_KMH ? 1 : 0),
    isStoppedConfirmed: Boolean(initialBus.isParked || initialBus.serviceStatus === "parked"),
    lastKnownTimestampMs: tsMs,
    lastLiveSeenMs: tsMs || nowMs,
    pingTimestampsMs,
    medianPingIntervalSec: sig.busMedianSec,
    fleetMedianPingIntervalSec: sig.fleetMedianSec,
    liveThresholdSec: sig.liveThresholdSec,
    lastComputedAgeSec: ageSec,
    reconnecting: false,
    missingToastMessage: null,
  };
}

/**
 * Pure 4-state telemetry lifecycle reducer with server-seeded ping cadence & fleet median:
 * - NOT_IN_SERVICE: stale trip (>20m past scheduled end), |delay| > 45m, after route end + 30m
 * - SIGNAL_LOST: age >= max(300s, 2.5 * effectiveMedianSec) (never under 5 min)
 * - PARKED: displacement < 100m over 10 min OR speed == 0 for 3+ pings
 * - LIVE: moving/active with fresh ping
 */
export function reduceBusLifecycle(
  prev: BusTrackerLifecycleState,
  input: LifecyclePollInput
): BusTrackerLifecycleState {
  const localNowMs = input.nowMs ?? Date.now();

  if (input.kind === "error" || input.kind === "empty_response") {
    const ageSec =
      prev.lastKnownTimestampMs > 0
        ? computeTelemetryAgeSec(prev.lastKnownTimestampMs, localNowMs)
        : prev.lastComputedAgeSec;
    return {
      ...prev,
      lastComputedAgeSec: ageSec,
      reconnecting: true,
    };
  }

  if (input.kind === "missing") {
    const nextMissing = prev.consecutiveMissingPolls + 1;
    const referenceTs = prev.lastKnownTimestampMs || prev.lastLiveSeenMs;
    const missingMs = Math.max(0, localNowMs - referenceTs);
    const ageSec = missingMs / 1000;

    if (prev.phase === "NOT_IN_SERVICE") {
      return {
        ...prev,
        consecutiveMissingPolls: nextMissing,
        lastComputedAgeSec: ageSec,
        reconnecting: false,
      };
    }

    // Never flip to SIGNAL_LOST while telemetry age is below the adaptive threshold (>= 300s)
    if (ageSec < prev.liveThresholdSec && nextMissing < 3) {
      return {
        ...prev,
        consecutiveMissingPolls: nextMissing,
        lastComputedAgeSec: ageSec,
        reconnecting: false,
      };
    }

    const schedEndMs =
      typeof prev.bus?.diagnostics?.scheduledEndUnix === "number"
        ? prev.bus.diagnostics.scheduledEndUnix * 1000
        : parseScheduledIstEndMs(prev.bus?.scheduledEndIST, localNowMs);
    const schedPassed = schedEndMs !== null && localNowMs >= schedEndMs;
    const atTerminal = isNearFinalStop(prev.bus, 300);

    if (missingMs >= SIGNAL_LOST_MAX_SEC * 1000 && schedPassed && atTerminal) {
      return {
        ...prev,
        phase: "NOT_IN_SERVICE",
        consecutiveMissingPolls: nextMissing,
        lastComputedAgeSec: ageSec,
        reconnecting: false,
      };
    }

    if (ageSec >= prev.liveThresholdSec) {
      return {
        ...prev,
        phase: "SIGNAL_LOST",
        consecutiveMissingPolls: nextMissing,
        lastComputedAgeSec: ageSec,
        reconnecting: false,
        missingToastMessage:
          missingMs >= 300_000 ? "Bus no longer live" : prev.missingToastMessage,
      };
    }

    return {
      ...prev,
      consecutiveMissingPolls: nextMissing,
      lastComputedAgeSec: ageSec,
      reconnecting: false,
    };
  }

  // Telemetry payload received
  const incoming = input.bus;
  const tsInfo = extractTelemetryTimestamp(incoming);
  const incomingTsMs = tsInfo.parsedMs ?? prev.lastKnownTimestampMs;

  // Ignore out-of-order stale ping strictly older than previous processed timestamp
  if (
    prev.lastKnownTimestampMs > 0 &&
    incomingTsMs > 0 &&
    incomingTsMs < prev.lastKnownTimestampMs
  ) {
    return {
      ...prev,
      lastComputedAgeSec: computeTelemetryAgeSec(
        prev.lastKnownTimestampMs,
        localNowMs
      ),
      reconnecting: false,
    };
  }

  const nextPings = mergePingTimestampsMs(
    prev.pingTimestampsMs,
    incoming.pingTimestampsSec,
    incomingTsMs > 0 ? incomingTsMs : null
  );
  const fleetMedianPingIntervalSec =
    typeof incoming.fleetMedianPingIntervalSec === "number" &&
    incoming.fleetMedianPingIntervalSec > 0
      ? incoming.fleetMedianPingIntervalSec
      : prev.fleetMedianPingIntervalSec || DEFAULT_FLEET_MEDIAN_PING_SEC;

  const sig = computeAdaptiveLiveThresholdSec({
    busPingTimestampsSec: nextPings.map((ms) => Math.round(ms / 1000)),
    fleetMedianPingIntervalSec,
  });

  // Compute age strictly from the telemetry timestamp against localNowMs (never fetch time)
  const ageSec =
    incomingTsMs > 0 ? computeTelemetryAgeSec(incomingTsMs, localNowMs) : 0;

  const zeroStreak =
    typeof incoming.diagnostics?.zeroSpeedStreak === "number"
      ? incoming.diagnostics.zeroSpeedStreak
      : incoming.speedKmh < MOVING_MIN_SPEED_KMH
        ? prev.zeroSpeedStreak + 1
        : 0;
  const isStoppedConfirmed = Boolean(
    incoming.isParked || incoming.serviceStatus === "parked" || zeroStreak >= 3
  );

  const phase = resolvePhaseFromBus({
    bus: incoming,
    ageSec,
    liveThresholdSec: sig.liveThresholdSec,
    nowMs: localNowMs,
    hasTimestamp: incomingTsMs > 0,
  });

  return {
    bus: incoming,
    phase,
    consecutiveMissingPolls: 0,
    zeroSpeedStreak: zeroStreak,
    isStoppedConfirmed,
    lastKnownTimestampMs: incomingTsMs,
    lastLiveSeenMs:
      phase === "LIVE" || phase === "PARKED"
        ? incomingTsMs || localNowMs
        : prev.lastLiveSeenMs,
    pingTimestampsMs: nextPings,
    medianPingIntervalSec: sig.busMedianSec,
    fleetMedianPingIntervalSec: sig.fleetMedianSec,
    liveThresholdSec: sig.liveThresholdSec,
    lastComputedAgeSec: ageSec,
    reconnecting: false,
    missingToastMessage:
      phase === "SIGNAL_LOST" && ageSec >= 300
        ? "Bus no longer live"
        : phase === "LIVE"
          ? null
          : prev.missingToastMessage,
  };
}

export function formatSignalAgeLabel(ageSeconds: number): string {
  const sec = Math.max(0, Math.round(ageSeconds));
  if (sec < 60) return `${sec}s ago`;
  const mins = Math.max(1, Math.round(sec / 60));
  return `${mins} min ago`;
}

