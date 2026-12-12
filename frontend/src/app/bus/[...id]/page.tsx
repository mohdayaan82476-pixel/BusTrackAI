"use client";

import React, { use, useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AnimatePresence, motion } from "framer-motion";
import {
  ArrowLeft,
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
  createInitialLifecycleState,
  formatSignalAgeLabel,
  reduceBusLifecycle,
  type BusTrackerLifecycleState,
} from "@/lib/busLifecycle";
import { requestNotificationPermission } from "@/lib/alerts";
import { formatRouteTitle, formatStopName } from "@/lib/formatTransit";
import { LiveRouteTimeline } from "@/components/bus/LiveRouteTimeline";
import { SmartBusMap } from "@/components/map/SmartBusMap";
import { NotificationsDrawer } from "@/components/modals/NotificationsDrawer";
import { BusStopsTimelineResponse } from "@/types/transit";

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
    getBusById,
    notifiedBusIds,
    toggleNotifyBus,
    reports,
  } = useTransit();

  const decodedId = id.map(decodeURIComponent).join("/");
  const contextBus = getBusById(decodedId) ?? null;

  const [lifecycle, setLifecycle] = useState<BusTrackerLifecycleState>(() =>
    createInitialLifecycleState(contextBus)
  );
  const [initialFetchDone, setInitialFetchDone] = useState(Boolean(contextBus));
  const [notifOpen, setNotifOpen] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [timeline, setTimeline] = useState<BusStopsTimelineResponse | null>(null);
  const [timelineLoading, setTimelineLoading] = useState(true);
  const [timelineError, setTimelineError] = useState(false);
  const [upcomingDepartures, setUpcomingDepartures] = useState<string[] | null>(
    null
  );
  const [loadingDepartures, setLoadingDepartures] = useState(false);

  // Poll telemetry with strict 3-state hysteresis (LIVE / SIGNAL_LOST / TRIP_ENDED)
  useEffect(() => {
    let active = true;

    const pollBus = async () => {
      const outcome = await fetchBusDetailsWithOutcome(decodedId);
      if (!active) return;
      setLifecycle((prev) => reduceBusLifecycle(prev, outcome));
      setInitialFetchDone(true);
    };

    void pollBus();
    const timer = setInterval(() => {
      void pollBus();
    }, 5000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [decodedId]);

  const bus = lifecycle.bus ?? contextBus ?? null;
  const phase = lifecycle.phase;

  const loadStopsTimeline = useCallback(async () => {
    const targetId = bus?.id ?? decodedId;
    setTimelineLoading(true);
    setTimelineError(false);
    const res = await fetchBusStopsTimeline(targetId, bus ?? undefined);
    if (res) {
      setTimeline(res);
      setTimelineError(res.stops.length === 0);
    } else {
      setTimelineError(true);
    }
    setTimelineLoading(false);
  }, [bus, decodedId]);

  useEffect(() => {
    let active = true;
    const targetId = bus?.id ?? decodedId;
    void fetchBusStopsTimeline(targetId, bus ?? undefined).then((res) => {
      if (!active) return;
      if (res) {
        setTimeline(res);
        setTimelineError(res.stops.length === 0);
      } else {
        setTimelineError(true);
      }
      setTimelineLoading(false);
    });
    return () => {
      active = false;
    };
  }, [bus, decodedId]);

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
  const cleanNextStop = formatStopName(bus.nextStop);
  const isAlertSet = notifiedBusIds.includes(bus.id);
  const hasUnreadBell = reports.length > 0 || notifiedBusIds.length > 0;
  const ageSec = bus.gpsAgeSeconds ?? 0;
  const actualDelay =
    typeof bus.actualDelayMins === "number" && bus.actualDelayMins > 0
      ? bus.actualDelayMins
      : null;

  const finalStopName = formatStopName(
    timeline?.stops[timeline.stops.length - 1]?.name ??
      bus.stops[bus.stops.length - 1]?.name ??
      bus.destination
  );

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
            {lifecycle.reconnecting && (
              <span className="pointer-events-auto rounded-pill border border-delay/40 bg-surface px-3 py-1 text-[11px] font-semibold text-delay shadow-float">
                Reconnecting...
              </span>
            )}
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

      {/* Bottom Half (mobile) / Left Details + Timeline Panel (desktop) */}
      <div className="relative z-20 -mt-3 flex min-h-0 flex-1 flex-col rounded-t-[16px] border-t border-line bg-surface px-4 pt-3 shadow-float md:order-1 md:mt-0 md:h-full md:w-[400px] md:flex-none md:rounded-none md:border-t-0 md:border-r md:border-line">
        <div className="mx-auto mb-3 h-1 w-10 shrink-0 rounded-full bg-line md:hidden" />

        <div className="thin-scrollbar min-h-0 flex-1 space-y-3 overflow-y-auto pr-0.5 pb-3">
          {/* Header Row: route chip + wrapped 2-line destination + Next stop below */}
          <div className="flex items-start gap-3">
            <div className="flex h-8 w-[56px] shrink-0 items-center justify-center rounded-chip bg-brand px-1.5 text-[14px] font-bold text-white tabular-nums">
              <span className="truncate">{bus.routeNumber || "BUS"}</span>
            </div>

            <div className="min-w-0 flex-1">
              <h1 className="break-words text-[16px] font-semibold leading-snug text-ink">
                {cleanRouteTitle}
              </h1>
              <p className="mt-1 text-[13px] text-muted">
                Next stop:{" "}
                <span className="font-semibold text-ink">{cleanNextStop}</span>
              </p>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-muted tabular-nums">
                {phase === "LIVE" && (
                  <span className="inline-flex items-center gap-1.5 font-semibold text-live">
                    <span className="h-2 w-2 rounded-full bg-live animate-pulse" />
                    Live • {formatSignalAgeLabel(ageSec)}
                  </span>
                )}
                {phase === "SIGNAL_LOST" && (
                  <span className="font-semibold text-delay">
                    Last seen {formatSignalAgeLabel(ageSec)}
                  </span>
                )}
                {bus.scheduledEndIST && (
                  <span>Ends {bus.scheduledEndIST}</span>
                )}
              </div>
            </div>
          </div>

          {/* State Banner: Neutral Amber for SIGNAL_LOST, Calm Grey for TRIP_ENDED */}
          {phase === "SIGNAL_LOST" && (
            <div className="rounded-card border border-delay/40 bg-subtle px-3.5 py-2.5 text-[12px] text-ink">
              <p className="font-semibold text-delay">
                Signal lost • Last seen {formatSignalAgeLabel(ageSec)}
              </p>
              <p className="mt-0.5 text-muted">
                Bus position and ETAs are held from last known signal while polling
                continues.
              </p>
            </div>
          )}

          {phase === "TRIP_ENDED" && (
            <div className="rounded-card border border-line bg-subtle p-4 text-ink">
              <p className="text-[15px] font-semibold text-ink">
                Trip ended
                {bus.scheduledEndIST ? ` at ${bus.scheduledEndIST}` : ""}
              </p>
              <p className="mt-1 text-[13px] text-muted">
                Final stop: <span className="font-medium text-ink">{finalStopName}</span>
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

          {/* LIVE Telemetry Metrics ONLY shown in LIVE state (no confidence %, no High badge) */}
          {phase === "LIVE" && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between rounded-card border border-line bg-canvas p-3.5">
                <div>
                  <span className="block text-[12px] font-medium text-muted">
                    Estimated arrival
                  </span>
                  <p className="mt-0.5 text-[18px] font-bold tracking-tight text-ink tabular-nums">
                    {lifecycle.isStoppedConfirmed
                      ? "Stopped"
                      : `Arriving in ${bus.etaMinutes} min`}
                  </p>
                </div>
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-card border border-line bg-surface text-brand shadow-card">
                  <Clock className="h-5 w-5" />
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <div className="rounded-card border border-line bg-canvas px-2.5 py-2.5 text-center">
                  <span className="block text-[11px] font-medium text-muted">
                    Speed
                  </span>
                  <span className="mt-1 block text-[14px] font-bold text-ink tabular-nums">
                    {lifecycle.isStoppedConfirmed
                      ? "Stopped"
                      : `${bus.speedKmh} km/h`}
                  </span>
                </div>

                <div className="rounded-card border border-line bg-canvas px-2.5 py-2.5 text-center">
                  <span className="block text-[11px] font-medium text-muted">
                    Distance
                  </span>
                  <span className="mt-1 block text-[14px] font-bold text-ink tabular-nums">
                    {bus.distanceKm.toFixed(1)} km
                  </span>
                </div>

                {actualDelay !== null && (
                  <div className="rounded-card border border-line bg-canvas px-2.5 py-2.5 text-center">
                    <span className="block text-[11px] font-medium text-muted">
                      Status
                    </span>
                    <span className="mt-1 block text-[13px] font-bold text-heavy tabular-nums">
                      Delayed {actualDelay} min
                    </span>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Route Stop Timeline */}
          {timelineError && (!timeline || timeline.stops.length === 0) ? (
            <div className="rounded-card border border-line bg-canvas p-4 text-center">
              <p className="text-[13px] font-semibold text-ink">
                Stop list unavailable
              </p>
              <button
                type="button"
                onClick={() => void loadStopsTimeline()}
                className="mt-2 inline-flex min-h-[40px] items-center gap-1.5 rounded-chip border border-line bg-surface px-3 text-[12px] font-semibold text-ink hover:bg-subtle"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Retry</span>
              </button>
            </div>
          ) : (
            <LiveRouteTimeline
              timeline={
                timeline && phase === "SIGNAL_LOST"
                  ? { ...timeline, status: "signal_lost" }
                  : timeline && phase === "TRIP_ENDED"
                    ? { ...timeline, status: "trip_ended" }
                    : timeline
              }
              bus={bus}
              loading={timelineLoading}
              onRetry={() => void loadStopsTimeline()}
            />
          )}
        </div>

        {/* Full-Width 48px Notify CTA (visible in LIVE or SIGNAL_LOST, hidden in TRIP_ENDED, 16px bottom margin) */}
        {phase !== "TRIP_ENDED" && (
          <div className="mb-4 mt-2 shrink-0">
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
                  <span>Notify me when 5 mins away</span>
                </>
              )}
            </button>
          </div>
        )}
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
