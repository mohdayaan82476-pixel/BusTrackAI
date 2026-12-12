import type { BusTelemetry, LatLng } from "@/types/transit";

export type LifecyclePhase = "LIVE" | "SIGNAL_LOST" | "TRIP_ENDED";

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
  /** Up to the last 6 distinct ascending telemetry ping timestamps (5 intervals). */
  pingTimestampsMs: number[];
  /** Median interval in seconds across the last <=5 ping gaps, or null if <2 pings. */
  medianPingIntervalSec: number | null;
  /** Adaptive LIVE threshold: max(60s, 2.5 * medianPingIntervalSec). */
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
const MIN_LIVE_THRESHOLD_SEC = 60;
const ADAPTIVE_INTERVAL_MULTIPLIER = 2.5;
const SIGNAL_LOST_MAX_SEC = 600; // 10 minutes
const MAX_STORED_PINGS = 6; // 6 timestamps = 5 inter-ping intervals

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
 * Records a new ascending ping timestamp and keeps at most the last 6 pings (5 intervals).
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
 * Computes the median interval (in seconds) between consecutive ping timestamps
 * (up to the last 5 intervals). Returns null when fewer than 2 distinct pings exist.
 */
export function computeMedianPingIntervalSec(
  pingTimestampsMs: number[]
): number | null {
  if (pingTimestampsMs.length < 2) return null;
  const intervals: number[] = [];
  for (let i = 1; i < pingTimestampsMs.length; i++) {
    const dtSec = (pingTimestampsMs[i] - pingTimestampsMs[i - 1]) / 1000;
    if (dtSec > 0 && Number.isFinite(dtSec)) {
      intervals.push(dtSec);
    }
  }
  if (intervals.length === 0) return null;
  const recent = intervals.slice(-5).sort((a, b) => a - b);
  const mid = Math.floor(recent.length / 2);
  if (recent.length % 2 === 1) {
    return recent[mid];
  }
  return (recent[mid - 1] + recent[mid]) / 2;
}

/**
 * Dynamic LIVE threshold: max(60s, 2.5 * median ping interval).
 */
export function computeLiveThresholdSec(pingTimestampsMs: number[]): number {
  const median = computeMedianPingIntervalSec(pingTimestampsMs);
  if (median === null) return MIN_LIVE_THRESHOLD_SEC;
  return Math.max(MIN_LIVE_THRESHOLD_SEC, ADAPTIVE_INTERVAL_MULTIPLIER * median);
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
 * Logs raw telemetry timestamp, parsed Asia/Kolkata time, computed age, and adaptive threshold.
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
  console.info("[SmartBus Signal]", {
    busId: bus.id,
    routeNumber: bus.routeNumber,
    rawTimestamp: tsInfo.raw,
    timestampField: tsInfo.source,
    parsedTimeIST: tsInfo.parsedIST,
    ageSeconds: ageSec,
    backendGpsAgeSeconds: bus.gpsAgeSeconds ?? null,
    medianPingIntervalSec:
      state.medianPingIntervalSec !== null
        ? Number(state.medianPingIntervalSec.toFixed(1))
        : null,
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

export function createInitialLifecycleState(
  initialBus: BusTelemetry | null = null,
  nowMs = Date.now(),
  initialPingHistory?: number[]
): BusTrackerLifecycleState {
  if (!initialBus) {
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
      liveThresholdSec: MIN_LIVE_THRESHOLD_SEC,
      lastComputedAgeSec: 0,
      reconnecting: false,
      missingToastMessage: null,
    };
  }

  const tsInfo = extractTelemetryTimestamp(initialBus);
  const tsMs = tsInfo.parsedMs ?? 0;
  const seededHistory = initialPingHistory ?? getCachedPingHistory(initialBus.id);
  const pingTimestampsMs = appendPingTimestamp(seededHistory, tsMs || null);
  const medianPingIntervalSec = computeMedianPingIntervalSec(pingTimestampsMs);
  const liveThresholdSec = computeLiveThresholdSec(pingTimestampsMs);

  // Compute age strictly from telemetry timestamp (never from fetch time)
  const ageSec = tsMs > 0 ? computeTelemetryAgeSec(tsMs, nowMs) : 0;

  let phase: LifecyclePhase;
  if (initialBus.tripCompleted || initialBus.lifecycleState === "trip_ended") {
    phase = "TRIP_ENDED";
  } else if (tsMs > 0 && ageSec >= liveThresholdSec) {
    const schedEndMs = parseScheduledIstEndMs(initialBus.scheduledEndIST, nowMs);
    const schedPassed = schedEndMs !== null && nowMs >= schedEndMs;
    phase =
      ageSec >= SIGNAL_LOST_MAX_SEC && schedPassed && isNearFinalStop(initialBus, 300)
        ? "TRIP_ENDED"
        : "SIGNAL_LOST";
  } else {
    phase = "LIVE";
  }

  return {
    bus: initialBus,
    phase,
    consecutiveMissingPolls: 0,
    zeroSpeedStreak: initialBus.speedKmh <= 0.5 ? 1 : 0,
    isStoppedConfirmed: initialBus.motionState === "stopped",
    lastKnownTimestampMs: tsMs,
    lastLiveSeenMs: tsMs || nowMs,
    pingTimestampsMs,
    medianPingIntervalSec,
    liveThresholdSec,
    lastComputedAgeSec: ageSec,
    reconnecting: false,
    missingToastMessage: null,
  };
}

/**
 * Pure 3-state telemetry lifecycle reducer with adaptive per-bus ping cadence:
 * - Tracks up to the last 5 inter-ping intervals per bus.
 * - LIVE: age < max(60s, 2.5 * medianPingIntervalSec)
 * - SIGNAL_LOST: liveThresholdSec <= age < 10 min (or 3 consecutive missing polls)
 * - TRIP_ENDED: explicit trip completion OR age/missing >= 10 min AND scheduled end passed AND <=300m of final stop
 * - Errors / empty responses NEVER end or lose the trip; they retain last known data with reconnecting=true.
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

    if (prev.phase === "TRIP_ENDED") {
      return {
        ...prev,
        consecutiveMissingPolls: nextMissing,
        lastComputedAgeSec: ageSec,
        reconnecting: false,
      };
    }

    if (prev.phase === "LIVE" && nextMissing < 3 && ageSec < prev.liveThresholdSec) {
      return {
        ...prev,
        consecutiveMissingPolls: nextMissing,
        lastComputedAgeSec: ageSec,
        reconnecting: false,
      };
    }

    const schedEndMs = parseScheduledIstEndMs(
      prev.bus?.scheduledEndIST,
      localNowMs
    );
    const schedPassed = schedEndMs !== null && localNowMs >= schedEndMs;
    const atTerminal = isNearFinalStop(prev.bus, 300);

    if (missingMs >= SIGNAL_LOST_MAX_SEC * 1000 && schedPassed && atTerminal) {
      return {
        ...prev,
        phase: "TRIP_ENDED",
        consecutiveMissingPolls: nextMissing,
        lastComputedAgeSec: ageSec,
        reconnecting: false,
      };
    }

    return {
      ...prev,
      phase: "SIGNAL_LOST",
      consecutiveMissingPolls: nextMissing,
      lastComputedAgeSec: ageSec,
      reconnecting: false,
      missingToastMessage:
        missingMs >= 120_000 ? "Bus no longer live" : prev.missingToastMessage,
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

  const nextPings = appendPingTimestamp(
    prev.pingTimestampsMs,
    incomingTsMs > 0 ? incomingTsMs : null
  );
  const medianPingIntervalSec = computeMedianPingIntervalSec(nextPings);
  const liveThresholdSec = computeLiveThresholdSec(nextPings);

  // Compute age strictly from the telemetry timestamp against localNowMs (never fetch time)
  const ageSec =
    incomingTsMs > 0 ? computeTelemetryAgeSec(incomingTsMs, localNowMs) : 0;

  if (incoming.tripCompleted || incoming.lifecycleState === "trip_ended") {
    return {
      ...prev,
      bus: incoming,
      phase: "TRIP_ENDED",
      consecutiveMissingPolls: 0,
      lastKnownTimestampMs: incomingTsMs,
      pingTimestampsMs: nextPings,
      medianPingIntervalSec,
      liveThresholdSec,
      lastComputedAgeSec: ageSec,
      reconnecting: false,
    };
  }

  const zeroStreak = incoming.speedKmh <= 0.5 ? prev.zeroSpeedStreak + 1 : 0;
  const isStoppedConfirmed =
    zeroStreak >= 2 ||
    (incoming.motionState === "stopped" &&
      incoming.speedKmh <= 0.5 &&
      zeroStreak >= 2);

  if (ageSec < liveThresholdSec) {
    return {
      bus: incoming,
      phase: "LIVE",
      consecutiveMissingPolls: 0,
      zeroSpeedStreak: zeroStreak,
      isStoppedConfirmed,
      lastKnownTimestampMs: incomingTsMs,
      lastLiveSeenMs: incomingTsMs || localNowMs,
      pingTimestampsMs: nextPings,
      medianPingIntervalSec,
      liveThresholdSec,
      lastComputedAgeSec: ageSec,
      reconnecting: false,
      missingToastMessage: null,
    };
  }

  const schedEndMs = parseScheduledIstEndMs(
    incoming.scheduledEndIST,
    localNowMs
  );
  const schedPassed = schedEndMs !== null && localNowMs >= schedEndMs;
  if (
    ageSec >= SIGNAL_LOST_MAX_SEC &&
    schedPassed &&
    isNearFinalStop(incoming, 300)
  ) {
    return {
      ...prev,
      bus: incoming,
      phase: "TRIP_ENDED",
      consecutiveMissingPolls: 0,
      zeroSpeedStreak: zeroStreak,
      isStoppedConfirmed,
      lastKnownTimestampMs: incomingTsMs,
      pingTimestampsMs: nextPings,
      medianPingIntervalSec,
      liveThresholdSec,
      lastComputedAgeSec: ageSec,
      reconnecting: false,
    };
  }

  return {
    ...prev,
    bus: incoming,
    phase: "SIGNAL_LOST",
    consecutiveMissingPolls: 0,
    zeroSpeedStreak: zeroStreak,
    isStoppedConfirmed,
    lastKnownTimestampMs: incomingTsMs,
    pingTimestampsMs: nextPings,
    medianPingIntervalSec,
    liveThresholdSec,
    lastComputedAgeSec: ageSec,
    reconnecting: false,
    missingToastMessage:
      ageSec >= 120 ? "Bus no longer live" : prev.missingToastMessage,
  };
}

export function formatSignalAgeLabel(ageSeconds: number): string {
  const sec = Math.max(0, Math.round(ageSeconds));
  if (sec < 60) return `${sec}s ago`;
  const mins = Math.max(1, Math.round(sec / 60));
  return `${mins} min ago`;
}
