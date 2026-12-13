"use client";

import { use, useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AnimatePresence, motion } from "framer-motion";
import {
  ArrowLeft,
  ArrowUp,
  Bell,
  BellRing,
  Check,
  Clock,
  Loader2,
  Moon,
  RefreshCw,
  Sun,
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
  formatSignalAgeLabel,
  logSelectedBusSignal,
  reduceBusLifecycle,
  saveCachedPingHistory,
  type BusTrackerLifecycleState,
} from "@/lib/busLifecycle";
import { requestNotificationPermission } from "@/lib/alerts";
import { formatRouteTitle, formatStopName } from "@/lib/formatTransit";
import { LiveRouteTimeline } from "@/components/bus/LiveRouteTimeline";
import { FeedCheckedFooter } from "@/components/home/FeedCheckedFooter";
import { SmartBusMap } from "@/components/map/SmartBusMap";
import { NotificationsDrawer } from "@/components/modals/NotificationsDrawer";
import { useSharedNow1s } from "@/lib/liveClock";
import { formatTickingAge, recordClientReceivedBuses } from "@/lib/liveLatency";
import {
  extractBusPingTimestampMs,
  isWaitingForNextGpsUpdate,
  setLivePollingActiveView,
} from "@/lib/livePolling";
import {
  isUnverifiedVehicleCategory,
  NO_PLATE_REPORTED,
} from "@/lib/transitPlausibility";
import { BusStopsTimelineResponse, BusTelemetry } from "@/types/transit";

export default function BusDetailsPage({
  params,
}: {
  params: Promise<{ id: string[] }>;
}) {
  const { id } = use(params);
  const router = useRouter();
  const {
    theme,
    toggleTheme,
    buses,
    getBusById,
    setSelectedBusId,
    upsertBusesInFleet,
    lastFetchAtMs,
    isUpdatingFeed,
    feedError,
    checkForUpdatesNow,
    notifiedBusIds,
    toggleNotifyBus,
    reports,
  } = useTransit();

  const decodedId = id.map(decodeURIComponent).join("/");
  const getBusByIdRef = useRef(getBusById);
  getBusByIdRef.current = getBusById;
  const upsertRef = useRef(upsertBusesInFleet);
  upsertRef.current = upsertBusesInFleet;

  const [lifecycle, setLifecycle] = useState<BusTrackerLifecycleState>(() => {
    const seed = getBusById(decodedId) ?? null;
    const init = createInitialLifecycleState(seed, Date.now());
    if (seed) saveCachedPingHistory(seed.id, init.pingTimestampsMs);
    return init;
  });
  const nowTickMs = useSharedNow1s();
  const [initialFetchDone, setInitialFetchDone] = useState(
    Boolean(lifecycle.bus)
  );
  const [notifOpen, setNotifOpen] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [timeline, setTimeline] = useState<BusStopsTimelineResponse | null>(
    null
  );
  const [timelineLoading, setTimelineLoading] = useState(true);
  const [timelineError, setTimelineError] = useState(false);
  const [upcomingDepartures, setUpcomingDepartures] = useState<string[] | null>(
    null
  );
  const [loadingDepartures, setLoadingDepartures] = useState(false);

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

  // Register this bus with the shared TransitContext 10s poller & diagnostics view
  useEffect(() => {
    setSelectedBusId(decodedId);
    setLivePollingActiveView({
      activeView: "live_bus",
      activeTargetLabel: `Bus ${decodedId}`,
      activeBusId: decodedId,
      activeRouteKey: null,
    });

    let active = true;
    const existing = getBusByIdRef.current(decodedId);
    if (!existing) {
      void fetchBusDetailsWithOutcome(decodedId).then((outcome) => {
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
        setInitialFetchDone(true);
      });
    } else {
      setInitialFetchDone(true);
    }

    return () => {
      active = false;
    };
  }, [decodedId, setSelectedBusId]);

  // Synchronize directly from shared live fleet (refreshed every 10s without restarting timers)
  const sharedBus = buses.find((b) => b.id === decodedId) ?? null;

  useEffect(() => {
    if (!sharedBus) return;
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
    setInitialFetchDone(true);
  }, [sharedBus, lastFetchAtMs]);

  const bus = lifecycle.bus ?? sharedBus ?? getBusByIdRef.current(decodedId) ?? null;
  const phase = lifecycle.phase;

  const latestBusRef = useRef<BusTelemetry | null>(bus);
  latestBusRef.current = bus;

  const loadStopsTimeline = useCallback(async () => {
    const targetId = latestBusRef.current?.id ?? decodedId;
    setTimelineLoading(true);
    setTimelineError(false);
    const res = await fetchBusStopsTimeline(
      targetId,
      latestBusRef.current ?? undefined
    );
    if (res) {
      setTimeline(res);
      setTimelineError(false);
    } else {
      setTimelineError(true);
    }
    setTimelineLoading(false);
  }, [decodedId]);

  const lastPingTsMs = lifecycle.lastKnownTimestampMs;
  useEffect(() => {
    let active = true;
    const targetId = latestBusRef.current?.id ?? decodedId;
    void fetchBusStopsTimeline(
      targetId,
      latestBusRef.current ?? undefined
    ).then((res) => {
      if (!active) return;
      if (res) {
        setTimeline(res);
        setTimelineError(false);
      } else {
        setTimelineError(true);
      }
      setTimelineLoading(false);
    });
    return () => {
      active = false;
    };
  }, [decodedId, lastPingTsMs]);

  const handleFindNextBusOnRoute = async () => {
    if (!bus) return;
    setLoadingDepartures(true);
    const sched = await fetchRouteSchedule(bus.routeId || bus.routeNumber);
    setUpcomingDepartures(sched?.upcomingDeparturesIST ?? []);
    setLoadingDepartures(false);
  };

  if (!bus && !initialFetchDone) {
    return (
      <div className="flex h-[100dvh] w-full flex-col items-center justify-center gap-3 bg-canvas text-muted">
        <Loader2 className="h-6 w-6 animate-spin text-brand" />
        <p className="text-xs font-medium">Loading bus telemetry...</p>
      </div>
    );
  }

  if (!bus) {
    return (
      <div className="flex h-[100dvh] w-full flex-col items-center justify-center bg-canvas px-6 text-center text-ink">
        <div className="max-w-md rounded-card border border-line bg-surface p-6 shadow-float">
          <h1 className="text-[16px] font-bold text-ink">
            Trip ended or unavailable
          </h1>
          <p className="mt-2 text-[13px] text-muted">
            No active or recent telemetry is available for bus{" "}
            <span className="font-semibold text-ink">{decodedId}</span>.
          </p>
          <button
            type="button"
            onClick={() => router.push("/")}
            className="mt-5 inline-flex min-h-[44px] items-center gap-2 rounded-card bg-brand px-4 py-2.5 text-[13px] font-semibold text-white hover:bg-brand-hover"
          >
            <ArrowLeft className="h-4 w-4" />
            <span>Back to Live Map</span>
          </button>
        </div>
      </div>
    );
  }

  const { title: cleanRouteTitle } = formatRouteTitle(
    bus.routeName,
    bus.origin,
    bus.destination
  );
  const isUnmatched = bus.tripMatchMethod === "unmatched";
  const isUnverifiedVehicle = isUnverifiedVehicleCategory(
    bus.verificationCategory
  );
  const ageSec =
    lifecycle.lastKnownTimestampMs > 0
      ? computeTelemetryAgeSec(lifecycle.lastKnownTimestampMs, nowTickMs)
      : lifecycle.lastComputedAgeSec;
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
  const isAlertSet = notifiedBusIds.includes(bus.id);
  const hasUnreadBell = reports.length > 0 || notifiedBusIds.length > 0;

  const handleToggleNotify = async () => {
    const added = toggleNotifyBus(bus.id);
    if (added) {
      const perm = await requestNotificationPermission();
      setToastMessage(
        perm === "granted"
          ? `5-min alert set for Route ${bus.routeNumber}`
          : `5-min in-app alert set for Route ${bus.routeNumber}`
      );
    } else {
      setToastMessage(`Alert cancelled for Bus ${bus.routeNumber}`);
    }
    setTimeout(() => setToastMessage(null), 3000);
  };

  return (
    <div className="relative flex h-[100dvh] w-full flex-col overflow-hidden bg-canvas md:flex-row">
      {/* Top Half (mobile) / Full-Bleed Right Map (desktop) */}
      <div className="relative z-0 isolate h-[40%] w-full shrink-0 overflow-hidden bg-subtle md:order-2 md:h-full md:flex-1">
        <SmartBusMap
          buses={[bus]}
          focusBus={bus}
          selectedBusId={bus.id}
          signalLost={phase === "SIGNAL_LOST"}
          signalLostAgeLabel={formatSignalAgeLabel(ageSec)}
          showPolyline={true}
          center={{ lat: bus.lat, lng: bus.lng }}
          zoom={13.2}
          forceEmeraldFocusMarker={true}
          showMissingKeyBanner={false}
          showControls={true}
          mapInstanceId={`smartbus-detail-${bus.id}`}
        />

        {/* Floating Top Controls: Back (left) and Theme + Bell (right) */}
        <div className="pointer-events-none absolute inset-x-0 top-0 z-30 flex items-center justify-between px-4 pt-4">
          <button
            type="button"
            onClick={() => router.back()}
            aria-label="Back to map"
            className="pointer-events-auto flex h-11 w-11 items-center justify-center rounded-card border border-line bg-surface text-ink shadow-float transition-colors hover:bg-subtle"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={
                theme === "dark" ? "Switch to Light Mode" : "Switch to Dark Mode"
              }
              className="pointer-events-auto flex h-11 w-11 items-center justify-center rounded-card border border-line bg-surface text-ink shadow-float transition-colors hover:bg-subtle"
            >
              {theme === "dark" ? (
                <Sun className="h-4 w-4" />
              ) : (
                <Moon className="h-4 w-4" />
              )}
            </button>

            <button
              type="button"
              onClick={() => setNotifOpen(true)}
              aria-label="Open notifications"
              className="pointer-events-auto relative flex h-11 w-11 items-center justify-center rounded-card border border-line bg-surface text-ink shadow-float transition-colors hover:bg-subtle"
            >
              <Bell className="h-5 w-5" />
              {hasUnreadBell && (
                <span className="absolute right-2.5 top-2.5 h-2 w-2 rounded-full bg-brand" />
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Bottom Half (mobile) / Left Details + Timeline Panel (desktop, 380-400px) */}
      <div className="relative z-20 -mt-3 flex min-h-0 flex-1 flex-col overflow-hidden rounded-t-[16px] border-t border-line bg-surface shadow-float md:order-1 md:mt-0 md:h-full md:w-[400px] md:flex-none md:rounded-none md:border-t-0 md:border-r md:border-line">
        {/* Pinned Header */}
        <header className="shrink-0 border-b border-line bg-surface px-4 pt-3 pb-3">
          <div className="mx-auto mb-2.5 h-1 w-10 rounded-full bg-line md:hidden" />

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
            <span className="ml-auto inline-flex flex-wrap items-center justify-end gap-1.5 text-[11px] text-muted tabular-nums">
              <span className="num-tick break-words">
                Updated {formatTickingAge(ageSec)}
              </span>
              <button
                type="button"
                onClick={() => void checkForUpdatesNow()}
                aria-label="Check for updates"
                title="Check for updates"
                className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-line bg-canvas text-muted transition-colors hover:bg-subtle hover:text-ink"
              >
                <RefreshCw
                  className={`h-2.5 w-2.5 ${isUpdatingFeed ? "animate-spin" : ""}`}
                />
              </button>
            </span>
          </div>

          {nearestStopLabel && (
            <p className="mt-1 text-[11px] text-muted">
              Last seen near {nearestStopLabel}
            </p>
          )}

          {/* Route title (max 2 lines) */}
          <h1 className="mt-2 line-clamp-2 text-[15px] font-semibold leading-snug text-ink">
            {cleanRouteTitle}
          </h1>

          {/* Authentic vehicle plate */}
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
          {phase !== "NOT_IN_SERVICE" &&
            phase !== "PARKED" &&
            isWaitingForNextGpsUpdate({
              lastFeedCheckedAtMs: lastFetchAtMs,
              busPingTsMs:
                lifecycle.lastKnownTimestampMs || extractBusPingTimestampMs(bus),
              nowMs: nowTickMs,
              hasFeedError: feedError,
            }) && (
              <p className="mt-1 text-[11px] font-medium text-muted">
                Waiting for the next GPS update from TGSRTC
              </p>
            )}
        </header>

        {/* Single Scroll Container + floating Jump to next stop button */}
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          <div
            ref={scrollContainerRef}
            className="thin-scrollbar min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-4"
          >
            {phase === "NOT_IN_SERVICE" && (
              <div className="mb-3 rounded-card border border-line bg-subtle p-4 text-ink">
                <p className="text-[14px] font-semibold text-muted">
                  Not in service · trip data not updated
                </p>
                <button
                  type="button"
                  onClick={() => void handleFindNextBusOnRoute()}
                  disabled={loadingDepartures}
                  className="mt-3 inline-flex min-h-[44px] items-center gap-2 rounded-card border border-line bg-surface px-3.5 py-2 text-[13px] font-semibold text-ink shadow-card hover:bg-canvas"
                >
                  {loadingDepartures ? (
                    <Loader2 className="h-4 w-4 animate-spin text-brand" />
                  ) : (
                    <Clock className="h-4 w-4 text-brand" />
                  )}
                  <span>Find next bus on this route</span>
                </button>

                {upcomingDepartures && (
                  <div className="mt-3 border-t border-line pt-2.5">
                    <p className="mb-1.5 text-[12px] font-medium text-muted">
                      Upcoming scheduled departures (IST)
                    </p>
                    {upcomingDepartures.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {upcomingDepartures.map((dep) => (
                          <span
                            key={dep}
                            className="rounded-chip border border-line bg-surface px-2.5 py-1 text-[12px] font-semibold text-ink tabular-nums"
                          >
                            {dep}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <p className="text-[12px] text-muted">
                        No upcoming departures found for this route right now.
                      </p>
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
              onClick={() => void handleToggleNotify()}
              className={`flex h-12 w-full items-center justify-center gap-2 rounded-card text-[14px] font-semibold transition-colors ${
                isAlertSet
                  ? "border border-line bg-subtle text-ink hover:bg-canvas"
                  : "bg-brand text-white hover:bg-brand-hover"
              }`}
            >
              {isAlertSet ? (
                <>
                  <Check className="h-4 w-4" strokeWidth={2.5} />
                  <span>Alert set. Cancel</span>
                </>
              ) : (
                <>
                  <BellRing className="h-4 w-4" strokeWidth={2.2} />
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

      {/* Toast Feedback */}
      <AnimatePresence>
        {toastMessage && (
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 16 }}
            className="pointer-events-none absolute bottom-24 left-4 right-4 z-40 rounded-card border border-line bg-surface px-4 py-3 text-center text-xs font-medium text-ink shadow-float"
          >
            {toastMessage}
          </motion.div>
        )}
      </AnimatePresence>

      <NotificationsDrawer
        open={notifOpen}
        onClose={() => setNotifOpen(false)}
      />
    </div>
  );
}
