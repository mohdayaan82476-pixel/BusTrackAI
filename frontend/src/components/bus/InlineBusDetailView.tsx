"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowUp,
  BellRing,
  CalendarClock,
  Check,
  Clock,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { useTransit } from "@/context/TransitContext";
import {
  fetchBusDetailsWithOutcome,
  fetchBusStopsTimeline,
  fetchRouteSchedule,
} from "@/lib/api";
import {
  computeTelemetryAgeSec,
  createInitialLifecycleState,
  logSelectedBusSignal,
  reduceBusLifecycle,
  saveCachedPingHistory,
  type BusTrackerLifecycleState,
} from "@/lib/busLifecycle";
import { requestNotificationPermission } from "@/lib/alerts";
import { formatRouteTitle, formatStopName } from "@/lib/formatTransit";
import { LiveRouteTimeline } from "@/components/bus/LiveRouteTimeline";
import { FeedCheckedFooter } from "@/components/home/FeedCheckedFooter";
import { BusCard } from "@/components/home/BusCard";
import { useSharedNow1s } from "@/lib/liveClock";
import { formatTickingAge, recordClientReceivedBuses } from "@/lib/liveLatency";
import {
  busMatchesRouteKey,
  extractBusPingTimestampMs,
  isWaitingForNextGpsUpdate,
} from "@/lib/livePolling";
import {
  isUnverifiedVehicleCategory,
  NO_PLATE_REPORTED,
} from "@/lib/transitPlausibility";
import {
  BusStopsTimelineResponse,
  BusTelemetry,
  RouteScheduleResponse,
} from "@/types/transit";

interface InlineBusDetailViewProps {
  mode: "live" | "scheduled";
  busId?: string;
  routeIdOrNumber?: string;
  onBack: () => void;
  onSelectBus?: (bus: BusTelemetry) => void;
  onRoutePathReady?: (bus: BusTelemetry) => void;
}

export function InlineBusDetailView({
  mode,
  busId,
  routeIdOrNumber,
  onBack,
  onSelectBus,
  onRoutePathReady,
}: InlineBusDetailViewProps) {
  const {
    buses,
    getBusById,
    upsertBusesInFleet,
    notifiedBusIds,
    toggleNotifyBus,
    lastFetchAtMs,
    isUpdatingFeed,
    feedError,
    showUnverified,
    checkForUpdatesNow,
  } = useTransit();

  // Keep latest helpers in refs so shared fleet updates never tear down effects
  const getBusByIdRef = useRef(getBusById);
  getBusByIdRef.current = getBusById;
  const upsertRef = useRef(upsertBusesInFleet);
  upsertRef.current = upsertBusesInFleet;

  const [lifecycle, setLifecycle] = useState<BusTrackerLifecycleState>(() =>
    createInitialLifecycleState(busId ? getBusById(busId) ?? null : null)
  );
  const nowTickMs = useSharedNow1s();
  const [timeline, setTimeline] = useState<BusStopsTimelineResponse | null>(null);
  const [timelineLoading, setTimelineLoading] = useState(true);
  const [timelineError, setTimelineError] = useState(false);
  const [schedRoute, setSchedRoute] = useState<RouteScheduleResponse | null>(
    null
  );
  const [nextBusModalList, setNextBusModalList] = useState<string[] | null>(
    null
  );

  // Single scroll container + offscreen state for "Jump to next stop"
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const jumpToNextStopRef = useRef<() => void>(() => {});
  const [nextStopOffscreen, setNextStopOffscreen] = useState(false);

  const handleNextStopOffscreenChange = useCallback(
    (offscreen: boolean, jumpFn: () => void) => {
      jumpToNextStopRef.current = jumpFn;
      setNextStopOffscreen(offscreen);
    },
    []
  );

  // Reset state strictly when mode or selected busId changes
  useEffect(() => {
    if (mode !== "live" || !busId) return;
    const seed = getBusByIdRef.current(busId) ?? null;
    const initial = createInitialLifecycleState(seed, Date.now());
    if (seed) {
      saveCachedPingHistory(seed.id, initial.pingTimestampsMs);
    }
    setLifecycle(initial);
    setTimeline(null);
    setTimelineLoading(true);
    setTimelineError(false);
    setNextBusModalList(null);
    setNextStopOffscreen(false);

    // One-time bootstrap fetch ONLY if this bus isn't already in the shared live fleet;
    // ongoing 10s refreshes are driven by TransitContext's single stable poll scheduler.
    if (!seed) {
      let active = true;
      void fetchBusDetailsWithOutcome(busId).then((outcome) => {
        if (!active) return;
        const pollNowMs = Date.now();
        if (outcome.kind === "telemetry") {
          recordClientReceivedBuses([outcome.bus], pollNowMs);
          upsertRef.current([outcome.bus]);
        }
        setLifecycle((prev) => {
          const next = reduceBusLifecycle(prev, { ...outcome, nowMs: pollNowMs });
          if (outcome.kind === "telemetry") {
            saveCachedPingHistory(outcome.bus.id, next.pingTimestampsMs);
            logSelectedBusSignal(outcome.bus, next, pollNowMs);
          }
          return next;
        });
      });
      return () => {
        active = false;
      };
    }
  }, [mode, busId]);

  // Synchronize live bus detail directly from the shared live fleet (updated every 10s)
  const sharedBus = useMemo(() => {
    if (mode !== "live" || !busId) return null;
    return buses.find((b) => b.id === busId) ?? null;
  }, [mode, busId, buses]);

  useEffect(() => {
    if (mode !== "live" || !busId || !sharedBus) return;
    const nowMs = Date.now();
    setLifecycle((prev) => {
      const next = reduceBusLifecycle(prev, {
        kind: "telemetry",
        bus: sharedBus,
        nowMs,
      });
      saveCachedPingHistory(sharedBus.id, next.pingTimestampsMs);
      logSelectedBusSignal(sharedBus, next, nowMs);
      return next;
    });
  }, [mode, busId, sharedBus, lastFetchAtMs]);

  // Live buses on the open route, filtered directly from the shared live fleet (auto-updates every 10s)
  const liveBusesOnRoute = useMemo(() => {
    if (mode !== "scheduled") return [];
    const keys = [routeIdOrNumber, schedRoute?.routeNumber, schedRoute?.routeId]
      .filter((k): k is string => Boolean(k && k.trim()))
      .map((k) => k.trim());
    if (keys.length === 0) return [];
    return buses.filter((b) => {
      if (isUnverifiedVehicleCategory(b.verificationCategory) && !showUnverified) {
        return false;
      }
      return keys.some((k) => busMatchesRouteKey(b, k));
    });
  }, [
    mode,
    buses,
    routeIdOrNumber,
    schedRoute?.routeNumber,
    schedRoute?.routeId,
    showUnverified,
  ]);

  // Fetch scheduled route metadata (stops, geometry, departures) when opening a route
  const onRoutePathReadyRef = useRef(onRoutePathReady);
  onRoutePathReadyRef.current = onRoutePathReady;

  useEffect(() => {
    if (mode !== "scheduled" || !routeIdOrNumber) return;
    let active = true;
    setTimelineLoading(true);
    void fetchRouteSchedule(routeIdOrNumber).then((res) => {
      if (!active) return;
      setSchedRoute(res);
      setTimelineLoading(false);
      if (res && onRoutePathReadyRef.current) {
        onRoutePathReadyRef.current({
          id: `sched-${res.routeNumber}`,
          routeNumber: res.routeNumber,
          routeName: res.routeName,
          origin: res.origin,
          destination: res.destination,
          corridor: "TGSRTC Scheduled",
          lat: res.stops[0]?.lat ?? 17.385,
          lng: res.stops[0]?.lng ?? 78.4867,
          bearing: 0,
          speedKmh: 0,
          distanceKm: 0,
          etaMinutes: null,
          delayMinutes: 0,
          statusLabel: "Scheduled",
          severity: "on_time",
          nextStop: res.stops[0]?.name ?? res.origin,
          occupancy: "Moderate",
          vehiclePlate: "",
          routePath: res.path,
          stops: res.stops,
          pathProgress: 0,
          updatedAt: new Date().toISOString(),
        });
      }
    });
    return () => {
      active = false;
    };
  }, [mode, routeIdOrNumber]);

  const latestBusRef = useRef<BusTelemetry | null>(lifecycle.bus);
  latestBusRef.current = lifecycle.bus;

  const loadStopsTimeline = useCallback(async () => {
    if (!busId) return;
    setTimelineLoading(true);
    setTimelineError(false);
    const res = await fetchBusStopsTimeline(
      busId,
      latestBusRef.current ?? undefined
    );
    if (res) {
      setTimeline(res);
      setTimelineError(false);
    } else {
      setTimelineError(true);
    }
    setTimelineLoading(false);
  }, [busId]);

  // Refresh stop timeline on open and whenever a genuinely new telemetry ping timestamp arrives
  const lastPingTsMs = lifecycle.lastKnownTimestampMs;
  useEffect(() => {
    if (mode !== "live" || !busId) return;
    let active = true;
    void fetchBusStopsTimeline(busId, latestBusRef.current ?? undefined).then(
      (res) => {
        if (!active) return;
        if (res) {
          setTimeline(res);
          setTimelineError(res.stops.length === 0);
        } else {
          setTimelineError(true);
        }
        setTimelineLoading(false);
      }
    );
    return () => {
      active = false;
    };
  }, [mode, busId, lastPingTsMs]);

  if (mode === "scheduled") {
    const title = schedRoute
      ? formatRouteTitle(
          schedRoute.routeName,
          schedRoute.origin,
          schedRoute.destination
        ).title
      : routeIdOrNumber ?? "Route";
    const routeBadge = schedRoute?.routeNumber || routeIdOrNumber || "Route";

    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface">
        <div className="flex shrink-0 items-center justify-between border-b border-line px-4 py-2.5">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-chip px-1.5 text-[13px] font-semibold text-ink hover:bg-subtle"
          >
            <ArrowLeft className="h-4 w-4" />
            <span>Back to list</span>
          </button>
          {liveBusesOnRoute.length > 0 ? (
            <span className="inline-flex items-center gap-1.5 rounded-pill border border-live/30 bg-live/10 px-2.5 py-0.5 text-[11px] font-semibold text-live tabular-nums">
              <span className="live-dot-pulse h-1.5 w-1.5 rounded-full bg-live" />
              <span>
                {liveBusesOnRoute.length}{" "}
                {liveBusesOnRoute.length === 1 ? "live bus" : "live buses"}
              </span>
            </span>
          ) : (
            <span className="rounded-pill border border-line bg-subtle px-2.5 py-0.5 text-[11px] font-semibold text-muted">
              Scheduled
            </span>
          )}
        </div>

        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="thin-scrollbar min-h-0 flex-1 space-y-3 overflow-y-auto p-4"
        >
          {/* Route header */}
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <div
                className={`inline-flex min-h-7 min-w-[48px] max-w-[152px] shrink-0 items-center justify-center rounded-chip bg-brand px-2 py-1 text-center font-bold leading-[1.15] text-white tabular-nums ${
                  routeBadge.length > 8 ? "text-[11px]" : "text-[13px]"
                }`}
              >
                <span className="break-words whitespace-normal">{routeBadge}</span>
              </div>
              {isUpdatingFeed && (
                <span className="text-[11px] text-muted">Refreshing live feed…</span>
              )}
            </div>
            <h2 className="line-clamp-2 text-[15px] font-semibold leading-snug text-ink">
              {title}
            </h2>
            {schedRoute?.firstBusTime && schedRoute?.lastBusTime && (
              <p className="text-[12px] text-muted tabular-nums">
                Service hours: {schedRoute.firstBusTime} – {schedRoute.lastBusTime}
              </p>
            )}
          </div>

          {/* Live buses currently on this route (auto-refreshes every 10s from shared live fleet) */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[12px] font-semibold text-ink">
                Live buses on Route {routeBadge}
              </p>
              <span className="text-[11px] text-muted tabular-nums">
                Auto-refresh · 10s
              </span>
            </div>

            {liveBusesOnRoute.length > 0 ? (
              <div className="space-y-2">
                {liveBusesOnRoute.map((liveBus) => (
                  <BusCard
                    key={`route-live-${liveBus.id}`}
                    bus={liveBus}
                    lastFetchAtMs={lastFetchAtMs}
                    feedError={feedError}
                    onClick={() => onSelectBus?.(liveBus)}
                  />
                ))}
              </div>
            ) : (
              <div className="rounded-card border border-line bg-canvas p-3 text-[12px] text-muted">
                No verified live buses are broadcasting on Route {routeBadge} right now. Checking the TGSRTC feed every 10s.
              </div>
            )}
          </div>

          {timelineLoading ? (
            <div className="flex items-center gap-2 py-4 text-[13px] text-muted">
              <Loader2 className="h-4 w-4 animate-spin text-brand" />
              <span>Loading GTFS schedule &amp; stops...</span>
            </div>
          ) : !schedRoute ? (
            <div className="rounded-card border border-line bg-canvas p-4 text-center">
              <p className="text-[13px] font-semibold text-ink">
                Schedule details unavailable
              </p>
            </div>
          ) : (
            <>
              {schedRoute.upcomingDeparturesIST.length > 0 && (
                <div className="rounded-card border border-line bg-canvas p-3">
                  <p className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold text-ink">
                    <CalendarClock className="h-3.5 w-3.5 text-brand" />
                    <span>Upcoming departures (IST)</span>
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {schedRoute.upcomingDeparturesIST.map((dep) => (
                      <span
                        key={dep}
                        className="rounded-chip border border-line bg-surface px-2.5 py-1 text-[12px] font-semibold text-ink tabular-nums"
                      >
                        {dep}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              <div className="space-y-2 pt-1">
                <p className="text-[12px] font-semibold text-ink">
                  Route stops ({schedRoute.stops.length})
                </p>
                {schedRoute.stops.map((st, idx) => (
                  <div
                    key={`${st.id}-${idx}`}
                    className="flex items-center justify-between gap-2 text-[12px]"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="h-2 w-2 shrink-0 rounded-full bg-brand" />
                      <span className="truncate font-medium text-ink">
                        {formatStopName(st.name)}
                      </span>
                    </div>
                    <span className="shrink-0 text-muted tabular-nums">
                      +{st.etaMinutes ?? idx * 2}m
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        <FeedCheckedFooter
          lastFetchAtMs={lastFetchAtMs}
          isUpdatingFeed={isUpdatingFeed}
        />
      </div>
    );
  }

  const bus = lifecycle.bus ?? sharedBus;
  const phase = lifecycle.phase;

  if (!bus) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface">
        <div className="flex shrink-0 items-center border-b border-line px-4 py-2.5">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-chip px-1.5 text-[13px] font-semibold text-ink hover:bg-subtle"
          >
            <ArrowLeft className="h-4 w-4" />
            <span>Back to list</span>
          </button>
        </div>
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
          <Loader2 className="h-5 w-5 animate-spin text-brand" />
          <p className="text-[13px] text-muted">Loading vehicle telemetry...</p>
        </div>
        <FeedCheckedFooter
          lastFetchAtMs={lastFetchAtMs}
          isUpdatingFeed={isUpdatingFeed}
        />
      </div>
    );
  }

  const { title } = formatRouteTitle(bus.routeName, bus.origin, bus.destination);
  const pingTsMs =
    lifecycle.lastKnownTimestampMs > 0
      ? lifecycle.lastKnownTimestampMs
      : extractBusPingTimestampMs(bus) ?? 0;
  const ageSec =
    pingTsMs > 0
      ? computeTelemetryAgeSec(pingTsMs, nowTickMs)
      : lifecycle.lastComputedAgeSec;
  const waitingForNextGps =
    phase !== "NOT_IN_SERVICE" &&
    phase !== "PARKED" &&
    isWaitingForNextGpsUpdate({
      lastFeedCheckedAtMs: lastFetchAtMs,
      busPingTsMs: pingTsMs || null,
      nowMs: nowTickMs,
      hasFeedError: feedError,
    });
  const isAlertSet = notifiedBusIds.includes(bus.id);
  const isUnmatched = bus.tripMatchMethod === "unmatched";
  const isUnverifiedVehicle = isUnverifiedVehicleCategory(
    bus.verificationCategory
  );
  const isExactTripMatch =
    !isUnverifiedVehicle &&
    (bus.tripMatchMethod === "exact_trip_id" ||
      bus.tripMatchMethod === "exact_trip_id_start_time");
  const isScheduledNotLiveGps =
    isExactTripMatch &&
    (phase === "SIGNAL_LOST" ||
      phase === "NOT_IN_SERVICE" ||
      ageSec >= (bus.liveThresholdSec ?? 300));
  const nearestStopLabel =
    bus.nearestStopName &&
    typeof bus.nearestStopDistanceM === "number" &&
    bus.nearestStopDistanceM <= 300
      ? formatStopName(bus.nearestStopName)
      : null;
  const displayName =
    (
      bus.displayedName ||
      bus.routeNumber ||
      bus.vehiclePlate ||
      (bus.id ? `ID ${bus.id}` : "ID")
    ).trim() || "ID";
  const plateLabel =
    bus.plateDisplay?.trim() || bus.vehiclePlate?.trim() || NO_PLATE_REPORTED;
  const showNextStop =
    phase !== "NOT_IN_SERVICE" &&
    phase !== "PARKED" &&
    !isUnverifiedVehicle &&
    !isUnmatched &&
    !isScheduledNotLiveGps &&
    Boolean(bus.nextStop?.trim());
  const cleanNextStop = showNextStop ? formatStopName(bus.nextStop) : "";
  const showEndsTime =
    !isUnverifiedVehicle &&
    !isUnmatched &&
    Boolean(bus.scheduledEndIST);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface">
      {/* Pinned Header: Back + Route chip & single Status chip + 2-line title + Plate + Next/Ends row */}
      <header className="shrink-0 border-b border-line bg-surface px-4 pt-2 pb-3">
        <div className="mb-2 flex items-center">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-[32px] -ml-1.5 items-center gap-1.5 rounded-chip px-1.5 text-[13px] font-semibold text-ink hover:bg-subtle"
          >
            <ArrowLeft className="h-4 w-4" />
            <span>Back to list</span>
          </button>
        </div>

        {/* Route chip + Single compact Status chip */}
        <div className="flex flex-wrap items-center gap-2">
          <div
            className={`inline-flex min-h-7 min-w-[48px] max-w-[152px] shrink-0 items-center justify-center rounded-chip px-2 py-1 text-center font-bold leading-[1.15] tabular-nums ${
              displayName.length > 8 ? "text-[11px]" : "text-[13px]"
            } ${
              phase === "NOT_IN_SERVICE" || phase === "PARKED" || isUnverifiedVehicle
                ? "border border-line bg-subtle text-muted"
                : "bg-brand text-white"
            }`}
          >
            <span className="break-words whitespace-normal">{displayName}</span>
          </div>

          {phase === "NOT_IN_SERVICE" ? (
            <span className="inline-flex shrink-0 items-center rounded-pill border border-line bg-subtle px-2.5 py-0.5 text-[11px] font-semibold text-muted">
              Out of service
            </span>
          ) : phase === "PARKED" ? (
            <span className="inline-flex shrink-0 items-center rounded-pill border border-line bg-subtle px-2.5 py-0.5 text-[11px] font-semibold text-muted">
              Parked
            </span>
          ) : isUnverifiedVehicle ? (
            <span className="inline-flex shrink-0 items-center rounded-pill border border-line bg-subtle px-2.5 py-0.5 text-[11px] font-semibold text-muted">
              Unverified
            </span>
          ) : phase === "SIGNAL_LOST" ? (
            <span className="inline-flex shrink-0 items-center rounded-pill border border-delay/40 bg-delay/10 px-2.5 py-0.5 text-[11px] font-semibold text-delay tabular-nums">
              Signal lost · {formatTickingAge(ageSec)}
            </span>
          ) : (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-pill border border-live/30 bg-live/10 px-2.5 py-0.5 text-[11px] font-semibold text-live">
              <span className="live-dot-pulse h-1.5 w-1.5 rounded-full bg-live" />
              <span>Scheduled in service</span>
            </span>
          )}
          <span className="ml-auto inline-flex flex-wrap items-center justify-end gap-0.5 text-[11px] text-muted tabular-nums">
            <span className="num-tick break-words">
              Updated {formatTickingAge(ageSec)}
            </span>
            <button
              type="button"
              onClick={() => void checkForUpdatesNow()}
              aria-label="Check for updates"
              title="Check for updates"
              className="group -my-2.5 -mr-2 inline-flex h-11 w-11 items-center justify-center rounded-full text-muted transition-colors hover:text-ink"
            >
              <span className="inline-flex h-6 w-6 items-center justify-center rounded-full border border-line bg-canvas transition-colors group-hover:bg-subtle">
                <RefreshCw
                  className={`h-3 w-3 ${isUpdatingFeed ? "animate-spin" : ""}`}
                />
              </span>
            </button>
          </span>
        </div>

        {nearestStopLabel && (
          <p className="mt-1 text-[11px] text-muted">
            Last seen near {nearestStopLabel}
          </p>
        )}

        {/* Route title (max 2 lines) */}
        <h2 className="mt-2 line-clamp-2 text-[15px] font-semibold leading-snug text-ink">
          {title}
        </h2>

        {/* Authentic vehicle plate (license_plate -> label -> No plate reported) */}
        <div className="mt-1 flex items-center justify-between gap-2 text-[12px] text-muted tabular-nums">
          <span className="truncate">
            Plate:{" "}
            <span
              className={
                plateLabel === NO_PLATE_REPORTED
                  ? "text-muted"
                  : "font-mono font-semibold text-ink"
              }
            >
              {plateLabel}
            </span>
          </span>
          <span className="shrink-0 font-mono text-[11px] text-muted">
            ID {bus.id}
          </span>
        </div>

        {/* Next stop + Ends time (hidden when unmatched, unverified, parked, or not in service) */}
        {(showNextStop || showEndsTime) && (
          <div className="mt-1 flex items-center justify-between gap-2 text-[12px] text-muted tabular-nums">
            <span className="min-w-0 truncate">
              {showNextStop ? `Next: ${cleanNextStop}` : ""}
            </span>
            {showEndsTime && (
              <span className="shrink-0">Ends {bus.scheduledEndIST}</span>
            )}
          </div>
        )}

        {/* Single calm status line */}
        {isScheduledNotLiveGps && (
          <p className="mt-0.5 text-[11px] font-medium text-muted">
            Scheduled · not live GPS
          </p>
        )}
        {phase === "PARKED" && (
          <p className="mt-0.5 text-[11px] text-muted">
            Parked / not moving · ETAs unavailable
          </p>
        )}
        {isUnverifiedVehicle && phase !== "PARKED" && phase !== "NOT_IN_SERVICE" && (
          <p className="mt-0.5 text-[11px] text-muted tabular-nums">
            {bus.verificationCategory === "unknown_identity"
              ? "Unknown identity · no trip, route, plate, or label"
              : `Unverified · timetable unavailable · ${Math.round(bus.speedKmh)} km/h`}
          </p>
        )}
        {waitingForNextGps && (
          <p className="mt-1 text-[11px] font-medium text-muted">
            Waiting for the next GPS update from TGSRTC
          </p>
        )}
      </header>

      {/* Single Scroll Container + floating Jump to next stop button */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <div
          ref={scrollContainerRef}
          onPointerDown={(e) => e.stopPropagation()}
          className="thin-scrollbar min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-4"
        >
          {phase === "NOT_IN_SERVICE" && (
            <div className="mb-3 rounded-card border border-line bg-subtle p-3.5 text-ink">
              <p className="text-[13px] font-semibold text-muted">
                Not in service · trip data not updated
              </p>
              <button
                type="button"
                onClick={() => {
                  void fetchRouteSchedule(bus.routeId || bus.routeNumber).then(
                    (sched) => {
                      setNextBusModalList(sched?.upcomingDeparturesIST ?? []);
                    }
                  );
                }}
                className="mt-2.5 inline-flex min-h-[40px] items-center gap-1.5 rounded-chip border border-line bg-surface px-3 py-1.5 text-[12px] font-semibold text-ink shadow-card hover:bg-canvas"
              >
                <Clock className="h-3.5 w-3.5 text-brand" />
                <span>Find next bus on this route</span>
              </button>
              {nextBusModalList && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {nextBusModalList.length > 0 ? (
                    nextBusModalList.map((dep) => (
                      <span
                        key={dep}
                        className="rounded-chip border border-line bg-surface px-2 py-0.5 text-[11px] font-semibold tabular-nums"
                      >
                        {dep}
                      </span>
                    ))
                  ) : (
                    <span className="text-[11px] text-muted">
                      No remaining scheduled departures today.
                    </span>
                  )}
                </div>
              )}
            </div>
          )}

          {timelineError && (!timeline || timeline.stops.length === 0) ? (
            <div className="rounded-card border border-line bg-canvas p-4 text-center">
              <p className="text-[13px] font-semibold text-ink">
                Stops unavailable
              </p>
              <button
                type="button"
                onClick={() => void loadStopsTimeline()}
                className="mt-2 inline-flex min-h-[44px] items-center gap-1.5 rounded-chip border border-line bg-surface px-4 text-[12px] font-semibold text-ink hover:bg-subtle"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Retry</span>
              </button>
            </div>
          ) : (
            <LiveRouteTimeline
              timeline={
                timeline
                  ? {
                      ...timeline,
                      status:
                        phase === "NOT_IN_SERVICE"
                          ? "not_in_service"
                          : phase === "SIGNAL_LOST"
                            ? "signal_lost"
                            : phase === "PARKED"
                              ? "parked"
                              : timeline.status,
                      isOutOfService:
                        phase === "NOT_IN_SERVICE" || timeline.isOutOfService,
                      isParked: phase === "PARKED" || timeline.isParked,
                    }
                  : null
              }
              bus={bus}
              loading={timelineLoading}
              onRetry={() => void loadStopsTimeline()}
              scrollContainerRef={scrollContainerRef}
              onNextStopOffscreenChange={handleNextStopOffscreenChange}
            />
          )}
        </div>

        {/* Shown ONLY when the next stop is scrolled off-screen */}
        {nextStopOffscreen && phase !== "NOT_IN_SERVICE" && phase !== "PARKED" && (
          <button
            type="button"
            onClick={() => jumpToNextStopRef.current()}
            className="absolute bottom-3 left-1/2 z-20 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-pill border border-line bg-surface px-3.5 py-1.5 text-[12px] font-semibold text-ink shadow-float transition-colors hover:bg-subtle"
          >
            <ArrowUp className="h-3.5 w-3.5 text-brand" />
            <span>Jump to next stop</span>
          </button>
        )}
      </div>

      {/* Pinned 48px Notify CTA — shown only for LIVE verified buses with a real ETA */}
      {phase === "LIVE" && !isUnverifiedVehicle && bus.etaMinutes !== null && (
        <div className="shrink-0 border-t border-line bg-surface p-4">
          <button
            type="button"
            onClick={async () => {
              const added = toggleNotifyBus(bus.id);
              if (added) await requestNotificationPermission();
            }}
            className={`flex h-12 w-full items-center justify-center gap-2 rounded-card text-[14px] font-semibold transition-colors ${
              isAlertSet
                ? "border border-line bg-subtle text-ink"
                : "bg-brand text-white hover:bg-brand-hover"
            }`}
          >
            {isAlertSet ? (
              <>
                <Check className="h-4 w-4" />
                <span>Alert set. Cancel</span>
              </>
            ) : (
              <>
                <BellRing className="h-4 w-4" />
                <span>Alert while this tab is open</span>
              </>
            )}
          </button>
        </div>
      )}

      <FeedCheckedFooter
        lastFetchAtMs={lastFetchAtMs}
        isUpdatingFeed={isUpdatingFeed}
      />
    </div>
  );
}
