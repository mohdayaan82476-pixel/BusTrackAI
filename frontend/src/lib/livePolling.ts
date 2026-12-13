import type { BusTelemetry } from "@/types/transit";

export type ActivePollingView = "nearby" | "live_bus" | "route" | "scheduled";

export interface PollFetchRecord {
  id: number;
  fetchedAtMs: number;
  fetchedAtIST: string;
  scope: "fleet" | "bus" | "route";
  url: string;
  httpStatus: number | null;
  durationMs: number;
  newestPingTsMs: number | null;
  newestPingIST: string | null;
  busCountForScope: number;
  accepted: boolean;
  discardReason: string | null;
}

export interface LivePollingDiagnosticsSnapshot {
  activeView: ActivePollingView;
  activeTargetLabel: string;
  activeRouteKey: string | null;
  activeBusId: string | null;
  timerRunning: boolean;
  intervalMs: number;
  backoffDelayMs: number;
  consecutiveErrors: number;
  visibilityState: string;
  lastSuccessAtMs: number | null;
  lastAttemptAtMs: number | null;
  last10Fetches: PollFetchRecord[];
}

export const POLL_BASE_INTERVAL_MS = 10_000;
export const POLL_MAX_BACKOFF_MS = 30_000;

/**
 * Computes the next poll delay given consecutive error count.
 * - 0 errors -> baseIntervalMs (10s), backoffDelayMs = 0
 * - 1 error  -> 20s (backoffDelayMs = 10s)
 * - 2+ errors -> capped at 30s (backoffDelayMs = 20s)
 */
export function computePollDelayMs(
  consecutiveErrors: number,
  baseIntervalMs: number = POLL_BASE_INTERVAL_MS,
  maxBackoffMs: number = POLL_MAX_BACKOFF_MS
): { nextDelayMs: number; backoffDelayMs: number } {
  const safeBase = Math.max(1000, baseIntervalMs);
  const safeMax = Math.max(safeBase, maxBackoffMs);
  if (consecutiveErrors <= 0) {
    return { nextDelayMs: safeBase, backoffDelayMs: 0 };
  }
  const exp = Math.min(safeMax, safeBase * Math.pow(2, consecutiveErrors));
  return {
    nextDelayMs: exp,
    backoffDelayMs: Math.max(0, exp - safeBase),
  };
}

/**
 * Normalizes a telemetry timestamp that may be Unix seconds (10 digits),
 * Unix milliseconds (13 digits), or ISO string into milliseconds.
 */
export function normalizeTimestampToMs(
  value: number | string | null | undefined
): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1_000_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const num = Number(value.trim());
    if (Number.isFinite(num) && num > 0) {
      return num < 1_000_000_000_000 ? Math.round(num * 1000) : Math.round(num);
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function extractBusPingTimestampMs(bus: BusTelemetry): number | null {
  return (
    normalizeTimestampToMs(bus.gpsUpdatedAt) ??
    normalizeTimestampToMs(bus.updatedAt) ??
    null
  );
}

/**
 * Matches a bus to an open route key (routeId or routeNumber, case-insensitive).
 */
export function busMatchesRouteKey(
  bus: BusTelemetry,
  routeKey: string | null | undefined
): boolean {
  if (!routeKey) return false;
  const clean = routeKey.trim().toLowerCase();
  if (!clean) return false;
  const rn = (bus.routeNumber || "").trim().toLowerCase();
  const rid = (bus.routeId || "").trim().toLowerCase();
  const disp = (bus.displayedName || "").trim().toLowerCase();
  if (rn === clean || rid === clean || disp === clean) return true;
  // Also allow route number prefix match when searching a family like "210" -> "210A" or "JB" -> "JB1"
  if (rn.startsWith(clean) && (clean.length >= 2 || rn === clean)) return true;
  if (disp.startsWith(clean) && clean.length >= 2) return true;
  return false;
}

/**
 * Determines whether polling is healthy while a bus has not sent a newer GPS ping yet,
 * so the UI can honestly show "Waiting for the next GPS update from TGSRTC".
 */
export function isWaitingForNextGpsUpdate(params: {
  lastFeedCheckedAtMs: number | null;
  busPingTsMs: number | null;
  nowMs: number;
  hasFeedError?: boolean;
  waitingThresholdSec?: number;
}): boolean {
  const {
    lastFeedCheckedAtMs,
    busPingTsMs,
    nowMs,
    hasFeedError = false,
    waitingThresholdSec = 45,
  } = params;
  if (hasFeedError || lastFeedCheckedAtMs === null) return false;
  const feedCheckedAgeSec = (nowMs - lastFeedCheckedAtMs) / 1000;
  // Polling is healthy if we checked successfully within the last 35s
  if (!Number.isFinite(feedCheckedAgeSec) || feedCheckedAgeSec > 35) return false;
  if (busPingTsMs === null || busPingTsMs <= 0) return true;
  const pingAgeSec = (nowMs - busPingTsMs) / 1000;
  return pingAgeSec >= waitingThresholdSec;
}

export function formatIstClockTime(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "—";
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

export interface StablePollSchedulerOptions {
  baseIntervalMs?: number;
  maxBackoffMs?: number;
  /** Runs one poll cycle; return true on success, false on failure. */
  pollFn: () => Promise<boolean>;
  /** Optional hook called whenever running / backoff / errors change. */
  onStateChange?: (state: {
    running: boolean;
    intervalMs: number;
    backoffDelayMs: number;
    consecutiveErrors: number;
  }) => void;
  /** Optional hook called when browser online/offline connectivity changes. */
  onOnlineChange?: (offline: boolean) => void;
  /** Custom timer / clock hooks for deterministic unit testing. */
  setTimeoutFn?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
  isHiddenFn?: () => boolean;
  nowFn?: () => number;
  attachBrowserListeners?: boolean;
}

export interface StablePollScheduler {
  start: (options?: { immediate?: boolean }) => void;
  stop: () => void;
  triggerNow: (options?: { resetBackoff?: boolean }) => Promise<void>;
  resetBackoff: () => void;
  isRunning: () => boolean;
  getState: () => {
    running: boolean;
    intervalMs: number;
    backoffDelayMs: number;
    consecutiveErrors: number;
    pendingTimer: boolean;
  };
}

/**
 * Single stable poll scheduler per screen:
 * - Never overlaps in-flight fetches
 * - Never restarts on phase/data updates (caller uses refs inside pollFn)
 * - Exponential backoff capped at 30s, immediately reset to 0 after any success
 * - Resets error backoff first and fires an immediate fetch on window "online",
 *   document "visibilitychange" to visible, and window "focus"
 * - Cleans up 100% of timers & listeners on stop()
 */
export function createStablePollScheduler(
  opts: StablePollSchedulerOptions
): StablePollScheduler {
  const baseIntervalMs = opts.baseIntervalMs ?? POLL_BASE_INTERVAL_MS;
  const maxBackoffMs = opts.maxBackoffMs ?? POLL_MAX_BACKOFF_MS;
  const setTimer =
    opts.setTimeoutFn ?? ((cb, ms) => globalThis.setTimeout(cb, ms));
  const clearTimer =
    opts.clearTimeoutFn ?? ((id) => globalThis.clearTimeout(id));
  const isHidden =
    opts.isHiddenFn ??
    (() => typeof document !== "undefined" && Boolean(document.hidden));
  const nowFn = opts.nowFn ?? (() => Date.now());
  const attachBrowserListeners = opts.attachBrowserListeners ?? true;

  let running = false;
  let inFlight = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let consecutiveErrors = 0;
  let backoffDelayMs = 0;
  let lastInteractionResumeMs = 0;
  let listenersAttached = false;

  const emitState = () => {
    opts.onStateChange?.({
      running,
      intervalMs: baseIntervalMs,
      backoffDelayMs,
      consecutiveErrors,
    });
  };

  const resetBackoffState = () => {
    if (consecutiveErrors !== 0 || backoffDelayMs !== 0) {
      consecutiveErrors = 0;
      backoffDelayMs = 0;
      emitState();
    }
  };

  const clearPendingTimer = () => {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
  };

  const scheduleNext = () => {
    clearPendingTimer();
    if (!running) return;
    const { nextDelayMs, backoffDelayMs: nextBackoff } = computePollDelayMs(
      consecutiveErrors,
      baseIntervalMs,
      maxBackoffMs
    );
    backoffDelayMs = nextBackoff;
    emitState();
    timerId = setTimer(() => {
      timerId = null;
      void runOnce(false);
    }, nextDelayMs);
  };

  const runOnce = async (forceWhenHidden: boolean) => {
    if (!running) return;
    if (inFlight) return;
    if (!forceWhenHidden && isHidden()) {
      // Keep the timer alive on schedule so we never stall silently inside iframes
      scheduleNext();
      return;
    }
    inFlight = true;
    clearPendingTimer();
    try {
      const ok = await opts.pollFn();
      if (!running) return;
      if (ok) {
        consecutiveErrors = 0;
        backoffDelayMs = 0;
      } else {
        consecutiveErrors = Math.min(10, consecutiveErrors + 1);
      }
    } catch {
      if (!running) return;
      consecutiveErrors = Math.min(10, consecutiveErrors + 1);
    } finally {
      inFlight = false;
      if (running) {
        scheduleNext();
      }
    }
  };

  const handleResume = (isInteraction: boolean) => {
    if (!running) return;
    if (isInteraction) {
      const now = nowFn();
      // Throttle interaction resumes to at most once every 8s (only if timer was delayed or hidden)
      if (now - lastInteractionResumeMs < 8_000) return;
      lastInteractionResumeMs = now;
      if (timerId !== null && backoffDelayMs === 0) {
        // Already running smoothly at base interval — only nudge if hidden blocked previous poll
        return;
      }
    } else {
      // Recovery on online / visibilitychange to visible / window focus:
      // Always reset error backoff FIRST, then fire an immediate fetch.
      resetBackoffState();
    }
    void runOnce(true);
  };

  const onVisibilityChange = () => {
    updatePollingVisibilityState();
    if (!isHidden()) {
      handleResume(false);
    }
  };

  const onWindowFocus = () => {
    updatePollingVisibilityState();
    handleResume(false);
  };

  const onWindowOnline = () => {
    updatePollingVisibilityState();
    opts.onOnlineChange?.(false);
    handleResume(false);
  };

  const onWindowOffline = () => {
    updatePollingVisibilityState();
    opts.onOnlineChange?.(true);
  };

  const onUserInteraction = () => {
    updatePollingVisibilityState();
    handleResume(true);
  };

  const attachListeners = () => {
    if (!attachBrowserListeners || listenersAttached) return;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
      document.addEventListener("pointerdown", onUserInteraction, {
        passive: true,
      });
      document.addEventListener("keydown", onUserInteraction, {
        passive: true,
      });
    }
    if (typeof window !== "undefined") {
      window.addEventListener("focus", onWindowFocus);
      window.addEventListener("online", onWindowOnline);
      window.addEventListener("offline", onWindowOffline);
    }
    listenersAttached = true;
  };

  const detachListeners = () => {
    if (!listenersAttached) return;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener("pointerdown", onUserInteraction);
      document.removeEventListener("keydown", onUserInteraction);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", onWindowFocus);
      window.removeEventListener("online", onWindowOnline);
      window.removeEventListener("offline", onWindowOffline);
    }
    listenersAttached = false;
  };

  return {
    start(startOpts) {
      if (running) return;
      running = true;
      attachListeners();
      emitState();
      if (startOpts?.immediate !== false) {
        void runOnce(true);
      } else {
        scheduleNext();
      }
    },
    stop() {
      running = false;
      inFlight = false;
      clearPendingTimer();
      detachListeners();
      emitState();
    },
    async triggerNow(triggerOpts) {
      if (!running) return;
      if (triggerOpts?.resetBackoff) {
        resetBackoffState();
      }
      await runOnce(true);
    },
    resetBackoff() {
      resetBackoffState();
    },
    isRunning() {
      return running;
    },
    getState() {
      return {
        running,
        intervalMs: baseIntervalMs,
        backoffDelayMs,
        consecutiveErrors,
        pendingTimer: timerId !== null,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Shared Live Polling Diagnostics Store (for Profile -> Data status -> Live polling)
// ---------------------------------------------------------------------------

const MAX_FETCH_RECORDS = 10;
let fetchRecordSeq = 0;

let diagnosticsState: LivePollingDiagnosticsSnapshot = {
  activeView: "nearby",
  activeTargetLabel: "Nearby Hyderabad",
  activeRouteKey: null,
  activeBusId: null,
  timerRunning: false,
  intervalMs: POLL_BASE_INTERVAL_MS,
  backoffDelayMs: 0,
  consecutiveErrors: 0,
  visibilityState:
    typeof document !== "undefined" ? document.visibilityState : "visible",
  lastSuccessAtMs: null,
  lastAttemptAtMs: null,
  last10Fetches: [],
};

const listeners = new Set<() => void>();

function notifyListeners() {
  for (const l of listeners) {
    try {
      l();
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function subscribeLivePollingDiagnostics(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getLivePollingDiagnosticsSnapshot(): LivePollingDiagnosticsSnapshot {
  return diagnosticsState;
}

export function setLivePollingActiveView(params: {
  activeView: ActivePollingView;
  activeTargetLabel: string;
  activeRouteKey?: string | null;
  activeBusId?: string | null;
}): void {
  const nextRouteKey = params.activeRouteKey ?? null;
  const nextBusId = params.activeBusId ?? null;
  if (
    diagnosticsState.activeView === params.activeView &&
    diagnosticsState.activeTargetLabel === params.activeTargetLabel &&
    diagnosticsState.activeRouteKey === nextRouteKey &&
    diagnosticsState.activeBusId === nextBusId
  ) {
    return;
  }
  diagnosticsState = {
    ...diagnosticsState,
    activeView: params.activeView,
    activeTargetLabel: params.activeTargetLabel,
    activeRouteKey: nextRouteKey,
    activeBusId: nextBusId,
    visibilityState:
      typeof document !== "undefined"
        ? document.visibilityState
        : diagnosticsState.visibilityState,
  };
  notifyListeners();
}

export function updateLivePollingTimerState(params: {
  timerRunning: boolean;
  intervalMs: number;
  backoffDelayMs: number;
  consecutiveErrors: number;
}): void {
  const vis =
    typeof document !== "undefined"
      ? document.visibilityState
      : diagnosticsState.visibilityState;
  if (
    diagnosticsState.timerRunning === params.timerRunning &&
    diagnosticsState.intervalMs === params.intervalMs &&
    diagnosticsState.backoffDelayMs === params.backoffDelayMs &&
    diagnosticsState.consecutiveErrors === params.consecutiveErrors &&
    diagnosticsState.visibilityState === vis
  ) {
    return;
  }
  diagnosticsState = {
    ...diagnosticsState,
    timerRunning: params.timerRunning,
    intervalMs: params.intervalMs,
    backoffDelayMs: params.backoffDelayMs,
    consecutiveErrors: params.consecutiveErrors,
    visibilityState: vis,
  };
  notifyListeners();
}

export function updatePollingVisibilityState(): void {
  if (typeof document === "undefined") return;
  const vis = document.visibilityState;
  if (diagnosticsState.visibilityState === vis) return;
  diagnosticsState = {
    ...diagnosticsState,
    visibilityState: vis,
  };
  notifyListeners();
}

export function recordLivePollFetch(params: {
  scope: "fleet" | "bus" | "route";
  url: string;
  httpStatus: number | null;
  durationMs: number;
  newestPingTsMs: number | null;
  busCountForScope: number;
  accepted: boolean;
  discardReason: string | null;
  fetchedAtMs?: number;
}): void {
  const fetchedAtMs = params.fetchedAtMs ?? Date.now();
  const entry: PollFetchRecord = {
    id: ++fetchRecordSeq,
    fetchedAtMs,
    fetchedAtIST: formatIstClockTime(fetchedAtMs),
    scope: params.scope,
    url: params.url,
    httpStatus: params.httpStatus,
    durationMs: Math.max(0, Math.round(params.durationMs)),
    newestPingTsMs: params.newestPingTsMs,
    newestPingIST:
      params.newestPingTsMs !== null
        ? formatIstClockTime(params.newestPingTsMs)
        : null,
    busCountForScope: params.busCountForScope,
    accepted: params.accepted,
    discardReason: params.discardReason,
  };

  const nextFetches = [entry, ...diagnosticsState.last10Fetches].slice(
    0,
    MAX_FETCH_RECORDS
  );
  const isOk =
    params.httpStatus !== null && params.httpStatus >= 200 && params.httpStatus < 300;
  diagnosticsState = {
    ...diagnosticsState,
    visibilityState:
      typeof document !== "undefined"
        ? document.visibilityState
        : diagnosticsState.visibilityState,
    lastAttemptAtMs: fetchedAtMs,
    lastSuccessAtMs: isOk ? fetchedAtMs : diagnosticsState.lastSuccessAtMs,
    last10Fetches: nextFetches,
  };
  notifyListeners();
}

export function computeNewestPingTsMs(buses: BusTelemetry[]): number | null {
  let newest: number | null = null;
  for (const b of buses) {
    const ts = extractBusPingTimestampMs(b);
    if (ts !== null && (newest === null || ts > newest)) {
      newest = ts;
    }
  }
  return newest;
}

export function resetLivePollingDiagnosticsForTests(): void {
  fetchRecordSeq = 0;
  diagnosticsState = {
    activeView: "nearby",
    activeTargetLabel: "Nearby Hyderabad",
    activeRouteKey: null,
    activeBusId: null,
    timerRunning: false,
    intervalMs: POLL_BASE_INTERVAL_MS,
    backoffDelayMs: 0,
    consecutiveErrors: 0,
    visibilityState: "visible",
    lastSuccessAtMs: null,
    lastAttemptAtMs: null,
    last10Fetches: [],
  };
  notifyListeners();
}
