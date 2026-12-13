"use client";

import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import {
  BusStopTimelineItem,
  BusStopsTimelineResponse,
  BusTelemetry,
} from "@/types/transit";
import { formatStopName } from "@/lib/formatTransit";
import { useLocalTimelineEtas } from "@/lib/localEta";
import { isUnverifiedVehicleCategory } from "@/lib/transitPlausibility";

interface LiveRouteTimelineProps {
  timeline: BusStopsTimelineResponse | null;
  bus: BusTelemetry;
  loading?: boolean;
  onRetry?: () => void;
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
  onNextStopOffscreenChange?: (
    offscreen: boolean,
    jumpToNextStop: () => void
  ) => void;
}

function parseClockLabelToMinutes(
  label: string | null | undefined
): number | null {
  if (!label) return null;
  const match = label.trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!match) return null;
  let hour = Number.parseInt(match[1], 10);
  const minute = Number.parseInt(match[2], 10);
  const meridiem = match[3].toUpperCase();
  if (meridiem === "PM" && hour < 12) hour += 12;
  if (meridiem === "AM" && hour === 12) hour = 0;
  return hour * 60 + minute;
}

function formatScheduleSubtext(
  stop: BusStopTimelineItem,
  bus: BusTelemetry,
  opts: {
    allowScheduledTimes: boolean;
    allowDelay: boolean;
    isNotInService: boolean;
    isScheduledNotLiveGps: boolean;
  }
): string {
  if (opts.isScheduledNotLiveGps) {
    if (opts.allowScheduledTimes && stop.scheduledTime) {
      return `Scheduled · not live GPS · ${stop.scheduledTime}`;
    }
    return "Scheduled · not live GPS";
  }

  if (opts.isNotInService) {
    return `${stop.distanceKm} km`;
  }

  let delayMins: number | null = null;
  if (opts.allowDelay) {
    const schedMins = parseClockLabelToMinutes(stop.scheduledTime);
    const predMins = parseClockLabelToMinutes(stop.predictedArrivalTime);
    if (schedMins !== null && predMins !== null) {
      let diff = predMins - schedMins;
      if (diff < -720) diff += 1440;
      if (diff > 720) diff -= 1440;
      if (Math.abs(diff) <= 45) {
        delayMins = Math.round(diff);
      }
    } else if (
      typeof bus.actualDelayMins === "number" &&
      Number.isFinite(bus.actualDelayMins) &&
      Math.abs(bus.actualDelayMins) <= 45
    ) {
      delayMins = Math.round(bus.actualDelayMins);
    }
  }

  if (opts.allowScheduledTimes && stop.scheduledTime) {
    if (delayMins !== null && delayMins >= 1) {
      return `Scheduled ${stop.scheduledTime} · ${delayMins} min late`;
    }
    if (delayMins !== null && delayMins <= -1) {
      return `Scheduled ${stop.scheduledTime} · ${Math.abs(delayMins)} min early`;
    }
    if (opts.allowDelay && delayMins === 0) {
      return `Scheduled ${stop.scheduledTime} · On time`;
    }
    return `Scheduled ${stop.scheduledTime}`;
  }

  if (opts.allowDelay && delayMins !== null && delayMins >= 1) {
    return `${stop.distanceKm} km · ${delayMins} min late`;
  }
  return `${stop.distanceKm} km`;
}

function formatLiveEtaMainText(
  displayedEtaMins: number | null,
  opts: {
    isNotInService: boolean;
    isParked: boolean;
    isUnverified: boolean;
    isScheduledNotLiveGps: boolean;
    scheduledTime?: string | null;
  }
): string {
  if (opts.isUnverified) return "—";
  if (opts.isScheduledNotLiveGps) {
    return opts.scheduledTime ? opts.scheduledTime : "—";
  }
  if (opts.isNotInService) return "";
  if (opts.isParked) return "—";
  if (displayedEtaMins === null || !Number.isFinite(displayedEtaMins)) {
    return "—";
  }
  if (displayedEtaMins <= 0) {
    return "Arriving";
  }
  return `in ${Math.round(displayedEtaMins)} min`;
}

export function LiveRouteTimeline({
  timeline,
  bus,
  loading = false,
  scrollContainerRef,
  onNextStopOffscreenChange,
}: LiveRouteTimelineProps) {
  const stops = useMemo(() => timeline?.stops ?? [], [timeline?.stops]);
  const isNotInService =
    timeline?.status === "not_in_service" ||
    timeline?.status === "trip_ended" ||
    Boolean(timeline?.isOutOfService) ||
    bus.serviceStatus === "not_in_service" ||
    Boolean(bus.isOutOfService);
  const isParked =
    !isNotInService &&
    (timeline?.status === "parked" ||
      Boolean(timeline?.isParked) ||
      bus.serviceStatus === "parked" ||
      Boolean(bus.isParked));
  const isSignalLost = !isNotInService && timeline?.status === "signal_lost";
  const isTripEnded = isNotInService;
  const matchMethod = timeline?.tripMatchMethod ?? bus.tripMatchMethod;
  const isUnmatched = matchMethod === "unmatched";
  const isUnverified =
    isUnverifiedVehicleCategory(bus.verificationCategory) || isUnmatched;
  const isExactTripMatch =
    !isUnverified &&
    (matchMethod === "exact_trip_id" ||
      matchMethod === "exact_trip_id_start_time");
  const isPastFreshness =
    isSignalLost ||
    isNotInService ||
    (typeof bus.gpsAgeSeconds === "number" &&
      bus.gpsAgeSeconds >= (bus.liveThresholdSec ?? 300));
  const isScheduledNotLiveGps = isExactTripMatch && isPastFreshness;

  // Never show scheduled times or labels for unverified vehicles
  const allowScheduledTimes = !isUnverified && (isExactTripMatch || !isNotInService);
  const allowDelay =
    !isUnverified &&
    !isNotInService &&
    !isScheduledNotLiveGps &&
    typeof (timeline?.actualDelayMins ?? bus.actualDelayMins) === "number" &&
    Math.abs((timeline?.actualDelayMins ?? bus.actualDelayMins) as number) <= 45;

  const [passedExpanded, setPassedExpanded] = useState(false);

  // Partition stops into passed vs upcoming (starting with NEXT stop at index 0)
  const { passedStops, upcomingStops } = useMemo(() => {
    if (stops.length === 0) {
      return {
        passedStops: [] as BusStopTimelineItem[],
        upcomingStops: [] as BusStopTimelineItem[],
      };
    }
    if (isNotInService) {
      return {
        passedStops: [] as BusStopTimelineItem[],
        upcomingStops: stops,
      };
    }
    const firstActiveIdx = stops.findIndex(
      (s) => s.status === "current" || s.status === "upcoming"
    );
    if (firstActiveIdx < 0) {
      return {
        passedStops: stops,
        upcomingStops: [] as BusStopTimelineItem[],
      };
    }
    return {
      passedStops: stops.slice(0, firstActiveIdx),
      upcomingStops: stops.slice(firstActiveIdx),
    };
  }, [stops, isNotInService]);

  const nextStopId = upcomingStops[0]?.id ?? null;

  // Local 30s countdown + <= 2 min upward-jump smoothing (clock time stays fixed)
  const localStopEtas = useLocalTimelineEtas(
    bus.id,
    upcomingStops.map((s) => ({
      key: `${s.id}-${s.sequence}`,
      etaMinutes: isUnverified || isScheduledNotLiveGps ? null : s.etaMinutes,
    })),
    bus.speedKmh,
    isNotInService || isParked || isSignalLost || isUnverified || isScheduledNotLiveGps
  );

  // Map of stopId -> DOM row element for exact stop-ID scrolling & visibility tracking
  const stopElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const isUserScrollingRef = useRef(false);
  const userScrollIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const programmaticScrollRef = useRef(false);
  const programmaticTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const lastScrolledBusIdRef = useRef<string | null>(null);
  const lastScrolledNextStopIdRef = useRef<string | null>(null);
  const onOffscreenRef = useRef(onNextStopOffscreenChange);
  onOffscreenRef.current = onNextStopOffscreenChange;

  // Collapse passed stops whenever switching to a different bus
  useEffect(() => {
    setPassedExpanded(false);
    lastScrolledNextStopIdRef.current = null;
    isUserScrollingRef.current = false;
  }, [bus.id]);

  // Track user scrolling on the single panel scroll container
  useEffect(() => {
    const container = scrollContainerRef?.current;
    if (!container) return;

    const markUserScrolling = () => {
      if (programmaticScrollRef.current) return;
      isUserScrollingRef.current = true;
      if (userScrollIdleTimerRef.current) {
        clearTimeout(userScrollIdleTimerRef.current);
      }
      userScrollIdleTimerRef.current = setTimeout(() => {
        isUserScrollingRef.current = false;
      }, 2500);
    };

    container.addEventListener("scroll", markUserScrolling, { passive: true });
    container.addEventListener("wheel", markUserScrolling, { passive: true });
    container.addEventListener("touchstart", markUserScrolling, {
      passive: true,
    });

    return () => {
      container.removeEventListener("scroll", markUserScrolling);
      container.removeEventListener("wheel", markUserScrolling);
      container.removeEventListener("touchstart", markUserScrolling);
      if (userScrollIdleTimerRef.current) {
        clearTimeout(userScrollIdleTimerRef.current);
      }
    };
  }, [scrollContainerRef]);

  const scrollToNextStop = useCallback(
    (behavior: ScrollBehavior = "smooth") => {
      if (!nextStopId) return;
      const container = scrollContainerRef?.current;
      const targetEl = stopElementsRef.current.get(nextStopId);
      if (!container || !targetEl) return;

      programmaticScrollRef.current = true;
      if (programmaticTimerRef.current) {
        clearTimeout(programmaticTimerRef.current);
      }

      const containerRect = container.getBoundingClientRect();
      const targetRect = targetEl.getBoundingClientRect();
      const targetScrollTop =
        container.scrollTop + (targetRect.top - containerRect.top) - 8;

      container.scrollTo({
        top: Math.max(0, targetScrollTop),
        behavior,
      });

      programmaticTimerRef.current = setTimeout(() => {
        programmaticScrollRef.current = false;
      }, 450);
    },
    [nextStopId, scrollContainerRef]
  );

  useEffect(() => {
    return () => {
      if (programmaticTimerRef.current) {
        clearTimeout(programmaticTimerRef.current);
      }
    };
  }, []);

  // Auto-scroll ONLY on initial render for this bus OR when nextStopId changes
  // AND the user is not currently scrolling. Never re-runs on steady polls.
  useLayoutEffect(() => {
    if (!nextStopId) return;
    const isInitialForBus = lastScrolledBusIdRef.current !== bus.id;
    const nextStopChanged = lastScrolledNextStopIdRef.current !== nextStopId;

    if (!isInitialForBus && !nextStopChanged) return;
    if (!isInitialForBus && isUserScrollingRef.current) return;

    let innerRaf = 0;
    const outerRaf = requestAnimationFrame(() => {
      innerRaf = requestAnimationFrame(() => {
        if (!isInitialForBus && isUserScrollingRef.current) return;
        const targetEl = stopElementsRef.current.get(nextStopId);
        if (!targetEl) return;
        scrollToNextStop(isInitialForBus ? "auto" : "smooth");
        lastScrolledBusIdRef.current = bus.id;
        lastScrolledNextStopIdRef.current = nextStopId;
      });
    });

    return () => {
      cancelAnimationFrame(outerRaf);
      if (innerRaf) cancelAnimationFrame(innerRaf);
    };
  }, [bus.id, nextStopId, scrollToNextStop]);

  // Observe whether the NEXT stop element is off-screen inside the scroll container
  useEffect(() => {
    const container = scrollContainerRef?.current;
    if (!nextStopId || isTripEnded || !container) {
      onOffscreenRef.current?.(false, () => scrollToNextStop("smooth"));
      return;
    }

    const targetEl = stopElementsRef.current.get(nextStopId);
    if (!targetEl || typeof IntersectionObserver === "undefined") {
      onOffscreenRef.current?.(false, () => scrollToNextStop("smooth"));
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        onOffscreenRef.current?.(!entry.isIntersecting, () =>
          scrollToNextStop("smooth")
        );
      },
      {
        root: container,
        threshold: 0.15,
      }
    );

    observer.observe(targetEl);
    return () => {
      observer.disconnect();
    };
  }, [nextStopId, isTripEnded, passedExpanded, scrollContainerRef, scrollToNextStop]);

  if (loading && stops.length === 0) {
    return (
      <div className="space-y-3 py-2">
        {[1, 2, 3, 4].map((row) => (
          <div key={row} className="flex items-center gap-3 animate-pulse">
            <div className="h-3.5 w-3.5 rounded-full bg-subtle" />
            <div className="flex-1 space-y-1.5">
              <div className="h-3.5 w-3/4 rounded bg-subtle" />
              <div className="h-2.5 w-1/2 rounded bg-subtle" />
            </div>
            <div className="h-4 w-12 rounded bg-subtle" />
          </div>
        ))}
      </div>
    );
  }

  if (stops.length === 0) {
    return (
      <div className="rounded-card border border-line bg-canvas p-4 text-center">
        <p className="text-[13px] font-medium text-muted">
          No stop list for this vehicle
        </p>
      </div>
    );
  }

  const passedLabel =
    passedStops.length === 1
      ? isTripEnded
        ? "1 stop completed"
        : "1 stop passed"
      : isTripEnded
        ? `${passedStops.length} stops completed`
        : `${passedStops.length} stops passed`;

  return (
    <div className="relative">
      {isScheduledNotLiveGps && (
        <div
          data-testid="scheduled-not-live-banner"
          className="mb-2.5 flex items-center justify-between gap-2 rounded-card border border-line bg-subtle/70 px-3 py-2 text-[11px] font-semibold text-muted"
        >
          <span>Scheduled · not live GPS</span>
          <span className="font-normal">Timetable times shown</span>
        </div>
      )}
      {/* Collapsed passed stops toggle row (no tick rows in default view) */}
      {passedStops.length > 0 && (
        <div className="mb-1">
          <button
            type="button"
            onClick={() => setPassedExpanded((prev) => !prev)}
            aria-expanded={passedExpanded}
            className="flex min-h-[36px] w-full items-center justify-between rounded-chip px-2 py-1.5 text-[12px] font-medium text-muted transition-colors hover:bg-subtle hover:text-ink"
          >
            <span className="inline-flex items-center gap-1.5 tabular-nums">
              <span>{passedLabel}</span>
              {passedExpanded ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </span>
            <span className="text-[11px] text-muted">
              {passedExpanded ? "Hide" : "Show"}
            </span>
          </button>

          {passedExpanded && (
            <div className="mt-1 space-y-0 border-b border-line pb-2">
              {passedStops.map((stop, idx) => {
                const cleanName = formatStopName(stop.name);
                const isLastPassed = idx === passedStops.length - 1;
                return (
                  <div
                    key={`${stop.id}-${stop.sequence}`}
                    data-stop-id={stop.id}
                    className="relative flex items-start gap-3 px-1 py-1.5"
                  >
                    <div className="relative flex w-4 shrink-0 flex-col items-center self-stretch">
                      {idx > 0 && (
                        <span className="-mt-1.5 h-2 w-0.5 bg-line" />
                      )}
                      <span className="relative z-10 mt-1 h-2 w-2 shrink-0 rounded-full bg-muted/45" />
                      {(!isLastPassed || upcomingStops.length > 0) && (
                        <span className="mt-0.5 min-h-[12px] w-0.5 flex-1 bg-line" />
                      )}
                    </div>
                    <div className="flex min-w-0 flex-1 items-baseline justify-between gap-2">
                      <p className="truncate text-[12px] font-medium text-muted">
                        {cleanName}
                      </p>
                      {allowScheduledTimes && stop.scheduledTime && (
                        <span className="shrink-0 text-[11px] text-muted tabular-nums">
                          {stop.scheduledTime}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Upcoming stops list with NEXT stop at the top */}
      {upcomingStops.length > 0 && (
        <div className="relative space-y-0">
          {upcomingStops.map((stop, idx) => {
            const isNextStop =
              idx === 0 &&
              !isNotInService &&
              !isParked &&
              !isUnverified &&
              !isScheduledNotLiveGps;
            const isLast = idx === upcomingStops.length - 1;
            const cleanName = formatStopName(stop.name);
            const stopKey = `${stop.id}-${stop.sequence}`;
            const displayedEta = localStopEtas.get(stopKey) ?? stop.etaMinutes;
            const etaMain = formatLiveEtaMainText(displayedEta, {
              isNotInService,
              isParked,
              isUnverified,
              isScheduledNotLiveGps,
              scheduledTime: stop.scheduledTime,
            });
            const scheduleSub = formatScheduleSubtext(stop, bus, {
              allowScheduledTimes,
              allowDelay,
              isNotInService,
              isScheduledNotLiveGps,
            });
            const isEtaUnavailable =
              isUnverified ||
              isParked ||
              isScheduledNotLiveGps ||
              (isNotInService && !isScheduledNotLiveGps) ||
              displayedEta === null ||
              !Number.isFinite(displayedEta);
            const showRightTime =
              isScheduledNotLiveGps ? Boolean(stop.scheduledTime) : !isNotInService;

            return (
              <div
                key={`${stop.id}-${stop.sequence}`}
                data-stop-id={stop.id}
                ref={(el) => {
                  if (el) {
                    stopElementsRef.current.set(stop.id, el);
                  } else {
                    stopElementsRef.current.delete(stop.id);
                  }
                }}
                className={`relative flex items-start gap-3 rounded-card px-2 py-2.5 transition-colors ${
                  isNextStop ? "bg-brand-tint/60" : ""
                }`}
              >
                {/* Vertical timeline rail */}
                <div className="relative flex w-4 shrink-0 flex-col items-center self-stretch">
                  {idx > 0 && (
                    <span className="-mt-2.5 h-3 w-0.5 bg-line" />
                  )}

                  {isNextStop ? (
                    <span className="relative z-10 mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
                      <span
                        className={`h-3 w-3 rounded-full border-2 border-surface shadow-card ${
                          isSignalLost ? "bg-delay" : "bg-brand"
                        }`}
                      />
                    </span>
                  ) : (
                    <span className="relative z-10 mt-1 h-2.5 w-2.5 shrink-0 rounded-full border-2 border-muted/50 bg-surface" />
                  )}

                  {!isLast && (
                    <span className="mt-1 min-h-[16px] w-0.5 flex-1 bg-line" />
                  )}
                </div>

                {/* Stop name + Scheduled subtext on left, Live ETA or Timetable time on right */}
                <div className="flex min-w-0 flex-1 items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <p
                      className={`truncate text-[13px] leading-snug ${
                        isNextStop
                          ? "font-semibold text-ink"
                          : "font-medium text-ink"
                      }`}
                    >
                      {cleanName}
                    </p>
                    <p className="mt-0.5 truncate text-[11px] text-muted tabular-nums">
                      {scheduleSub}
                    </p>
                  </div>

                  {showRightTime && (
                    <span
                      className={`num-tick shrink-0 text-right text-[14px] font-bold leading-snug tabular-nums ${
                        isScheduledNotLiveGps
                          ? "text-muted font-semibold text-[13px]"
                          : isEtaUnavailable
                            ? "text-muted"
                            : isSignalLost
                              ? "text-delay"
                              : isNextStop
                                ? "text-live"
                                : "text-ink"
                      }`}
                    >
                      {etaMain}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
