"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  Bell,
  ChevronRight,
  Clock,
  Database,
  Heart,
  MapPin,
  Moon,
  Radio,
  RefreshCw,
  Route,
  Search,
  Sun,
  Volume2,
} from "lucide-react";
import { useTransit } from "@/context/TransitContext";
import {
  fetchBusDetailsWithOutcome,
  fetchHealth,
  type BackendHealth,
} from "@/lib/api";
import {
  classifyTransitCategory,
  formatRouteTitle,
  formatStopName,
} from "@/lib/formatTransit";
import { BusCard } from "@/components/home/BusCard";
import { TripPlannerPanel } from "@/components/planner/TripPlannerPanel";
import {
  getLatencyStoreVersion,
  getVehicleLatencyRecords,
  subscribeLatencyStore,
} from "@/lib/liveLatency";
import {
  getLivePollingDiagnosticsSnapshot,
  subscribeLivePollingDiagnostics,
} from "@/lib/livePolling";
import { useSharedNow1s } from "@/lib/liveClock";
import {
  isUnverifiedVehicleCategory,
  NO_PLATE_REPORTED,
} from "@/lib/transitPlausibility";
import { BusTelemetry, VoiceLanguage } from "@/types/transit";

function getSeverityBadge(bus: BusTelemetry) {
  if (
    bus.verificationCategory === "out_of_service" ||
    bus.isOutOfService ||
    bus.serviceStatus === "not_in_service"
  ) {
    return {
      text: "text-muted",
      bg: "bg-subtle border-line",
      label: "Out of service",
    };
  }
  if (
    bus.verificationCategory === "parked" ||
    bus.isParked ||
    bus.serviceStatus === "parked"
  ) {
    return {
      text: "text-muted",
      bg: "bg-subtle border-line",
      label: "Parked",
    };
  }
  if (isUnverifiedVehicleCategory(bus.verificationCategory)) {
    return {
      text: "text-muted",
      bg: "bg-subtle border-line",
      label: "Unverified",
    };
  }
  if (bus.serviceStatus === "signal_lost" || bus.lifecycleState === "signal_lost") {
    return {
      text: "text-delay",
      bg: "bg-subtle border-line",
      label: "Signal lost",
    };
  }
  if (
    bus.tripMatchMethod !== "unmatched" &&
    typeof bus.actualDelayMins === "number" &&
    Number.isFinite(bus.actualDelayMins) &&
    Math.abs(bus.actualDelayMins) <= 45
  ) {
    const delay = Math.max(0, Math.round(bus.actualDelayMins));
    if (delay >= 6) {
      return {
        text: "text-heavy",
        bg: "bg-subtle border-line",
        label: `Delayed ${delay} min`,
      };
    }
    if (delay >= 1) {
      return {
        text: "text-delay",
        bg: "bg-subtle border-line",
        label: `${delay} min late`,
      };
    }
    return {
      text: "text-live",
      bg: "bg-subtle border-line",
      label: "Scheduled in service",
    };
  }
  return {
    text: "text-live",
    bg: "bg-subtle border-line",
    label: "Scheduled in service",
  };
}

function formatPingTimeIST(tsUnix: number): string {
  try {
    return new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    }).format(new Date(tsUnix * 1000));
  } catch {
    return String(tsUnix);
  }
}

function formatPingAgeCompact(ageSec: number | null | undefined): string {
  if (typeof ageSec !== "number" || !Number.isFinite(ageSec)) return "—";
  if (ageSec < 60) return `${Math.round(ageSec)}s ago`;
  const mins = Math.round(ageSec / 60);
  return `${mins}m ago`;
}

function formatBytesKB(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "—";
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)}KB`;
  return `${bytes}B`;
}

export function RoutesTabView() {
  const router = useRouter();
  const { buses, setSelectedBusId, pinBus, showOutOfService, showUnverified } =
    useTransit();
  const [filterQuery, setFilterQuery] = useState("");
  const [routesMode, setRoutesMode] = useState<"planner" | "corridors">(
    "planner"
  );

  const visibleBuses = useMemo(
    () =>
      buses.filter((b) => {
        if (
          b.verificationCategory === "out_of_service" ||
          b.isOutOfService ||
          b.serviceStatus === "not_in_service"
        ) {
          return showOutOfService;
        }
        if (
          isUnverifiedVehicleCategory(b.verificationCategory) ||
          b.verificationCategory === "parked" ||
          b.isParked ||
          b.serviceStatus === "parked"
        ) {
          return showUnverified;
        }
        return true;
      }),
    [buses, showOutOfService, showUnverified]
  );

  const filtered = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return visibleBuses;
    return visibleBuses.filter(
      (bus) =>
        bus.routeNumber.toLowerCase().includes(q) ||
        bus.corridor.toLowerCase().includes(q) ||
        bus.routeName.toLowerCase().includes(q) ||
        bus.origin.toLowerCase().includes(q) ||
        bus.destination.toLowerCase().includes(q)
    );
  }, [visibleBuses, filterQuery]);

  return (
    <div className="thin-scrollbar flex-1 overflow-y-auto px-4 py-4">
      <div className="mb-4 flex items-center justify-between gap-2">
        <div>
          <h2 className="text-[16px] font-bold text-ink">
            Routes &amp; Planner
          </h2>
          <p className="text-[12px] text-muted">
            Plan A → B journeys or browse active routes
          </p>
        </div>
        <div className="inline-flex rounded-card border border-line bg-subtle p-1">
          <button
            type="button"
            onClick={() => setRoutesMode("planner")}
            className={`min-h-[36px] rounded-lg px-2.5 text-[12px] font-semibold transition-colors ${
              routesMode === "planner"
                ? "bg-brand text-white shadow-card"
                : "text-muted hover:text-ink"
            }`}
          >
            A → B Plan
          </button>
          <button
            type="button"
            onClick={() => setRoutesMode("corridors")}
            className={`min-h-[36px] rounded-lg px-2.5 text-[12px] font-semibold transition-colors ${
              routesMode === "corridors"
                ? "bg-brand text-white shadow-card"
                : "text-muted hover:text-ink"
            }`}
          >
            Live ({visibleBuses.length})
          </button>
        </div>
      </div>

      {routesMode === "planner" ? (
        <TripPlannerPanel />
      ) : (
        <>
          <div className="relative mb-4 flex min-h-[48px] items-center rounded-card border border-line bg-surface px-3 shadow-card">
            <Search className="mr-2.5 h-4 w-4 text-muted" />
            <input
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              placeholder="Filter route number or corridor (e.g. 218, LB Nagar)"
              className="w-full bg-transparent text-[14px] text-ink placeholder:text-muted focus:outline-none"
            />
          </div>

          {filtered.length === 0 ? (
            <div className="rounded-card border border-line bg-surface p-5 text-center">
              <Route className="mx-auto mb-2 h-5 w-5 text-muted" />
              <p className="text-[14px] font-semibold text-ink">
                No matching active routes
              </p>
              <p className="mt-1 text-[12px] text-muted">
                Try another route number or switch to A → B Plan.
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {filtered.map((bus) => {
                const routeLabel =
                  (
                    bus.displayedName ||
                    bus.routeNumber ||
                    bus.vehiclePlate ||
                    (bus.id ? `ID ${bus.id}` : "ID")
                  ).trim() || "ID";
                const plateLabel =
                  bus.plateDisplay?.trim() ||
                  bus.vehiclePlate?.trim() ||
                  NO_PLATE_REPORTED;
                const { title } = formatRouteTitle(
                  bus.routeName,
                  bus.origin,
                  bus.destination
                );
                const badge = getSeverityBadge(bus);
                const isMutedVehicle =
                  isUnverifiedVehicleCategory(bus.verificationCategory) ||
                  bus.verificationCategory === "parked" ||
                  bus.verificationCategory === "out_of_service" ||
                  bus.isOutOfService ||
                  bus.isParked;

                return (
                  <button
                    key={bus.id}
                    type="button"
                    onClick={() => {
                      pinBus(bus);
                      setSelectedBusId(bus.id);
                      router.push(`/bus/${encodeURIComponent(bus.id)}`);
                    }}
                    className="flex min-h-[80px] w-full flex-col gap-2 rounded-card border border-line bg-surface p-3 text-left shadow-card transition-colors hover:bg-subtle/60"
                  >
                    <div className="flex w-full items-start justify-between gap-2.5">
                      <div className="flex min-w-0 items-start gap-2.5">
                        <span
                          className={`inline-flex min-h-8 min-w-[56px] max-w-[136px] shrink-0 items-center justify-center rounded-chip px-2 py-1 text-center font-bold leading-[1.15] tabular-nums ${
                            isMutedVehicle
                              ? "border border-line bg-subtle text-muted"
                              : "bg-brand text-white"
                          } ${
                            routeLabel.length > 8
                              ? "text-[11px]"
                              : routeLabel.length > 5
                                ? "text-[12px]"
                                : "text-[13px]"
                          }`}
                        >
                          <span className="break-words whitespace-normal">
                            {routeLabel}
                          </span>
                        </span>
                        <div className="min-w-0">
                          <div className="max-h-[38px] overflow-hidden break-words text-[14px] font-semibold leading-[19px] text-ink">
                            {title}
                          </div>
                          <div className="truncate text-[12px] text-muted">
                            {plateLabel} · {formatStopName(bus.corridor)}
                          </div>
                        </div>
                      </div>
                      <span
                        className={`shrink-0 rounded-pill border px-2 py-0.5 text-[11px] font-semibold ${badge.bg} ${badge.text}`}
                      >
                        {badge.label}
                      </span>
                    </div>

                    <div className="flex w-full items-center justify-between text-[12px] text-muted tabular-nums">
                      <span className="inline-flex items-center gap-1 truncate">
                        {bus.verificationCategory === "out_of_service" ||
                        bus.isOutOfService ||
                        bus.serviceStatus === "not_in_service" ? (
                          <span className="truncate">
                            Out of service · trip data not updated
                          </span>
                        ) : bus.verificationCategory === "parked" ||
                          bus.isParked ||
                          bus.serviceStatus === "parked" ? (
                          <span className="truncate">
                            {bus.activeReason || "Parked / not moving"}
                          </span>
                        ) : isUnverifiedVehicleCategory(bus.verificationCategory) ? (
                          <span className="truncate">
                            Unverified ·{" "}
                            {bus.verificationCategory === "unknown_identity"
                              ? "Unknown identity (no trip, route, or plate)"
                              : bus.activeReason ||
                                `${Math.round(bus.speedKmh)} km/h`}
                          </span>
                        ) : bus.nextStop?.trim() ? (
                          <>
                            <MapPin className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate">
                              Next: {formatStopName(bus.nextStop)}
                            </span>
                          </>
                        ) : (
                          <span className="truncate">Scheduled in service</span>
                        )}
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-ink">
                        <Clock className="h-3.5 w-3.5 text-muted" />
                        <span>
                          {bus.verificationCategory !== "scheduled_in_service" ||
                          bus.etaMinutes === null
                            ? "—"
                            : bus.etaMinutes <= 0
                              ? "Arriving"
                              : `${Math.round(bus.etaMinutes)} min`}
                        </span>
                        <ChevronRight className="h-3.5 w-3.5 text-muted" />
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function FavoritesTabView() {
  const router = useRouter();
  const { buses, favorites, toggleFavorite, setSelectedBusId, pinBus } =
    useTransit();

  const favoriteBuses = useMemo(
    () => buses.filter((b) => favorites.includes(b.id)),
    [buses, favorites]
  );

  return (
    <div className="thin-scrollbar flex-1 overflow-y-auto px-4 py-4">
      <div className="mb-3">
        <h2 className="text-[16px] font-bold text-ink">Saved Routes</h2>
        <p className="text-[12px] text-muted">
          Quick access to your daily TGSRTC buses
        </p>
      </div>

      {favoriteBuses.length === 0 ? (
        <div className="rounded-card border border-line bg-surface p-6 text-center shadow-card">
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-subtle text-muted">
            <Heart className="h-5 w-5" />
          </div>
          <p className="text-[14px] font-semibold text-ink">
            No saved buses right now
          </p>
          <p className="mt-1 text-[12px] text-muted">
            Open any live bus and tap the heart icon to save it here for
            one-tap tracking.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {favoriteBuses.map((bus) => (
            <div key={bus.id} className="relative">
              <BusCard
                bus={bus}
                onClick={() => {
                  pinBus(bus);
                  setSelectedBusId(bus.id);
                  router.push(`/bus/${encodeURIComponent(bus.id)}`);
                }}
              />
              <button
                type="button"
                onClick={() => toggleFavorite(bus.id)}
                title="Remove from saved"
                aria-label={`Remove route ${bus.routeNumber} from saved`}
                className="group absolute right-1.5 top-1.5 flex h-11 w-11 items-center justify-center rounded-full text-brand transition-colors"
              >
                <span className="flex h-9 w-9 items-center justify-center rounded-full bg-subtle transition-colors group-hover:bg-brand-tint">
                  <Heart className="h-4 w-4 fill-current" />
                </span>
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface SettingsTabViewProps {
  onOpenNotifications?: () => void;
  onOpenReport?: () => void;
}

export function SettingsTabView({
  onOpenNotifications,
  onOpenReport,
}: SettingsTabViewProps = {}) {
  const {
    buses,
    settings,
    updateSettings,
    theme,
    setTheme,
    reports,
    notifiedBusIds,
    pipelineCounts,
    lastFetchStatus,
    lastClientError,
    lastFetchAt,
    retryLiveFeed,
    loadingLiveFeed,
    selectedBusId,
    fleetMedianPingIntervalSec,
    getBusById,
  } = useTransit();

  const [health, setHealth] = useState<BackendHealth | null>(null);
  const [refreshingStatus, setRefreshingStatus] = useState(false);
  const [manualInspectBusId, setManualInspectBusId] = useState<string>("");
  const [hydratedInspectedBus, setHydratedInspectedBus] =
    useState<BusTelemetry | null>(null);
  const latencyVersion = useSyncExternalStore(
    subscribeLatencyStore,
    getLatencyStoreVersion,
    () => 0
  );

  const baseInspectedBus = useMemo(() => {
    if (manualInspectBusId) {
      const found = getBusById(manualInspectBusId);
      if (found) return found;
    }
    if (selectedBusId) {
      const found = getBusById(selectedBusId);
      if (found) return found;
    }
    return buses[0] ?? null;
  }, [manualInspectBusId, selectedBusId, getBusById, buses]);

  // Hydrate full bus details (`rawFeedEntity`, `routePath`, `stops`) on demand for the inspector
  useEffect(() => {
    if (!baseInspectedBus?.id) {
      setHydratedInspectedBus(null);
      return;
    }
    if (baseInspectedBus.diagnostics?.rawFeedEntity) {
      setHydratedInspectedBus(baseInspectedBus);
      return;
    }
    let cancelled = false;
    void fetchBusDetailsWithOutcome(baseInspectedBus.id).then((outcome) => {
      if (cancelled) return;
      if (outcome.kind === "telemetry") {
        setHydratedInspectedBus(outcome.bus);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [baseInspectedBus]);

  const inspectedBus =
    hydratedInspectedBus && hydratedInspectedBus.id === baseInspectedBus?.id
      ? hydratedInspectedBus
      : baseInspectedBus;

  const inspectedLatencyRows = useMemo(() => {
    void latencyVersion;
    if (!inspectedBus?.id) return [];
    return getVehicleLatencyRecords(inspectedBus.id);
  }, [inspectedBus?.id, latencyVersion]);

  const loadHealth = useCallback(async () => {
    const h = await fetchHealth();
    setHealth(h);
  }, []);

  useEffect(() => {
    void loadHealth();
  }, [loadHealth]);

  const handleRefreshDataStatus = async () => {
    setRefreshingStatus(true);
    try {
      await Promise.all([retryLiveFeed(), loadHealth()]);
    } finally {
      setRefreshingStatus(false);
    }
  };

  const uiCategoryCounts = useMemo(() => {
    let city = 0;
    let pushpak = 0;
    let intercity = 0;
    for (const b of buses) {
      // Strictly count ONLY verified Scheduled (exact trip + route match) buses
      const isVerified = b.verificationCategory
        ? b.verificationCategory === "scheduled_in_service"
        : !b.isOutOfService &&
          b.serviceStatus !== "not_in_service" &&
          !b.isParked &&
          b.serviceStatus !== "parked";
      if (!isVerified) continue;
      const cat = classifyTransitCategory(b);
      if (cat === "pushpak") pushpak += 1;
      else if (cat === "intercity") intercity += 1;
      else city += 1;
    }
    return { city, pushpak, intercity };
  }, [buses]);

  const formattedFetchTime = useMemo(() => {
    if (!lastFetchAt) return null;
    try {
      return new Intl.DateTimeFormat("en-IN", {
        timeZone: "Asia/Kolkata",
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
        hour12: true,
      }).format(new Date(lastFetchAt));
    } catch {
      return null;
    }
  }, [lastFetchAt]);

  const alertCount = reports.length + notifiedBusIds.length;
  const catCounts = health?.category_counts ?? health?.funnel?.categoryCounts ?? null;
  const livePollingDiag = useSyncExternalStore(
    subscribeLivePollingDiagnostics,
    getLivePollingDiagnosticsSnapshot,
    getLivePollingDiagnosticsSnapshot
  );
  const now1sMs = useSharedNow1s();
  const livePollingViewLabel =
    livePollingDiag.activeView === "live_bus"
      ? "Live bus"
      : livePollingDiag.activeView === "route"
        ? "Route"
        : livePollingDiag.activeView === "scheduled"
          ? "Scheduled"
          : "Nearby";
  const lastCheckedSec =
    livePollingDiag.lastSuccessAtMs !== null
      ? Math.max(0, Math.floor((now1sMs - livePollingDiag.lastSuccessAtMs) / 1000))
      : null;

  return (
    <div className="thin-scrollbar flex-1 overflow-y-auto px-4 py-4">
      <div className="mb-4">
        <h2 className="text-[16px] font-bold text-ink">
          Profile &amp; Settings
        </h2>
        <p className="text-[12px] text-muted">
          Theme, alerts, voice language, and live telemetry
        </p>
      </div>

      <div className="space-y-2.5">
        {/* Data status card */}
        <div className="rounded-card border border-line bg-surface p-3.5 shadow-card">
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Database className="h-4 w-4 text-brand" />
              <h3 className="text-[14px] font-semibold text-ink">
                Data status
              </h3>
            </div>
            <button
              type="button"
              onClick={() => void handleRefreshDataStatus()}
              disabled={refreshingStatus || loadingLiveFeed}
              className="inline-flex min-h-[30px] items-center gap-1 rounded-chip border border-line bg-subtle px-2.5 text-[11px] font-semibold text-ink transition-colors hover:bg-canvas disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3 w-3 ${
                  refreshingStatus || loadingLiveFeed ? "animate-spin" : ""
                }`}
              />
              <span>Refresh</span>
            </button>
          </div>

          {/* Live polling diagnostics panel (open view, timer, interval, backoff, visibility, last 10 fetches) */}
          <div
            data-testid="live-polling-panel"
            className="mb-3 rounded-card border border-line bg-canvas p-2.5 text-[11px] tabular-nums"
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-[12px] font-semibold text-ink">
                Live polling
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded-pill border px-2 py-0.5 text-[10px] font-semibold ${
                  livePollingDiag.timerRunning
                    ? "border-live/30 bg-live/10 text-live"
                    : "border-line bg-subtle text-muted"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    livePollingDiag.timerRunning ? "bg-live" : "bg-muted"
                  }`}
                />
                <span>
                  {livePollingDiag.timerRunning ? "Timer running" : "Timer stopped"}
                </span>
              </span>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted">Open view</span>
                <span className="truncate font-semibold text-ink">
                  {livePollingViewLabel} · {livePollingDiag.activeTargetLabel}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted">Poll interval / backoff</span>
                <span className="font-mono font-semibold text-ink">
                  {Math.round(livePollingDiag.intervalMs / 1000)}s /{" "}
                  {Math.round(livePollingDiag.backoffDelayMs / 1000)}s backoff
                  {livePollingDiag.consecutiveErrors > 0
                    ? ` (${livePollingDiag.consecutiveErrors} err)`
                    : ""}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted">document.visibilityState</span>
                <span className="font-mono font-semibold text-ink">
                  {livePollingDiag.visibilityState}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted">Feed checked</span>
                <span className="font-mono font-semibold text-ink">
                  {lastCheckedSec !== null ? `${lastCheckedSec}s ago` : "—"}
                </span>
              </div>
            </div>

            <div className="mt-2">
              <div className="mb-1 text-[10px] font-semibold text-muted">
                Last {livePollingDiag.last10Fetches.length} client fetches (max 10)
              </div>
              {livePollingDiag.last10Fetches.length === 0 ? (
                <p className="text-[10px] text-muted">
                  Waiting for first poll…
                </p>
              ) : (
                <div className="thin-scrollbar max-h-44 overflow-x-auto overflow-y-auto rounded border border-line bg-surface">
                  <table className="w-full min-w-[380px] border-collapse text-left font-mono text-[10px] tabular-nums">
                    <thead className="sticky top-0 bg-subtle text-muted">
                      <tr className="border-b border-line">
                        <th className="px-1.5 py-1 font-semibold">Time (IST)</th>
                        <th className="px-1.5 py-1 font-semibold">HTTP</th>
                        <th className="px-1.5 py-1 font-semibold">Newest ping</th>
                        <th className="px-1.5 py-1 font-semibold">Decision / Rule</th>
                      </tr>
                    </thead>
                    <tbody>
                      {livePollingDiag.last10Fetches.map((f) => (
                        <tr
                          key={f.id}
                          className="border-b border-line/50 last:border-b-0"
                        >
                          <td className="px-1.5 py-1 text-ink whitespace-nowrap">
                            {f.fetchedAtIST}
                          </td>
                          <td className="px-1.5 py-1 text-ink whitespace-nowrap">
                            {f.httpStatus ?? "ERR"}
                          </td>
                          <td className="px-1.5 py-1 text-ink whitespace-nowrap">
                            {f.newestPingIST ?? "—"} ({f.busCountForScope})
                          </td>
                          <td
                            className={`px-1.5 py-1 whitespace-nowrap ${
                              f.accepted
                                ? "font-semibold text-live"
                                : "font-semibold text-heavy"
                            }`}
                            title={f.discardReason ?? undefined}
                          >
                            {f.accepted
                              ? "Accepted"
                              : `Discarded: ${f.discardReason ?? "rejected"}`}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>

          <div className="space-y-1.5 text-[12px] tabular-nums">
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted">Buses in feed (raw)</span>
              <span className="font-semibold text-ink">
                {pipelineCounts?.rawFeed ?? health?.raw_vehicle_count ?? "—"}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted">After Hyderabad filter</span>
              <span className="font-semibold text-ink">
                {pipelineCounts?.afterHyderabad ??
                  health?.hyderabad_vehicle_count ??
                  "—"}
              </span>
            </div>

            {/* Strictly separated Hyderabad vehicle classifications */}
            <div className="space-y-1 border-t border-line pt-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-live">
                  Scheduled (exact trip + route)
                </span>
                <span className="font-bold text-ink">
                  {catCounts?.scheduledInService ??
                    pipelineCounts?.scheduledInService ??
                    health?.scheduled_in_service_buses ??
                    "—"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted">Moving GPS-only (hidden by default)</span>
                <span className="font-semibold text-ink">
                  {catCounts?.movingGpsOnly ??
                    pipelineCounts?.movingGpsOnly ??
                    health?.moving_gps_only_buses ??
                    "—"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted">Parked</span>
                <span className="font-semibold text-ink">
                  {catCounts?.parked ??
                    pipelineCounts?.parked ??
                    health?.parked_buses ??
                    "—"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted">
                  Unknown identity (no trip/route/plate/label)
                </span>
                <span className="font-semibold text-ink">
                  {catCounts?.unknownIdentity ??
                    pipelineCounts?.unknownIdentity ??
                    health?.unknown_identity_buses ??
                    "—"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted">Unverified (GPS-only)</span>
                <span className="font-semibold text-ink">
                  {catCounts?.unverified ??
                    pipelineCounts?.unverified ??
                    health?.unverified_buses ??
                    "—"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted">Out of service</span>
                <span className="font-semibold text-ink">
                  {catCounts?.outOfService ??
                    pipelineCounts?.outOfService ??
                    health?.out_of_service_buses ??
                    "—"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 border-t border-line/60 pt-1">
                <span className="text-muted">
                  Hysteresis-retained (separate)
                </span>
                <span className="font-semibold text-ink">
                  {health?.hysteresis_retained_buses ??
                    health?.funnel?.hysteresisRetained ??
                    pipelineCounts?.hysteresisRetained ??
                    0}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted">
                  Direction switched / suppressed
                </span>
                <span className="font-semibold text-ink">
                  {health?.direction_switched_buses ??
                    health?.funnel?.directionSwitchedCount ??
                    0}{" "}
                  /{" "}
                  {health?.direction_suppressed_buses ??
                    health?.funnel?.directionSuppressedCount ??
                    0}
                </span>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-line pt-1.5">
              <span className="text-muted">
                Tabs (City / Airport / Intercity · Scheduled)
              </span>
              <span className="font-semibold text-ink">
                {uiCategoryCounts.city} / {uiCategoryCounts.pushpak} /{" "}
                {uiCategoryCounts.intercity}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted">After radius (40 km) / response</span>
              <span className="font-semibold text-ink">
                {pipelineCounts?.afterRadius ?? "—"} /{" "}
                {pipelineCounts?.finalResponse ?? buses.length}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted">Fleet median ping interval</span>
              <span className="font-semibold text-ink">
                {health?.fleet_median_ping_interval_sec ??
                  fleetMedianPingIntervalSec}
                s
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted">Static GTFS loaded</span>
              <span className="font-semibold text-ink">
                {health ? (health.gtfs_static_loaded ? "Yes (build-time)" : "No") : "—"}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted">GTFS data build date</span>
              <span className="font-mono font-semibold text-ink">
                {health?.gtfs_built_at
                  ? new Date(health.gtfs_built_at).toLocaleString("en-IN", {
                      day: "2-digit",
                      month: "short",
                      year: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                      hour12: true,
                    })
                  : "—"}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted">Static GTFS (routes / stops / shapes)</span>
              <span className="font-mono font-semibold text-ink">
                {health?.gtfs_routes_loaded !== undefined
                  ? `${health.gtfs_routes_loaded.toLocaleString()} / ${(health.gtfs_stops_loaded ?? 0).toLocaleString()} / ${(health.gtfs_shapes_loaded ?? 0).toLocaleString()}`
                  : "—"}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted">Instance / ping store</span>
              <span className="font-mono font-semibold text-ink">
                {health?.instance_id ?? "—"} ·{" "}
                {health?.persistence_mode === "shared_kv_redis"
                  ? "Shared KV"
                  : "Single instance"}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted">Server ping history size</span>
              <span className="font-semibold text-ink">
                {health?.ping_history_size ?? "—"} buses
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 border-t border-line pt-1.5">
              <span className="text-muted">Last client fetch</span>
              <span className="truncate font-semibold text-ink">
                {lastFetchStatus}
                {formattedFetchTime ? ` · ${formattedFetchTime}` : ""}
              </span>
            </div>
            <div className="flex items-start justify-between gap-2">
              <span className="shrink-0 text-muted">Last client error</span>
              <span
                className={`text-right font-medium break-words ${
                  lastClientError ? "text-heavy" : "text-muted"
                }`}
              >
                {lastClientError || "None"}
              </span>
            </div>
          </div>

          {/* GPS-Only Breakdown Table (Ping age, Speed, 10m Displacement, Depot Clusters) */}
          {health?.funnel?.gpsOnlyBreakdown && (
            <div className="mt-3 border-t border-line pt-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-[12px] font-semibold text-ink">
                  GPS-only breakdown
                </span>
                <span className="text-[10px] text-muted tabular-nums">
                  Moving: {health.funnel.gpsOnlyBreakdown.movingOnly.total} · All GPS-only:{" "}
                  {health.funnel.gpsOnlyBreakdown.allGpsOnly.total}
                </span>
              </div>

              <div className="overflow-x-auto rounded-card border border-line bg-canvas">
                <table className="w-full border-collapse text-left font-mono text-[10px] tabular-nums">
                  <thead className="bg-subtle text-muted">
                    <tr className="border-b border-line">
                      <th className="px-2 py-1.5 font-semibold">Metric / Bucket</th>
                      <th className="px-2 py-1.5 text-right font-semibold">
                        Moving (GPS)
                      </th>
                      <th className="px-2 py-1.5 text-right font-semibold">
                        All GPS-only
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="border-b border-line/50 bg-subtle/40 text-muted">
                      <td colSpan={3} className="px-2 py-1 font-sans font-semibold">
                        Last ping age
                      </td>
                    </tr>
                    {[
                      ["< 2 min", "under2m"],
                      ["2–5 min", "twoTo5m"],
                      ["5–10 min", "fiveTo10m"],
                      ["10–15 min", "tenTo15m"],
                      ["15+ min", "over15m"],
                    ].map(([label, key]) => (
                      <tr key={key} className="border-b border-line/40">
                        <td className="px-2 py-1 text-ink">{label}</td>
                        <td className="px-2 py-1 text-right font-semibold text-live">
                          {
                            health.funnel!.gpsOnlyBreakdown.movingOnly.pingAge[
                              key as keyof typeof health.funnel.gpsOnlyBreakdown.movingOnly.pingAge
                            ]
                          }
                        </td>
                        <td className="px-2 py-1 text-right text-ink">
                          {
                            health.funnel!.gpsOnlyBreakdown.allGpsOnly.pingAge[
                              key as keyof typeof health.funnel.gpsOnlyBreakdown.allGpsOnly.pingAge
                            ]
                          }
                        </td>
                      </tr>
                    ))}

                    <tr className="border-b border-line/50 bg-subtle/40 text-muted">
                      <td colSpan={3} className="px-2 py-1 font-sans font-semibold">
                        Current speed (km/h)
                      </td>
                    </tr>
                    {[
                      ["0 km/h", "zero"],
                      ["1–5 km/h", "oneTo5"],
                      ["5–20 km/h", "fiveTo20"],
                      ["20+ km/h", "over20"],
                    ].map(([label, key]) => (
                      <tr key={key} className="border-b border-line/40">
                        <td className="px-2 py-1 text-ink">{label}</td>
                        <td className="px-2 py-1 text-right font-semibold text-live">
                          {
                            health.funnel!.gpsOnlyBreakdown.movingOnly.speedKmh[
                              key as keyof typeof health.funnel.gpsOnlyBreakdown.movingOnly.speedKmh
                            ]
                          }
                        </td>
                        <td className="px-2 py-1 text-right text-ink">
                          {
                            health.funnel!.gpsOnlyBreakdown.allGpsOnly.speedKmh[
                              key as keyof typeof health.funnel.gpsOnlyBreakdown.allGpsOnly.speedKmh
                            ]
                          }
                        </td>
                      </tr>
                    ))}

                    <tr className="border-b border-line/50 bg-subtle/40 text-muted">
                      <td colSpan={3} className="px-2 py-1 font-sans font-semibold">
                        Displacement over last 10 min
                      </td>
                    </tr>
                    {[
                      ["< 50 m", "under50m"],
                      ["50–100 m", "fiftyTo100m"],
                      ["100–300 m", "hundredTo300m"],
                      ["300+ m", "over300m"],
                    ].map(([label, key]) => (
                      <tr key={key} className="border-b border-line/40">
                        <td className="px-2 py-1 text-ink">{label}</td>
                        <td className="px-2 py-1 text-right font-semibold text-live">
                          {
                            health.funnel!.gpsOnlyBreakdown.movingOnly.displacement10m[
                              key as keyof typeof health.funnel.gpsOnlyBreakdown.movingOnly.displacement10m
                            ]
                          }
                        </td>
                        <td className="px-2 py-1 text-right text-ink">
                          {
                            health.funnel!.gpsOnlyBreakdown.allGpsOnly.displacement10m[
                              key as keyof typeof health.funnel.gpsOnlyBreakdown.allGpsOnly.displacement10m
                            ]
                          }
                        </td>
                      </tr>
                    ))}

                    <tr className="bg-subtle/40">
                      <td className="px-2 py-1.5 font-sans font-semibold text-ink">
                        Within 150m of ≥5 stationary (depot)
                      </td>
                      <td className="px-2 py-1.5 text-right font-semibold text-live">
                        {health.funnel.gpsOnlyBreakdown.movingOnly.inStationaryCluster}
                      </td>
                      <td className="px-2 py-1.5 text-right font-semibold text-delay">
                        {health.funnel.gpsOnlyBreakdown.allGpsOnly.inStationaryCluster}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>

              {/* 10 Random GPS-Only Buses Sample */}
              {health.funnel.gpsOnlySamples &&
                health.funnel.gpsOnlySamples.length > 0 && (
                  <div className="mt-2.5">
                    <div className="mb-1 text-[11px] font-semibold text-ink">
                      10 random GPS-only buses (verified &amp; held)
                    </div>
                    <div className="thin-scrollbar max-h-56 overflow-x-auto overflow-y-auto rounded-card border border-line bg-canvas">
                      <table className="w-full min-w-[420px] border-collapse text-left font-mono text-[10px] tabular-nums">
                        <thead className="sticky top-0 bg-subtle text-muted">
                          <tr className="border-b border-line">
                            <th className="px-2 py-1 font-semibold">Vehicle</th>
                            <th className="px-2 py-1 font-semibold">Age</th>
                            <th className="px-2 py-1 font-semibold">Spd</th>
                            <th className="px-2 py-1 font-semibold">10m Disp</th>
                            <th className="px-2 py-1 font-semibold">Status / Reason</th>
                          </tr>
                        </thead>
                        <tbody>
                          {health.funnel.gpsOnlySamples.map((s) => (
                            <tr
                              key={s.vehicleId}
                              className="border-b border-line/50 last:border-b-0"
                            >
                              <td className="px-2 py-1 font-semibold text-ink whitespace-nowrap">
                                {s.vehicleId}
                              </td>
                              <td className="px-2 py-1 text-muted whitespace-nowrap">
                                {formatPingAgeCompact(s.pingAgeSec)}
                              </td>
                              <td className="px-2 py-1 text-ink whitespace-nowrap">
                                {Math.round(s.speedKmh)}
                              </td>
                              <td className="px-2 py-1 text-ink whitespace-nowrap">
                                {s.displacement10mMeters !== null
                                  ? `${Math.round(s.displacement10mMeters)}m`
                                  : "n/a"}
                              </td>
                              <td className="px-2 py-1 text-ink">
                                <span
                                  className={
                                    s.category === "moving_gps_only"
                                      ? "font-semibold text-live"
                                      : s.category === "parked"
                                        ? "font-semibold text-muted"
                                        : "font-semibold text-delay"
                                  }
                                >
                                  {s.category === "moving_gps_only"
                                    ? "Moving"
                                    : s.category === "parked"
                                      ? "Parked"
                                      : "Unverified"}
                                </span>
                                <span className="text-muted"> · {s.reason}</span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

              {/* 10 Sample "Unknown identity" Vehicles Table (raw vehicle_positions.pb fields) */}
              <div className="mt-3 border-t border-line pt-2.5">
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-ink">
                    10 sample &ldquo;Unknown identity&rdquo; vehicles (raw fields)
                  </span>
                  <span className="text-[10px] text-muted tabular-nums">
                    Total: {catCounts?.unknownIdentity ?? health?.unknown_identity_buses ?? 0}
                  </span>
                </div>
                {health.funnel.unknownIdentitySamples &&
                health.funnel.unknownIdentitySamples.length > 0 ? (
                  <div className="thin-scrollbar max-h-56 overflow-x-auto overflow-y-auto rounded-card border border-line bg-canvas">
                    <table className="w-full min-w-[520px] border-collapse text-left font-mono text-[10px] tabular-nums">
                      <thead className="sticky top-0 bg-subtle text-muted">
                        <tr className="border-b border-line">
                          <th className="px-2 py-1 font-semibold">vehicle.id</th>
                          <th className="px-2 py-1 font-semibold">label</th>
                          <th className="px-2 py-1 font-semibold">plate</th>
                          <th className="px-2 py-1 font-semibold">trip / route</th>
                          <th className="px-2 py-1 font-semibold">position</th>
                          <th className="px-2 py-1 font-semibold">speed</th>
                          <th className="px-2 py-1 font-semibold">timestamp</th>
                        </tr>
                      </thead>
                      <tbody>
                        {health.funnel.unknownIdentitySamples.slice(0, 10).map((u, idx) => (
                          <tr
                            key={`${u.vehicleId ?? "null"}-${idx}`}
                            className="border-b border-line/50 last:border-b-0"
                          >
                            <td className="px-2 py-1 font-semibold text-ink whitespace-nowrap">
                              {u.vehicleId ?? "—"}
                            </td>
                            <td className="px-2 py-1 text-muted whitespace-nowrap">
                              {u.vehicleLabel ?? "—"}
                            </td>
                            <td className="px-2 py-1 text-muted whitespace-nowrap">
                              {u.licensePlate ?? "—"}
                            </td>
                            <td className="px-2 py-1 text-muted whitespace-nowrap">
                              {u.tripId ?? "—"} / {u.routeId ?? "—"}
                            </td>
                            <td className="px-2 py-1 text-ink whitespace-nowrap">
                              {u.lat.toFixed(4)}, {u.lng.toFixed(4)}
                            </td>
                            <td className="px-2 py-1 text-ink whitespace-nowrap">
                              {u.speedMps !== null ? `${u.speedMps}m/s` : `${u.speedKmh}km/h`}
                            </td>
                            <td className="px-2 py-1 text-muted whitespace-nowrap">
                              {u.timestampIST ?? u.timestampUnix ?? "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="rounded-card border border-line bg-canvas px-2.5 py-2 text-[11px] text-muted">
                    0 vehicles with unknown identity (no trip, no route, and no license_plate or label) in current Hyderabad feed.
                  </p>
                )}
              </div>
            </div>
          )}

          {/* Active Filter Funnel & Failing Bus Samples */}
          {health?.funnel && (
            <div className="mt-3 border-t border-line pt-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-[12px] font-semibold text-ink">
                  Hyderabad filter diagnostics ({health.funnel.afterHyderabad})
                </span>
              </div>

              <div className="space-y-1 rounded-card border border-line bg-canvas p-2.5 text-[11px] tabular-nums">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted">No trip_id in vehicle_positions</span>
                  <span className="font-semibold text-ink">{health.funnel.noTripIdInVp}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted">trip_id missing in trip_updates</span>
                  <span className="font-semibold text-ink">{health.funnel.tripIdMissingInTu}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted">No static GTFS trip match</span>
                  <span className="font-semibold text-ink">{health.funnel.noStaticTripMatch}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted">In stationary cluster (≥5 within 150m)</span>
                  <span className="font-semibold text-ink">
                    {health.funnel.inStationaryClusterCount}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted">Ping older than threshold</span>
                  <span className="font-semibold text-ink">{health.funnel.pingOlderThanThreshold}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted">Out of service / trip ended</span>
                  <span className="font-semibold text-ink">{health.funnel.outOfServiceEnded}</span>
                </div>
              </div>
            </div>
          )}

          {/* Last 20 Server Polls Table */}
          {health?.poll_logs && health.poll_logs.length > 0 && (
            <div className="mt-3 border-t border-line pt-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-[12px] font-semibold text-ink">
                  Last {health.poll_logs.length} server polls
                </span>
                <span className="text-[10px] text-muted">
                  Sch/Mov/Unv = Scheduled/Moving/Unverified
                </span>
              </div>
              <div className="thin-scrollbar max-h-56 overflow-x-auto overflow-y-auto rounded-card border border-line bg-canvas">
                <table className="w-full min-w-[460px] border-collapse text-left font-mono text-[10px] tabular-nums">
                  <thead className="sticky top-0 bg-subtle text-muted">
                    <tr className="border-b border-line">
                      <th className="px-2 py-1.5 font-semibold"># / IST</th>
                      <th className="px-2 py-1.5 font-semibold">VP (HTTP·KB·N·ms)</th>
                      <th className="px-2 py-1.5 font-semibold">TU (HTTP·KB·N·ms)</th>
                      <th className="px-2 py-1.5 font-semibold">Inst/Hist</th>
                      <th className="px-2 py-1.5 font-semibold">Sch/Mov/Unv</th>
                      <th className="px-2 py-1.5 font-semibold">State</th>
                    </tr>
                  </thead>
                  <tbody>
                    {health.poll_logs.map((poll) => (
                      <tr
                        key={`${poll.pollSeq}-${poll.timestampIso}`}
                        className="border-b border-line/60 last:border-b-0"
                      >
                        <td className="px-2 py-1 text-ink whitespace-nowrap">
                          #{poll.pollSeq} {poll.timestampIST}
                        </td>
                        <td className="px-2 py-1 text-ink whitespace-nowrap">
                          {poll.vehiclePositions.httpStatus ?? "ERR"}·
                          {formatBytesKB(poll.vehiclePositions.bytes)}·
                          {poll.vehiclePositions.entityCount}·
                          {poll.vehiclePositions.durationMs}ms·
                          {poll.vehiclePositions.fromCache ? "C" : "L"}
                        </td>
                        <td className="px-2 py-1 text-ink whitespace-nowrap">
                          {poll.tripUpdates.httpStatus ?? "ERR"}·
                          {formatBytesKB(poll.tripUpdates.bytes)}·
                          {poll.tripUpdates.entityCount}·
                          {poll.tripUpdates.durationMs}ms·
                          {poll.tripUpdates.fromCache ? "C" : "L"}
                        </td>
                        <td className="px-2 py-1 text-muted whitespace-nowrap">
                          {poll.instanceId.slice(-4)}/{poll.pingHistorySize}
                        </td>
                        <td className="px-2 py-1 font-semibold text-ink whitespace-nowrap">
                          {poll.funnel.scheduledInService}/{poll.funnel.movingGpsOnly}/
                          {poll.funnel.unverified}
                        </td>
                        <td
                          className={`px-2 py-1 font-semibold whitespace-nowrap ${
                            !poll.accepted
                              ? "text-heavy"
                              : poll.staleServed
                                ? "text-delay"
                                : "text-live"
                          }`}
                          title={poll.rejectionReason ?? undefined}
                        >
                          {!poll.accepted
                            ? "REJECT"
                            : poll.staleServed
                              ? "STALE"
                              : "OK"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Selected Bus GTFS-RT & Matching Diagnostics */}
          <div className="mt-3 border-t border-line pt-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-[12px] font-semibold text-ink">
                Selected bus diagnostics
              </span>
              {buses.length > 0 && (
                <select
                  aria-label="Inspect bus diagnostics"
                  value={inspectedBus?.id ?? ""}
                  onChange={(e) => setManualInspectBusId(e.target.value)}
                  className="max-w-[175px] rounded-chip border border-line bg-subtle px-2 py-1 text-[11px] font-medium text-ink focus:border-brand focus:outline-none"
                >
                  {buses.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.routeNumber || "BUS"} · {b.id}
                      {b.id === selectedBusId ? " (Selected)" : ""}
                    </option>
                  ))}
                </select>
              )}
            </div>

            {!inspectedBus ? (
              <p className="text-[11px] text-muted">
                Select a bus on the map or list to inspect raw GTFS-RT fields and ping history.
              </p>
            ) : (
              (() => {
                const d = inspectedBus.diagnostics;
                const raw = d?.rawFeedEntity;
                const pings = d?.lastPings ?? [];
                const speedHistory = pings.map((p) => `${Math.round(p.speedKmh)}`);
                const fmtRaw = (val: string | number | null | undefined) =>
                  val === null || val === undefined || val === "" ? "(empty)" : String(val);
                return (
                  <div className="space-y-1 rounded-card border border-line bg-canvas p-2.5 text-[11px] tabular-nums">
                    {/* Raw feed entity section (exact fields from vehicle_positions.pb) */}
                    <div className="mb-1.5 rounded border border-line bg-surface p-2">
                      <div className="mb-1.5 flex items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold text-ink">
                          Raw feed entity (vehicle_positions.pb)
                        </span>
                        <span className="rounded-pill border border-line bg-subtle px-1.5 py-0.5 text-[10px] font-semibold text-muted">
                          {inspectedBus.verificationCategory ?? "unknown"}
                        </span>
                      </div>
                      <div className="space-y-0.5 font-mono text-[10px]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted">vehicle.id</span>
                          <span className="font-semibold text-ink">
                            {fmtRaw(raw?.vehicleId ?? d?.vehicleId ?? inspectedBus.id)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted">vehicle.label</span>
                          <span className="text-ink">
                            {fmtRaw(raw?.vehicleLabel)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted">vehicle.license_plate</span>
                          <span className="text-ink">
                            {fmtRaw(raw?.licensePlate)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted">trip.trip_id</span>
                          <span className="text-ink">
                            {fmtRaw(raw?.tripId ?? d?.tripId ?? inspectedBus.tripId)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted">trip.route_id</span>
                          <span className="text-ink">
                            {fmtRaw(raw?.routeId ?? d?.routeId ?? inspectedBus.routeId)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted">trip.start_time</span>
                          <span className="text-ink">
                            {fmtRaw(raw?.startTime ?? d?.startTime)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted">trip.start_date</span>
                          <span className="text-ink">
                            {fmtRaw(raw?.startDate ?? d?.startDate)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted">position</span>
                          <span className="text-ink">
                            {(raw?.latitude ?? inspectedBus.lat).toFixed(5)},{" "}
                            {(raw?.longitude ?? inspectedBus.lng).toFixed(5)}
                            {raw?.bearing != null ? ` (${raw.bearing}°)` : ""}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted">speed</span>
                          <span className="text-ink">
                            {raw?.speedMps != null ? `${raw.speedMps} m/s · ` : ""}
                            {Math.round(raw?.speedKmh ?? inspectedBus.speedKmh)} km/h
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted">timestamp</span>
                          <span className="text-ink">
                            {raw?.timestampUnix != null
                              ? `${raw.timestampUnix}${raw.timestampIST ? ` (${raw.timestampIST})` : ""}`
                              : inspectedBus.gpsUpdatedAt
                                ? `${inspectedBus.gpsUpdatedAt} (${formatPingTimeIST(inspectedBus.gpsUpdatedAt)})`
                                : "(empty)"}
                          </span>
                        </div>
                        <div className="mt-1 border-t border-line pt-1 font-sans">
                          <div className="flex items-start justify-between gap-2">
                            <span className="shrink-0 text-muted">Displayed name</span>
                            <span className="text-right font-mono font-semibold text-ink">
                              {raw?.displayedName ??
                                inspectedBus.displayedName ??
                                inspectedBus.routeNumber}
                            </span>
                          </div>
                          <div className="flex items-start justify-between gap-2">
                            <span className="shrink-0 text-muted">Why</span>
                            <span className="text-right text-ink">
                              {raw?.displayedNameSource ??
                                inspectedBus.displayedNameSource ??
                                "Resolved from vehicle/route metadata"}
                            </span>
                          </div>
                          <div className="flex items-start justify-between gap-2">
                            <span className="shrink-0 text-muted">Plate shown</span>
                            <span className="text-right font-mono text-ink">
                              {raw?.plateDisplay ??
                                inspectedBus.plateDisplay ??
                                (inspectedBus.vehiclePlate || NO_PLATE_REPORTED)}{" "}
                              <span className="font-sans text-muted">
                                ({raw?.plateSource ?? inspectedBus.plateSource ?? "none"})
                              </span>
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted">Static trip match</span>
                      <span className="font-semibold text-ink">
                        {d?.tripMatchMethod ?? inspectedBus.tripMatchMethod ?? "unmatched"}
                      </span>
                    </div>
                    <div className="flex items-start justify-between gap-2">
                      <span className="shrink-0 text-muted">Trip window (IST)</span>
                      <span className="text-right text-ink">
                        {d?.matchedTripFirstStopTime && d?.matchedTripLastStopTime
                          ? `${d.matchedTripFirstStopTime}–${d.matchedTripLastStopTime} (${
                              d.matchedTripFirstStopIST ?? "—"
                            }–${d.matchedTripLastStopIST ?? "—"})`
                          : "None"}
                      </span>
                    </div>
                    <div className="flex items-start justify-between gap-2">
                      <span className="shrink-0 text-muted">Status / rule</span>
                      <span className="text-right font-medium text-ink">
                        {inspectedBus.serviceStatus ?? "live"}
                        {d?.plausibilityReason ? ` · ${d.plausibilityReason}` : ""}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted">Raw RT delay</span>
                      <span className="text-ink">
                        {d?.rawDelayMins != null ? `${d.rawDelayMins} min` : "—"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted">Ping median (bus / fleet)</span>
                      <span className="text-ink">
                        {d?.busMedianPingIntervalSec != null
                          ? `${d.busMedianPingIntervalSec}s`
                          : "n/a"}{" "}
                        / {d?.fleetMedianPingIntervalSec ?? fleetMedianPingIntervalSec}s
                        {d?.liveThresholdSec != null
                          ? ` (LIVE < ${Math.round(d.liveThresholdSec)}s)`
                          : ""}
                      </span>
                    </div>
                    <div className="flex items-start justify-between gap-2">
                      <span className="shrink-0 text-muted">10m motion</span>
                      <span className="text-right text-ink">
                        disp {d?.displacementMeters10m != null ? `${d.displacementMeters10m}m` : "—"} ·
                        shape {d?.routeProgressMeters10m != null ? `${d.routeProgressMeters10m}m` : "—"} ·
                        0km/h×{d?.zeroSpeedStreak ?? 0}
                      </span>
                    </div>
                    <div className="flex items-start justify-between gap-2">
                      <span className="shrink-0 text-muted">Speed history (km/h)</span>
                      <span className="text-right font-mono text-ink">
                        {speedHistory.length > 0 ? speedHistory.join(", ") : "—"}
                      </span>
                    </div>
                    <div className="border-t border-line pt-1.5">
                      <div className="mb-1 text-muted">
                        Last {pings.length} pings (IST · lat, lng · km/h)
                      </div>
                      {pings.length === 0 ? (
                        <div className="text-muted">No ping history yet</div>
                      ) : (
                        <div className="max-h-28 space-y-0.5 overflow-y-auto font-mono text-[10px] text-ink">
                          {pings.slice(-10).map((p, idx) => (
                            <div
                              key={`${p.tsUnix}-${idx}`}
                              className="flex items-center justify-between gap-2"
                            >
                              <span>{formatPingTimeIST(p.tsUnix)}</span>
                              <span className="truncate text-muted">
                                {p.lat.toFixed(4)},{p.lng.toFixed(4)}
                              </span>
                              <span>{Math.round(p.speedKmh)} km/h</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Latency table (last 10 pings): feed->server, server->client, client->map, total */}
                    <div className="border-t border-line pt-2">
                      <div className="mb-1.5 flex items-center justify-between gap-2">
                        <span className="font-semibold text-ink">
                          Latency (last {inspectedLatencyRows.length} pings, sec)
                        </span>
                        <span className="text-[10px] text-muted">
                          feed→srv · srv→cli · cli→map · total
                        </span>
                      </div>
                      {inspectedLatencyRows.length === 0 ? (
                        <div className="text-muted">
                          Waiting for ping telemetry…
                        </div>
                      ) : (
                        <div className="thin-scrollbar max-h-40 overflow-x-auto overflow-y-auto rounded border border-line bg-surface">
                          <table className="w-full border-collapse text-left font-mono text-[10px] tabular-nums">
                            <thead className="sticky top-0 bg-subtle text-muted">
                              <tr className="border-b border-line">
                                <th className="px-1.5 py-1 font-semibold">Ping IST</th>
                                <th className="px-1.5 py-1 text-right font-semibold">Feed→Srv</th>
                                <th className="px-1.5 py-1 text-right font-semibold">Srv→Cli</th>
                                <th className="px-1.5 py-1 text-right font-semibold">Cli→Map</th>
                                <th className="px-1.5 py-1 text-right font-semibold">Total</th>
                              </tr>
                            </thead>
                            <tbody>
                              {inspectedLatencyRows
                                .slice(-10)
                                .reverse()
                                .map((row) => (
                                  <tr
                                    key={row.pingTsMs}
                                    className="border-b border-line/60 last:border-b-0"
                                  >
                                    <td className="px-1.5 py-1 text-ink whitespace-nowrap">
                                      {formatPingTimeIST(Math.round(row.pingTsMs / 1000))}
                                    </td>
                                    <td className="px-1.5 py-1 text-right text-ink">
                                      {row.feedToServerSec !== null
                                        ? `${row.feedToServerSec.toFixed(1)}s`
                                        : "—"}
                                    </td>
                                    <td
                                      className={`px-1.5 py-1 text-right ${
                                        row.serverToClientSec !== null &&
                                        row.serverToClientSec > 15
                                          ? "font-semibold text-heavy"
                                          : "text-ink"
                                      }`}
                                    >
                                      {row.serverToClientSec !== null
                                        ? `${row.serverToClientSec.toFixed(1)}s`
                                        : "—"}
                                    </td>
                                    <td className="px-1.5 py-1 text-right text-ink">
                                      {row.clientToMapSec !== null
                                        ? `${row.clientToMapSec.toFixed(2)}s`
                                        : "—"}
                                    </td>
                                    <td className="px-1.5 py-1 text-right font-semibold text-ink">
                                      {row.totalSec !== null
                                        ? `${row.totalSec.toFixed(1)}s`
                                        : "—"}
                                    </td>
                                  </tr>
                                ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()
            )}
          </div>
        </div>
        {/* Notifications & Alerts (moved out of top header) */}
        {onOpenNotifications && (
          <button
            type="button"
            onClick={onOpenNotifications}
            className="flex min-h-[60px] w-full items-center justify-between gap-3 rounded-card border border-line bg-surface p-3.5 text-left shadow-card transition-colors hover:bg-subtle/60"
          >
            <div className="flex items-center gap-3">
              <Bell className="h-5 w-5 text-brand" />
              <div>
                <div className="text-[14px] font-semibold text-ink">
                  Notifications &amp; Bus Alerts
                </div>
                <div className="text-[12px] text-muted">
                  5-min arrival alerts and crowd reports
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {alertCount > 0 && (
                <span className="inline-flex h-6 min-w-[24px] items-center justify-center rounded-pill bg-brand px-2 text-[11px] font-bold text-white tabular-nums">
                  {alertCount}
                </span>
              )}
              <ChevronRight className="h-4 w-4 text-muted" />
            </div>
          </button>
        )}

        {/* Report Issue (moved out of crowded map overlay) */}
        {onOpenReport && (
          <button
            type="button"
            onClick={onOpenReport}
            className="flex min-h-[60px] w-full items-center justify-between gap-3 rounded-card border border-line bg-surface p-3.5 text-left shadow-card transition-colors hover:bg-subtle/60"
          >
            <div className="flex items-center gap-3">
              <AlertTriangle className="h-5 w-5 text-delay" />
              <div>
                <div className="text-[14px] font-semibold text-ink">
                  Report Bus Issue
                </div>
                <div className="text-[12px] text-muted">
                  Share crowding, delay, or breakdown updates
                </div>
              </div>
            </div>
            <ChevronRight className="h-4 w-4 text-muted" />
          </button>
        )}

        {/* Appearance / Theme */}
        <div className="flex min-h-[64px] items-center justify-between gap-3 rounded-card border border-line bg-surface p-3.5 shadow-card">
          <div className="flex items-center gap-3">
            {theme === "dark" ? (
              <Moon className="h-5 w-5 text-brand" />
            ) : (
              <Sun className="h-5 w-5 text-brand" />
            )}
            <div>
              <div className="text-[14px] font-semibold text-ink">Appearance</div>
              <div className="text-[12px] text-muted">
                Light and Dark map theme
              </div>
            </div>
          </div>
          <div className="inline-flex rounded-card border border-line bg-subtle p-1">
            <button
              type="button"
              onClick={() => setTheme("light")}
              className={`min-h-[36px] rounded-lg px-3 text-[12px] font-semibold transition-colors ${
                theme === "light"
                  ? "bg-surface text-ink shadow-card"
                  : "text-muted hover:text-ink"
              }`}
            >
              Light
            </button>
            <button
              type="button"
              onClick={() => setTheme("dark")}
              className={`min-h-[36px] rounded-lg px-3 text-[12px] font-semibold transition-colors ${
                theme === "dark"
                  ? "bg-surface text-ink shadow-card"
                  : "text-muted hover:text-ink"
              }`}
            >
              Dark
            </button>
          </div>
        </div>

        {/* Live Telemetry */}
        <div className="flex min-h-[64px] items-center justify-between gap-3 rounded-card border border-line bg-surface p-3.5 shadow-card">
          <div className="flex items-center gap-3">
            <Radio className="h-5 w-5 text-live" />
            <div>
              <div className="text-[14px] font-semibold text-ink">
                Live GPS Updates
              </div>
              <div className="text-[12px] text-muted">
                Stream real-time TGSRTC positions every 3 seconds
              </div>
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.liveUpdatesEnabled}
            aria-label="Toggle live GPS updates"
            onClick={() =>
              updateSettings({
                liveUpdatesEnabled: !settings.liveUpdatesEnabled,
              })
            }
            className={`relative h-7 w-12 shrink-0 rounded-full transition-colors ${
              settings.liveUpdatesEnabled
                ? "bg-brand"
                : "border border-line bg-subtle"
            }`}
          >
            <span
              className={`block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                settings.liveUpdatesEnabled ? "translate-x-6" : "translate-x-1"
              }`}
            />
          </button>
        </div>

        {/* Spoken Voice Reply */}
        <div className="flex min-h-[64px] items-center justify-between gap-3 rounded-card border border-line bg-surface p-3.5 shadow-card">
          <div className="flex items-center gap-3">
            <Volume2 className="h-5 w-5 text-brand" />
            <div>
              <div className="text-[14px] font-semibold text-ink">
                Spoken Voice Replies
              </div>
              <div className="text-[12px] text-muted">
                Read ETA answers aloud during voice search
              </div>
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.voiceAudioReply}
            aria-label="Toggle spoken voice replies"
            onClick={() =>
              updateSettings({ voiceAudioReply: !settings.voiceAudioReply })
            }
            className={`relative h-7 w-12 shrink-0 rounded-full transition-colors ${
              settings.voiceAudioReply
                ? "bg-brand"
                : "border border-line bg-subtle"
            }`}
          >
            <span
              className={`block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                settings.voiceAudioReply ? "translate-x-6" : "translate-x-1"
              }`}
            />
          </button>
        </div>

        {/* Default Voice Language */}
        <div className="rounded-card border border-line bg-surface p-3.5 shadow-card">
          <div className="mb-2.5 text-[14px] font-semibold text-ink">
            Voice Language
          </div>
          <div className="grid grid-cols-3 gap-2">
            {(["EN", "TE", "HI"] as VoiceLanguage[]).map((lang) => (
              <button
                key={lang}
                type="button"
                onClick={() => updateSettings({ defaultLanguage: lang })}
                className={`min-h-[44px] rounded-card border px-2 text-[13px] font-semibold transition-colors ${
                  settings.defaultLanguage === lang
                    ? "border-brand bg-brand-tint text-brand"
                    : "border-line bg-subtle text-muted hover:text-ink"
                }`}
              >
                {lang === "EN"
                  ? "English"
                  : lang === "TE"
                  ? "తెలుగు"
                  : "हिन्दी"}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
