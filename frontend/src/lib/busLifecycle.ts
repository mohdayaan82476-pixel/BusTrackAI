import type { BusTelemetry, LatLng } from "@/types/transit";

export type LifecyclePhase = "LIVE" | "SIGNAL_LOST" | "TRIP_ENDED";

export interface BusTrackerLifecycleState {
  bus: BusTelemetry | null;
  phase: LifecyclePhase;
  consecutiveMissingPolls: number;
  zeroSpeedStreak: number;
  isStoppedConfirmed: boolean;
  lastKnownTimestampMs: number;
  lastLiveSeenMs: number;
  reconnecting: boolean;
  missingToastMessage: string | null;
}

export type LifecyclePollInput =
  | { kind: "telemetry"; bus: BusTelemetry; nowMs?: number }
  | { kind: "missing"; nowMs?: number }
  | { kind: "empty_response"; nowMs?: number }
  | { kind: "error"; nowMs?: number };

const IST_OFFSET_MS = 5.5 * 3600 * 1000;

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
    // Heuristic: < 1e12 is seconds epoch, >= 1e12 is milliseconds
    return raw < 1_000_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
  }
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const num = Number(s);
    return num < 1_000_000_000_000 ? Math.round(num * 1000) : Math.round(num);
  }
  // Has explicit timezone ('Z', '+05:30', '-04:00')
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) ? parsed : null;
  }
  // Naive ISO-like timestamp (e.g. "2026-12-12T17:15:00"): treat explicitly as Asia/Kolkata (+05:30)
  const normalized = s.includes("T") ? s : s.replace(" ", "T");
  const parsedAsIst = Date.parse(`${normalized}+05:30`);
  return Number.isFinite(parsedAsIst) ? parsedAsIst : null;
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

  // Compute IST calendar date from referenceNowMs
  const istShifted = new Date(referenceNowMs + IST_OFFSET_MS);
  const year = istShifted.getUTCFullYear();
  const month = istShifted.getUTCMonth();
  const day = istShifted.getUTCDate();
  const targetUtcMidnight = Date.UTC(year, month, day, hour, minute, 0) - IST_OFFSET_MS;
  return targetUtcMidnight;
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

export function createInitialLifecycleState(
  initialBus: BusTelemetry | null = null,
  nowMs = Date.now()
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
      reconnecting: false,
      missingToastMessage: null,
    };
  }
  const tsMs =
    parseTelemetryTimestampMs(initialBus.gpsUpdatedAt ?? initialBus.updatedAt) ??
    nowMs;
  const serverNowMs = initialBus.serverTimestampMs ?? nowMs;
  const ageSec = Math.max(0, (serverNowMs - tsMs) / 1000);
  const phase: LifecyclePhase = initialBus.tripCompleted
    ? "TRIP_ENDED"
    : ageSec >= 60
      ? "SIGNAL_LOST"
      : "LIVE";
  return {
    bus: initialBus,
    phase,
    consecutiveMissingPolls: 0,
    zeroSpeedStreak: initialBus.speedKmh <= 0.5 ? 1 : 0,
    isStoppedConfirmed: initialBus.motionState === "stopped",
    lastKnownTimestampMs: tsMs,
    lastLiveSeenMs: tsMs,
    reconnecting: false,
    missingToastMessage: null,
  };
}

/**
 * Pure 3-state telemetry lifecycle reducer with hysteresis:
 * - LIVE: ping < 60s old
 * - SIGNAL_LOST: 60s..5min old OR missing for 3 consecutive polls
 * - TRIP_ENDED: explicit trip completion OR missing 10+ min AND scheduled end passed AND <=300m of final stop
 * - Errors / empty responses NEVER end or lose the trip; they retain last known data with reconnecting=true.
 */
export function reduceBusLifecycle(
  prev: BusTrackerLifecycleState,
  input: LifecyclePollInput
): BusTrackerLifecycleState {
  const localNowMs = input.nowMs ?? Date.now();

  if (input.kind === "error" || input.kind === "empty_response") {
    return {
      ...prev,
      reconnecting: true,
    };
  }

  if (input.kind === "missing") {
    const nextMissing = prev.consecutiveMissingPolls + 1;
    const missingMs = localNowMs - prev.lastLiveSeenMs;

    if (prev.phase === "TRIP_ENDED") {
      return {
        ...prev,
        consecutiveMissingPolls: nextMissing,
        reconnecting: false,
      };
    }

    if (prev.phase === "LIVE" && nextMissing < 3) {
      return {
        ...prev,
        consecutiveMissingPolls: nextMissing,
        reconnecting: false,
      };
    }

    const schedEndMs = parseScheduledIstEndMs(
      prev.bus?.scheduledEndIST,
      localNowMs
    );
    const schedPassed = schedEndMs !== null && localNowMs >= schedEndMs;
    const atTerminal = isNearFinalStop(prev.bus, 300);

    if (missingMs >= 600_000 && schedPassed && atTerminal) {
      return {
        ...prev,
        phase: "TRIP_ENDED",
        consecutiveMissingPolls: nextMissing,
        reconnecting: false,
      };
    }

    return {
      ...prev,
      phase: "SIGNAL_LOST",
      consecutiveMissingPolls: nextMissing,
      reconnecting: false,
      missingToastMessage:
        missingMs >= 120_000 ? "Bus no longer live" : prev.missingToastMessage,
    };
  }

  // Telemetry payload received
  const incoming = input.bus;
  const incomingTsMs =
    parseTelemetryTimestampMs(incoming.gpsUpdatedAt ?? incoming.updatedAt) ??
    localNowMs;

  // Ignore out-of-order stale ping strictly older than previous processed timestamp
  if (
    prev.lastKnownTimestampMs > 0 &&
    incomingTsMs < prev.lastKnownTimestampMs
  ) {
    return {
      ...prev,
      reconnecting: false,
    };
  }

  const serverNowMs = incoming.serverTimestampMs ?? localNowMs;
  const ageSec = Math.max(0, (serverNowMs - incomingTsMs) / 1000);

  if (incoming.tripCompleted || incoming.lifecycleState === "trip_ended") {
    return {
      ...prev,
      bus: incoming,
      phase: "TRIP_ENDED",
      consecutiveMissingPolls: 0,
      lastKnownTimestampMs: incomingTsMs,
      reconnecting: false,
    };
  }

  const zeroStreak = incoming.speedKmh <= 0.5 ? prev.zeroSpeedStreak + 1 : 0;
  const isStoppedConfirmed =
    zeroStreak >= 2 ||
    (incoming.motionState === "stopped" && incoming.speedKmh <= 0.5 && zeroStreak >= 2);

  if (ageSec < 60) {
    return {
      bus: incoming,
      phase: "LIVE",
      consecutiveMissingPolls: 0,
      zeroSpeedStreak: zeroStreak,
      isStoppedConfirmed,
      lastKnownTimestampMs: incomingTsMs,
      lastLiveSeenMs: incomingTsMs,
      reconnecting: false,
      missingToastMessage: null,
    };
  }

  const schedEndMs = parseScheduledIstEndMs(
    incoming.scheduledEndIST,
    serverNowMs
  );
  const schedPassed = schedEndMs !== null && serverNowMs >= schedEndMs;
  if (ageSec >= 600 && schedPassed && isNearFinalStop(incoming, 300)) {
    return {
      ...prev,
      bus: incoming,
      phase: "TRIP_ENDED",
      consecutiveMissingPolls: 0,
      zeroSpeedStreak: zeroStreak,
      isStoppedConfirmed,
      lastKnownTimestampMs: incomingTsMs,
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
