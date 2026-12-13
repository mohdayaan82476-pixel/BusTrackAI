import { describe, expect, test } from "bun:test";
import type { BusTelemetry } from "@/types/transit";
import {
  busMatchesRouteKey,
  computeNewestPingTsMs,
  computePollDelayMs,
  createStablePollScheduler,
  extractBusPingTimestampMs,
  getLivePollingDiagnosticsSnapshot,
  isWaitingForNextGpsUpdate,
  normalizeTimestampToMs,
  POLL_BASE_INTERVAL_MS,
  POLL_MAX_BACKOFF_MS,
  recordLivePollFetch,
  resetLivePollingDiagnosticsForTests,
  setLivePollingActiveView,
} from "../livePolling";
import {
  createInitialLifecycleState,
  reduceBusLifecycle,
} from "../busLifecycle";

/**
 * Deterministic virtual timer harness so we can simulate 5+ minutes of 10s polling
 * instantaneously and assert exact timer cleanup & backoff delays.
 */
function createVirtualClock(startMs = 1_797_156_000_000) {
  let nowMs = startMs;
  let nextId = 1;
  const pending = new Map<number, { fireAtMs: number; cb: () => void }>();

  const setTimeoutFn = (cb: () => void, ms: number) => {
    const id = nextId++;
    pending.set(id, { fireAtMs: nowMs + Math.max(0, ms), cb });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimeoutFn = (id: ReturnType<typeof setTimeout>) => {
    pending.delete(id as unknown as number);
  };

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
  };

  const advanceBy = async (deltaMs: number) => {
    const targetMs = nowMs + deltaMs;
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = Infinity;
      for (const [id, entry] of pending.entries()) {
        if (entry.fireAtMs <= targetMs && entry.fireAtMs < earliestAt) {
          earliestAt = entry.fireAtMs;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = pending.get(earliestId)!;
      pending.delete(earliestId);
      nowMs = entry.fireAtMs;
      entry.cb();
      await flushMicrotasks();
    }
    nowMs = targetMs;
    await flushMicrotasks();
  };

  return {
    now: () => nowMs,
    pendingCount: () => pending.size,
    nextScheduledDelayMs: () => {
      let minAt = Infinity;
      for (const entry of pending.values()) {
        if (entry.fireAtMs < minAt) minAt = entry.fireAtMs;
      }
      return Number.isFinite(minAt) ? minAt - nowMs : null;
    },
    setTimeoutFn,
    clearTimeoutFn,
    advanceBy,
    flushMicrotasks,
  };
}

function makeMockRoute210Bus(params: {
  id?: string;
  routeNumber?: string;
  lat: number;
  lng: number;
  speedKmh: number;
  pingUnixSec: number;
}): BusTelemetry {
  return {
    id: params.id ?? "1200210",
    routeNumber: params.routeNumber ?? "210",
    routeId: "RT-210",
    displayedName: params.routeNumber ?? "210",
    routeName: "210 — Secunderabad to Miyapur",
    origin: "Secunderabad",
    destination: "Miyapur",
    corridor: "TGSRTC Live",
    lat: params.lat,
    lng: params.lng,
    bearing: 280,
    speedKmh: params.speedKmh,
    distanceKm: 2.4,
    etaMinutes: 8,
    delayMinutes: 1,
    statusLabel: "On time",
    severity: "on_time",
    nextStop: "Ameerpet",
    occupancy: "Moderate",
    vehiclePlate: "TS09Z2101",
    plateDisplay: "TS09Z2101",
    routePath: [],
    stops: [],
    pathProgress: 0.3,
    updatedAt: new Date(params.pingUnixSec * 1000).toISOString(),
    gpsUpdatedAt: params.pingUnixSec,
    verificationCategory: "scheduled_in_service",
    serviceStatus: "live",
    tripMatchMethod: "exact_trip_id",
  };
}

describe("Live polling scheduler & route 210 5-minute continuous updates", () => {
  test("Route 210 updates within one 10s poll on every 60s feed change across 5 full minutes", async () => {
    resetLivePollingDiagnosticsForTests();
    const startMs = 1_797_156_000_000;
    const clock = createVirtualClock(startMs);

    setLivePollingActiveView({
      activeView: "route",
      activeTargetLabel: "Route 210",
      activeRouteKey: "210",
      activeBusId: null,
    });

    // Mocked feed (test-only): changes route 210's bus GPS position & timestamp every 60s
    const getMockFeedAt = (nowMs: number): BusTelemetry[] => {
      const elapsedSec = Math.floor((nowMs - startMs) / 1000);
      const step = Math.floor(elapsedSec / 60); // 0, 1, 2, 3, 4, 5 over 5 minutes
      const pingUnixSec = Math.floor(startMs / 1000) + step * 60;
      return [
        makeMockRoute210Bus({
          id: "1200210",
          routeNumber: "210",
          lat: 17.4375 + step * 0.0025,
          lng: 78.4483 - step * 0.002,
          speedKmh: 24 + step,
          pingUnixSec,
        }),
        makeMockRoute210Bus({
          id: "9900010",
          routeNumber: "10H",
          lat: 17.41,
          lng: 78.48,
          speedKmh: 18,
          pingUnixSec,
        }),
      ];
    };

    const sharedFleet = new Map<string, BusTelemetry>();
    let route210Lifecycle = createInitialLifecycleState(null, startMs);
    const observedDistinctPings: Array<{
      atElapsedSec: number;
      pingUnixSec: number;
      lat: number;
    }> = [];
    let sawWaitingForNextGpsBetweenPings = false;
    let lastCheckedAtMs: number | null = null;

    const scheduler = createStablePollScheduler({
      baseIntervalMs: POLL_BASE_INTERVAL_MS,
      maxBackoffMs: POLL_MAX_BACKOFF_MS,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      isHiddenFn: () => false,
      nowFn: clock.now,
      attachBrowserListeners: false,
      pollFn: async () => {
        const nowMs = clock.now();
        const incoming = getMockFeedAt(nowMs);
        for (const b of incoming) {
          sharedFleet.set(b.id, b);
        }
        lastCheckedAtMs = nowMs;

        // Route 210 view filters directly from the shared live fleet
        const route210Buses = Array.from(sharedFleet.values()).filter((b) =>
          busMatchesRouteKey(b, "210")
        );
        const lead = route210Buses[0];
        const prevTsMs = route210Lifecycle.lastKnownTimestampMs;
        route210Lifecycle = reduceBusLifecycle(route210Lifecycle, {
          kind: "telemetry",
          bus: lead,
          nowMs,
        });

        const newestPingTsMs = computeNewestPingTsMs(route210Buses);
        recordLivePollFetch({
          scope: "route",
          url: "/api/v1/buses/nearby + search?q=210",
          httpStatus: 200,
          durationMs: 42,
          newestPingTsMs,
          busCountForScope: route210Buses.length,
          accepted: true,
          discardReason: null,
          fetchedAtMs: nowMs,
        });

        if (route210Lifecycle.lastKnownTimestampMs > prevTsMs) {
          observedDistinctPings.push({
            atElapsedSec: Math.round((nowMs - startMs) / 1000),
            pingUnixSec: Math.round(route210Lifecycle.lastKnownTimestampMs / 1000),
            lat: Number(lead.lat.toFixed(4)),
          });
        }

        // Between 60s GPS updates (e.g. at +50s), feed check is healthy (0s old)
        // while GPS ping is 50s old -> UI should truthfully show "Waiting for the next GPS update from TGSRTC"
        if (
          isWaitingForNextGpsUpdate({
            lastFeedCheckedAtMs: lastCheckedAtMs,
            busPingTsMs: extractBusPingTimestampMs(lead),
            nowMs,
            hasFeedError: false,
          })
        ) {
          sawWaitingForNextGpsBetweenPings = true;
        }

        return true;
      },
    });

    scheduler.start({ immediate: true });
    await clock.flushMicrotasks();

    // Advance 5 full minutes (300s) in 10s steps
    for (let sec = 10; sec <= 300; sec += 10) {
      await clock.advanceBy(10_000);
    }

    // Initial ping at t=0 plus 5 distinct updates at t=60, 120, 180, 240, 300 -> 6 total
    expect(observedDistinctPings.length).toBe(6);
    expect(observedDistinctPings.map((p) => p.atElapsedSec)).toEqual([
      0, 60, 120, 180, 240, 300,
    ]);
    // Final position matches minute 5 exactly (17.4375 + 5 * 0.0025 = 17.4500)
    expect(route210Lifecycle.bus?.lat).toBeCloseTo(17.45, 5);
    expect(route210Lifecycle.phase).toBe("LIVE");
    expect(sawWaitingForNextGpsBetweenPings).toBe(true);

    const diag = getLivePollingDiagnosticsSnapshot();
    expect(diag.last10Fetches.length).toBe(10);
    expect(diag.last10Fetches[0].accepted).toBe(true);
    expect(diag.last10Fetches[0].httpStatus).toBe(200);
    expect(diag.last10Fetches[0].busCountForScope).toBe(1);

    scheduler.stop();
    expect(clock.pendingCount()).toBe(0);
  });

  test("Timer cleanup on unmount stops polling and leaves zero lingering timers", async () => {
    const clock = createVirtualClock();
    let pollCount = 0;

    const scheduler = createStablePollScheduler({
      baseIntervalMs: 10_000,
      maxBackoffMs: 30_000,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      isHiddenFn: () => false,
      nowFn: clock.now,
      attachBrowserListeners: false,
      pollFn: async () => {
        pollCount++;
        return true;
      },
    });

    scheduler.start({ immediate: true });
    await clock.flushMicrotasks();
    expect(pollCount).toBe(1);
    expect(clock.pendingCount()).toBe(1);
    expect(scheduler.isRunning()).toBe(true);

    await clock.advanceBy(20_000);
    expect(pollCount).toBe(3);
    expect(clock.pendingCount()).toBe(1);

    // Simulate unmount cleanup
    scheduler.stop();
    expect(scheduler.isRunning()).toBe(false);
    expect(clock.pendingCount()).toBe(0);
    expect(scheduler.getState().pendingTimer).toBe(false);

    // Even after 10 minutes of virtual time, zero additional polls fire
    await clock.advanceBy(600_000);
    expect(pollCount).toBe(3);
    expect(clock.pendingCount()).toBe(0);
  });

  test("Exponential backoff caps at 30s and resets immediately to 0 after a success", async () => {
    expect(computePollDelayMs(0)).toEqual({
      nextDelayMs: 10_000,
      backoffDelayMs: 0,
    });
    expect(computePollDelayMs(1)).toEqual({
      nextDelayMs: 20_000,
      backoffDelayMs: 10_000,
    });
    expect(computePollDelayMs(2)).toEqual({
      nextDelayMs: 30_000,
      backoffDelayMs: 20_000,
    });
    expect(computePollDelayMs(5)).toEqual({
      nextDelayMs: 30_000,
      backoffDelayMs: 20_000,
    });

    const clock = createVirtualClock();
    // Fail 4 times, then succeed
    const results = [false, false, false, false, true, true];
    let idx = 0;

    const scheduler = createStablePollScheduler({
      baseIntervalMs: 10_000,
      maxBackoffMs: 30_000,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      isHiddenFn: () => false,
      nowFn: clock.now,
      attachBrowserListeners: false,
      pollFn: async () => {
        const res = results[idx] ?? true;
        idx++;
        return res;
      },
    });

    // 1st poll fails -> 1 error -> next delay 20s (backoff 10s)
    scheduler.start({ immediate: true });
    await clock.flushMicrotasks();
    expect(scheduler.getState().consecutiveErrors).toBe(1);
    expect(scheduler.getState().backoffDelayMs).toBe(10_000);
    expect(clock.nextScheduledDelayMs()).toBe(20_000);

    // 2nd poll fails -> 2 errors -> capped at 30s (backoff 20s)
    await clock.advanceBy(20_000);
    expect(scheduler.getState().consecutiveErrors).toBe(2);
    expect(scheduler.getState().backoffDelayMs).toBe(20_000);
    expect(clock.nextScheduledDelayMs()).toBe(30_000);

    // 3rd poll fails -> 3 errors -> STILL capped at 30s
    await clock.advanceBy(30_000);
    expect(scheduler.getState().consecutiveErrors).toBe(3);
    expect(scheduler.getState().backoffDelayMs).toBe(20_000);
    expect(clock.nextScheduledDelayMs()).toBe(30_000);

    // 4th poll fails -> 4 errors -> STILL capped at 30s
    await clock.advanceBy(30_000);
    expect(scheduler.getState().consecutiveErrors).toBe(4);
    expect(scheduler.getState().backoffDelayMs).toBe(20_000);
    expect(clock.nextScheduledDelayMs()).toBe(30_000);

    // 5th poll succeeds -> backoff resets to 0 immediately, next delay returns to 10s
    await clock.advanceBy(30_000);
    expect(scheduler.getState().consecutiveErrors).toBe(0);
    expect(scheduler.getState().backoffDelayMs).toBe(0);
    expect(clock.nextScheduledDelayMs()).toBe(10_000);

    scheduler.stop();
  });

  test("Timestamp seconds vs milliseconds normalization and JB / 210 route matching", () => {
    expect(normalizeTimestampToMs(1797155772)).toBe(1797155772000);
    expect(normalizeTimestampToMs(1797155772000)).toBe(1797155772000);
    expect(normalizeTimestampToMs("1797155772")).toBe(1797155772000);

    const jbBus = makeMockRoute210Bus({
      id: "1300001",
      routeNumber: "JB1",
      lat: 17.44,
      lng: 78.44,
      speedKmh: 20,
      pingUnixSec: 1797155772,
    });
    expect(busMatchesRouteKey(jbBus, "JB")).toBe(true);
    expect(busMatchesRouteKey(jbBus, "JB1")).toBe(true);
    expect(busMatchesRouteKey(jbBus, "210")).toBe(false);
  });
});
