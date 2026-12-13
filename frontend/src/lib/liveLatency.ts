import type { BusTelemetry, PingLatencyRecord } from "@/types/transit";

const MAX_LATENCY_PINGS = 10;

interface InternalLatencyEntry {
  pingTsMs: number;
  serverSeenAtMs: number | null;
  clientReceivedAtMs: number | null;
  mapDrawnAtMs: number | null;
}

const vehicleLatencyMap = new Map<string, InternalLatencyEntry[]>();
const listeners = new Set<() => void>();
let latencyVersion = 0;

function notifyListeners() {
  latencyVersion++;
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // Ignore listener errors
    }
  }
}

export function subscribeLatencyStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getLatencyStoreVersion(): number {
  return latencyVersion;
}

function resolveBusPingTsMs(bus: BusTelemetry): number | null {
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
  return null;
}

function upsertLatencyEntry(
  vehicleId: string,
  pingTsMs: number,
  patch: Partial<Omit<InternalLatencyEntry, "pingTsMs">>
): boolean {
  if (!vehicleId || !Number.isFinite(pingTsMs) || pingTsMs <= 0) return false;
  let list = vehicleLatencyMap.get(vehicleId);
  if (!list) {
    list = [];
    vehicleLatencyMap.set(vehicleId, list);
  }

  let entry = list.find((e) => e.pingTsMs === pingTsMs);
  let changed = false;

  if (!entry) {
    entry = {
      pingTsMs,
      serverSeenAtMs: patch.serverSeenAtMs ?? null,
      clientReceivedAtMs: patch.clientReceivedAtMs ?? null,
      mapDrawnAtMs: patch.mapDrawnAtMs ?? null,
    };
    list.push(entry);
    list.sort((a, b) => a.pingTsMs - b.pingTsMs);
    if (list.length > MAX_LATENCY_PINGS) {
      vehicleLatencyMap.set(vehicleId, list.slice(-MAX_LATENCY_PINGS));
    }
    changed = true;
  } else {
    // Only fill each stage timestamp on its FIRST observation (never overwrite with later polls)
    if (
      entry.serverSeenAtMs === null &&
      typeof patch.serverSeenAtMs === "number" &&
      Number.isFinite(patch.serverSeenAtMs)
    ) {
      entry.serverSeenAtMs = patch.serverSeenAtMs;
      changed = true;
    }
    if (
      entry.clientReceivedAtMs === null &&
      typeof patch.clientReceivedAtMs === "number" &&
      Number.isFinite(patch.clientReceivedAtMs)
    ) {
      entry.clientReceivedAtMs = patch.clientReceivedAtMs;
      changed = true;
    }
    if (
      entry.mapDrawnAtMs === null &&
      typeof patch.mapDrawnAtMs === "number" &&
      Number.isFinite(patch.mapDrawnAtMs)
    ) {
      entry.mapDrawnAtMs = patch.mapDrawnAtMs;
      changed = true;
    }
  }

  return changed;
}

/**
 * Records client receipt of a bus telemetry snapshot (seeding historical server pings
 * from diagnostics.lastPings and stamping clientReceivedAtMs for the current ping).
 */
export function recordClientReceivedBuses(
  buses: BusTelemetry[],
  receivedAtMs = Date.now()
): void {
  let anyChanged = false;
  for (const bus of buses) {
    if (!bus?.id) continue;
    const pings = bus.diagnostics?.lastPings;
    if (Array.isArray(pings) && pings.length > 0) {
      for (const p of pings.slice(-MAX_LATENCY_PINGS)) {
        const tsMs =
          p.tsUnix < 1_000_000_000_000
            ? Math.round(p.tsUnix * 1000)
            : Math.round(p.tsUnix);
        const changed = upsertLatencyEntry(bus.id, tsMs, {
          serverSeenAtMs:
            typeof p.serverSeenAtMs === "number" ? p.serverSeenAtMs : null,
        });
        if (changed) anyChanged = true;
      }
    }

    const currentPingTsMs = resolveBusPingTsMs(bus);
    if (currentPingTsMs !== null) {
      const serverSeen =
        typeof bus.serverFirstSeenPingMs === "number" &&
        Number.isFinite(bus.serverFirstSeenPingMs)
          ? bus.serverFirstSeenPingMs
          : typeof bus.serverTimestampMs === "number" &&
              Number.isFinite(bus.serverTimestampMs)
            ? bus.serverTimestampMs
            : null;
      const changed = upsertLatencyEntry(bus.id, currentPingTsMs, {
        serverSeenAtMs: serverSeen,
        clientReceivedAtMs: receivedAtMs,
      });
      if (changed) anyChanged = true;
    }
  }

  // Keep memory bounded if many unique vehicles pass through
  if (vehicleLatencyMap.size > 1500) {
    const keys = Array.from(vehicleLatencyMap.keys());
    const toRemove = keys.length - 1200;
    for (let i = 0; i < toRemove; i++) {
      vehicleLatencyMap.delete(keys[i]);
    }
  }

  if (anyChanged) {
    notifyListeners();
  }
}

/**
 * Records the first moment a bus marker is drawn/updated on the map for a given ping timestamp.
 */
export function recordMapDrawnPing(
  vehicleId: string,
  pingTsMs: number | null,
  drawnAtMs = Date.now()
): void {
  if (!vehicleId || pingTsMs === null || !Number.isFinite(pingTsMs) || pingTsMs <= 0) {
    return;
  }
  const changed = upsertLatencyEntry(vehicleId, Math.round(pingTsMs), {
    mapDrawnAtMs: drawnAtMs,
  });
  if (changed) {
    notifyListeners();
  }
}

function diffSeconds(laterMs: number | null, earlierMs: number | null): number | null {
  if (
    laterMs === null ||
    earlierMs === null ||
    !Number.isFinite(laterMs) ||
    !Number.isFinite(earlierMs)
  ) {
    return null;
  }
  return Number(Math.max(0, (laterMs - earlierMs) / 1000).toFixed(2));
}

export function getVehicleLatencyRecords(vehicleId: string): PingLatencyRecord[] {
  const list = vehicleLatencyMap.get(vehicleId);
  if (!list || list.length === 0) return [];
  return list.slice(-MAX_LATENCY_PINGS).map((e) => {
    const feedToServerSec = diffSeconds(e.serverSeenAtMs, e.pingTsMs);
    const serverToClientSec = diffSeconds(e.clientReceivedAtMs, e.serverSeenAtMs);
    const clientToMapSec = diffSeconds(e.mapDrawnAtMs, e.clientReceivedAtMs);
    const totalSec =
      e.mapDrawnAtMs !== null
        ? diffSeconds(e.mapDrawnAtMs, e.pingTsMs)
        : e.clientReceivedAtMs !== null
          ? diffSeconds(e.clientReceivedAtMs, e.pingTsMs)
          : feedToServerSec;
    return {
      pingTsMs: e.pingTsMs,
      serverSeenAtMs: e.serverSeenAtMs,
      clientReceivedAtMs: e.clientReceivedAtMs,
      mapDrawnAtMs: e.mapDrawnAtMs,
      feedToServerSec,
      serverToClientSec,
      clientToMapSec,
      totalSec,
    };
  });
}

export function clearLatencyStore(): void {
  vehicleLatencyMap.clear();
  notifyListeners();
}

/**
 * Formats ticking age strictly in exact seconds & minutes:
 * e.g. "12s ago", "2 min 10s ago", "1 min ago".
 */
export function formatTickingAge(ageSeconds: number | null): string {
  if (ageSeconds === null || !Number.isFinite(ageSeconds)) {
    return "recently";
  }
  const totalSec = Math.max(0, Math.floor(ageSeconds));
  if (totalSec < 60) {
    return `${totalSec}s ago`;
  }
  const mins = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return remMins > 0 ? `${hrs} hr ${remMins} min ago` : `${hrs} hr ago`;
  }
  return remSec > 0 ? `${mins} min ${remSec}s ago` : `${mins} min ago`;
}

/**
 * Computes live age in seconds from a bus's real GPS ping timestamp against a shared 1s clock.
 */
export function computeBusLiveAgeSec(
  bus: Pick<BusTelemetry, "gpsUpdatedAt" | "updatedAt" | "gpsAgeSeconds">,
  nowMs: number
): number | null {
  if (
    typeof bus.gpsUpdatedAt === "number" &&
    Number.isFinite(bus.gpsUpdatedAt) &&
    bus.gpsUpdatedAt > 0
  ) {
    const pingMs =
      bus.gpsUpdatedAt < 1_000_000_000_000
        ? bus.gpsUpdatedAt * 1000
        : bus.gpsUpdatedAt;
    return Math.max(0, Math.floor((nowMs - pingMs) / 1000));
  }
  if (bus.updatedAt) {
    const parsed = Date.parse(bus.updatedAt);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(0, Math.floor((nowMs - parsed) / 1000));
    }
  }
  if (typeof bus.gpsAgeSeconds === "number" && Number.isFinite(bus.gpsAgeSeconds)) {
    return Math.max(0, Math.floor(bus.gpsAgeSeconds));
  }
  return null;
}
