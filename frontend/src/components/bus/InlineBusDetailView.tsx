"use client";

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  BellRing,
  CalendarClock,
  Check,
  Clock,
  ExternalLink,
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
  createInitialLifecycleState,
  formatSignalAgeLabel,
  reduceBusLifecycle,
  type BusTrackerLifecycleState,
} from "@/lib/busLifecycle";
import { requestNotificationPermission } from "@/lib/alerts";
import { formatRouteTitle, formatStopName } from "@/lib/formatTransit";
import { LiveRouteTimeline } from "@/components/bus/LiveRouteTimeline";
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
  onRoutePathReady?: (bus: BusTelemetry) => void;
}

export function InlineBusDetailView({
  mode,
  busId,
  routeIdOrNumber,
  onBack,
  onRoutePathReady,
}: InlineBusDetailViewProps) {
  const router = useRouter();
  const { getBusById, notifiedBusIds, toggleNotifyBus } = useTransit();

  const initialBus = busId ? getBusById(busId) ?? null : null;
  const [lifecycle, setLifecycle] = useState<BusTrackerLifecycleState>(() =>
    createInitialLifecycleState(initialBus)
  );
  const [timeline, setTimeline] = useState<BusStopsTimelineResponse | null>(null);
  const [timelineLoading, setTimelineLoading] = useState(true);
  const [timelineError, setTimelineError] = useState(false);
  const [schedRoute, setSchedRoute] = useState<RouteScheduleResponse | null>(
    null
  );
  const [nextBusModalList, setNextBusModalList] = useState<string[] | null>(
    null
  );

  // Sync initial selection when busId changes
  useEffect(() => {
    if (mode !== "live" || !busId) return;
    const seed = getBusById(busId) ?? null;
    setLifecycle(createInitialLifecycleState(seed));
    setTimeline(null);
    setTimelineLoading(true);
    setTimelineError(false);
    setNextBusModalList(null);
  }, [mode, busId, getBusById]);

  // Poll live telemetry through 3-state hysteresis reducer
  useEffect(() => {
    if (mode !== "live" || !busId) return;
    let active = true;

    const poll = async () => {
      const outcome = await fetchBusDetailsWithOutcome(busId);
      if (!active) return;
      setLifecycle((prev) => reduceBusLifecycle(prev, outcome));
    };

    void poll();
    const timer = setInterval(() => {
      void poll();
    }, 5000);

    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [mode, busId]);

  // Fetch scheduled route details when opening a Scheduled route
  useEffect(() => {
    if (mode !== "scheduled" || !routeIdOrNumber) return;
    let active = true;
    setTimelineLoading(true);
    void fetchRouteSchedule(routeIdOrNumber).then((res) => {
      if (!active) return;
      setSchedRoute(res);
      setTimelineLoading(false);
      if (res && onRoutePathReady) {
        onRoutePathReady({
          id: `sched-${res.routeNumber}`,
          routeNumber: res.routeNumber,
          routeName: res.routeName,
          origin: res.origin,
          destination: res.destination,
          corridor: "TGSRTC Scheduled",
          lat: res.stops[0]?.lat ?? 17.4375,
          lng: res.stops[0]?.lng ?? 78.4483,
          bearing: 0,
          speedKmh: 0,
          distanceKm: 0,
          etaMinutes: 0,
          delayMinutes: 0,
          statusLabel: "Scheduled",
          severity: "on_time",
          nextStop: res.stops[0]?.name ?? res.origin,
          occupancy: "Moderate",
          vehiclePlate: "SCHEDULED",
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
  }, [mode, routeIdOrNumber, onRoutePathReady]);

  const loadStopsTimeline = async () => {
    if (!busId) return;
    setTimelineLoading(true);
    setTimelineError(false);
    const res = await fetchBusStopsTimeline(
      busId,
      lifecycle.bus ?? undefined
    );
    if (res && res.stops.length > 0) {
      setTimeline(res);
    } else if (res) {
      setTimeline(res);
      setTimelineError(res.stops.length === 0);
    } else {
      setTimelineError(true);
    }
    setTimelineLoading(false);
  };

  useEffect(() => {
    if (mode !== "live" || !busId) return;
    let active = true;
    void fetchBusStopsTimeline(busId, lifecycle.bus ?? undefined).then((res) => {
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
  }, [mode, busId, lifecycle.bus]);

  if (mode === "scheduled") {
    const title = schedRoute
      ? formatRouteTitle(
          schedRoute.routeName,
          schedRoute.origin,
          schedRoute.destination
        ).title
      : routeIdOrNumber ?? "Scheduled Route";

    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center justify-between border-b border-line px-4 py-2.5">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-[40px] items-center gap-1.5 rounded-chip px-2 text-[13px] font-semibold text-ink hover:bg-subtle"
          >
            <ArrowLeft className="h-4 w-4" />
            <span>Back to list</span>
          </button>
          <span className="rounded-pill border border-line bg-subtle px-2.5 py-0.5 text-[11px] font-semibold text-muted">
            Scheduled
          </span>
        </div>

        <div className="thin-scrollbar min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          {timelineLoading ? (
            <div className="flex items-center gap-2 py-6 text-[13px] text-muted">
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
              <div className="flex items-start gap-3">
                <div className="flex h-8 w-[56px] shrink-0 items-center justify-center rounded-chip bg-brand px-1.5 text-[14px] font-bold text-white tabular-nums">
                  <span className="truncate">{schedRoute.routeNumber}</span>
                </div>
                <div className="min-w-0 flex-1">
                  <h2 className="break-words text-[15px] font-semibold leading-snug text-ink">
                    {title}
                  </h2>
                  {schedRoute.firstBusTime && schedRoute.lastBusTime && (
                    <p className="mt-1 text-[12px] text-muted tabular-nums">
                      Service hours: {schedRoute.firstBusTime} –{" "}
                      {schedRoute.lastBusTime}
                    </p>
                  )}
                </div>
              </div>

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

              <div className="rounded-card border border-line bg-canvas p-3.5">
                <div className="mb-2.5 flex items-center justify-between">
                  <h3 className="text-[13px] font-semibold text-ink">
                    Route stops
                  </h3>
                  <span className="text-[11px] font-medium text-muted tabular-nums">
                    {schedRoute.stops.length} stops
                  </span>
                </div>
                <div className="space-y-2">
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
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  const bus = lifecycle.bus;
  const phase = lifecycle.phase;

  if (!bus) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center border-b border-line px-4 py-2.5">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-[40px] items-center gap-1.5 rounded-chip px-2 text-[13px] font-semibold text-ink hover:bg-subtle"
          >
            <ArrowLeft className="h-4 w-4" />
            <span>Back to list</span>
          </button>
        </div>
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
          <Loader2 className="h-5 w-5 animate-spin text-brand" />
          <p className="text-[13px] text-muted">Loading vehicle telemetry...</p>
        </div>
      </div>
    );
  }

  const { title } = formatRouteTitle(bus.routeName, bus.origin, bus.destination);
  const ageSec = bus.gpsAgeSeconds ?? 0;
  const isAlertSet = notifiedBusIds.includes(bus.id);
  const actualDelay =
    typeof bus.actualDelayMins === "number" && bus.actualDelayMins > 0
      ? bus.actualDelayMins
      : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Top Bar */}
      <div className="flex shrink-0 items-center justify-between border-b border-line px-4 py-2.5">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex min-h-[40px] items-center gap-1.5 rounded-chip px-2 text-[13px] font-semibold text-ink hover:bg-subtle"
        >
          <ArrowLeft className="h-4 w-4" />
          <span>Back to list</span>
        </button>

        <div className="flex items-center gap-2">
          {lifecycle.reconnecting && (
            <span className="rounded-pill border border-delay/40 bg-subtle px-2.5 py-0.5 text-[11px] font-semibold text-delay">
              Reconnecting...
            </span>
          )}
          <button
            type="button"
            onClick={() => router.push(`/bus/${encodeURIComponent(bus.id)}`)}
            className="inline-flex min-h-[36px] items-center gap-1 rounded-chip border border-line bg-canvas px-2.5 text-[12px] font-semibold text-ink hover:bg-subtle"
          >
            <span>Expand</span>
            <ExternalLink className="h-3 w-3" />
          </button>
        </div>
      </div>

      <div className="thin-scrollbar min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
        {/* Header: Route chip + wrapped 2-line title + Next stop cleanly below */}
        <div className="flex items-start gap-3">
          <div className="flex h-8 w-[56px] shrink-0 items-center justify-center rounded-chip bg-brand px-1.5 text-[14px] font-bold text-white tabular-nums">
            <span className="truncate">{bus.routeNumber || "BUS"}</span>
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="break-words text-[15px] font-semibold leading-snug text-ink">
              {title}
            </h2>
            <p className="mt-1 text-[12px] text-muted">
              Next stop:{" "}
              <span className="font-semibold text-ink">
                {formatStopName(bus.nextStop)}
              </span>
            </p>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-muted tabular-nums">
              {phase === "LIVE" && (
                <span className="inline-flex items-center gap-1 font-semibold text-live">
                  <span className="h-2 w-2 rounded-full bg-live animate-pulse" />
                  Live • {formatSignalAgeLabel(ageSec)}
                </span>
              )}
              {phase === "SIGNAL_LOST" && (
                <span className="font-semibold text-delay">
                  Signal lost • Last seen {formatSignalAgeLabel(ageSec)}
                </span>
              )}
              {bus.scheduledEndIST && (
                <span>Ends {bus.scheduledEndIST}</span>
              )}
            </div>
          </div>
        </div>

        {/* Phase-specific Banners */}
        {phase === "SIGNAL_LOST" && (
          <div className="rounded-card border border-delay/40 bg-subtle px-3.5 py-2.5 text-[12px] text-ink">
            <p className="font-semibold text-delay">
              Signal lost • Last seen {formatSignalAgeLabel(ageSec)}
            </p>
            <p className="mt-0.5 text-muted">
              Showing last known position and ETAs while reconnecting to GPS.
            </p>
          </div>
        )}

        {phase === "TRIP_ENDED" && (
          <div className="rounded-card border border-line bg-subtle p-3.5 text-ink">
            <p className="text-[14px] font-semibold text-ink">
              Trip ended{bus.scheduledEndIST ? ` at ${bus.scheduledEndIST}` : ""}
            </p>
            <p className="mt-0.5 text-[12px] text-muted">
              Final stop:{" "}
              {formatStopName(
                bus.stops[bus.stops.length - 1]?.name ?? bus.destination
              )}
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

        {/* Metrics strictly gated by state */}
        {phase === "LIVE" && (
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-card border border-line bg-canvas p-2.5 text-center">
              <span className="block text-[11px] text-muted">Speed</span>
              <span className="mt-0.5 block text-[14px] font-bold text-ink tabular-nums">
                {lifecycle.isStoppedConfirmed ? "Stopped" : `${bus.speedKmh} km/h`}
              </span>
            </div>
            <div className="rounded-card border border-line bg-canvas p-2.5 text-center">
              <span className="block text-[11px] text-muted">Next stop</span>
              <span className="mt-0.5 block text-[14px] font-bold text-ink tabular-nums">
                {bus.distanceKm.toFixed(1)} km
              </span>
            </div>
            {actualDelay !== null && (
              <div className="rounded-card border border-line bg-canvas p-2.5 text-center">
                <span className="block text-[11px] text-muted">Schedule</span>
                <span className="mt-0.5 block text-[13px] font-bold text-heavy tabular-nums">
                  Delayed {actualDelay} min
                </span>
              </div>
            )}
          </div>
        )}

        {/* Stop List Timeline (never 0 stops when retryable) */}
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
          />
        )}
      </div>

      {/* Notify button ONLY in LIVE or SIGNAL_LOST, hidden for TRIP_ENDED */}
      {phase !== "TRIP_ENDED" && (
        <div className="shrink-0 border-t border-line bg-surface px-4 pt-3 pb-4">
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
                <span>Notify me when 5 mins away</span>
              </>
            )}
          </button>
        </div>
      )}
    </div>
  );
}
