"use client";

import React, { useEffect, useRef } from "react";
import { Bus, Check, Crosshair, Info } from "lucide-react";
import { BusStopsTimelineResponse, BusTelemetry } from "@/types/transit";
import { splitStopAndDirection } from "@/lib/formatTransit";
import { formatSignalAgeLabel } from "@/lib/busLifecycle";

interface LiveRouteTimelineProps {
  timeline: BusStopsTimelineResponse | null;
  bus: BusTelemetry;
  loading?: boolean;
  onRetry?: () => void;
}

export function LiveRouteTimeline({
  timeline,
  bus,
  loading = false,
  onRetry,
}: LiveRouteTimelineProps) {
  const stops = timeline?.stops ?? [];
  const pingAgeSec = timeline?.gpsAgeSeconds ?? bus.gpsAgeSeconds ?? 0;
  const isSignalLost =
    timeline?.status === "signal_lost" ||
    (timeline?.status !== "trip_ended" && pingAgeSec > 60);
  const isTripEnded = timeline?.status === "trip_ended";

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const nextStopRowRef = useRef<HTMLDivElement | null>(null);
  const userScrolledRef = useRef(false);
  const autoScrolledBusRef = useRef<string | null>(null);

  const nextIdx = timeline?.currentStopIndex ?? 0;
  const hasBetweenBusMarker =
    !isTripEnded &&
    stops.length > 1 &&
    timeline !== null &&
    nextIdx > 0 &&
    timeline.progressRatio < nextIdx &&
    nextIdx - timeline.progressRatio >= 0.05;

  // Reset user scroll flag when switching to a different bus
  useEffect(() => {
    userScrolledRef.current = false;
    autoScrolledBusRef.current = null;
  }, [bus.id]);

  // Auto-scroll to the next stop ONCE on initial load (never interrupting manual user scrolling)
  useEffect(() => {
    if (
      stops.length === 0 ||
      userScrolledRef.current ||
      autoScrolledBusRef.current === bus.id
    ) {
      return;
    }
    if (nextStopRowRef.current) {
      autoScrolledBusRef.current = bus.id;
      requestAnimationFrame(() => {
        nextStopRowRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "center",
        });
      });
    }
  }, [bus.id, stops.length]);

  const handleJumpToNextStop = () => {
    userScrolledRef.current = false;
    nextStopRowRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "center",
    });
  };

  return (
    <div className="rounded-card border border-line bg-canvas p-3.5">
      {/* Timeline Top Bar: Live/Signal Lost Pill + Updated ago + Jump to next stop */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {isTripEnded ? (
            <span className="inline-flex items-center gap-1.5 rounded-pill border border-line bg-surface px-2.5 py-0.5 text-[11px] font-semibold text-muted">
              <span className="h-2 w-2 rounded-full bg-muted" />
              Ended
            </span>
          ) : isSignalLost ? (
            <span className="inline-flex items-center gap-1.5 rounded-pill border border-delay/40 bg-surface px-2.5 py-0.5 text-[11px] font-semibold text-delay tabular-nums">
              <span className="h-2 w-2 rounded-full bg-delay" />
              Signal lost · {formatSignalAgeLabel(pingAgeSec)}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-pill border border-live/35 bg-surface px-2.5 py-0.5 text-[11px] font-semibold text-live tabular-nums">
              <span className="h-2 w-2 rounded-full bg-live animate-pulse" />
              Live · Updated {formatSignalAgeLabel(pingAgeSec)}
            </span>
          )}
          {stops.length > 0 && (
            <span className="text-[11px] font-medium text-muted tabular-nums">
              {stops.length} stops
            </span>
          )}
        </div>

        {!isTripEnded && stops.length > 0 && (
          <button
            type="button"
            onClick={handleJumpToNextStop}
            className="inline-flex min-h-[30px] items-center gap-1 rounded-pill border border-line bg-surface px-2.5 py-1 text-[11px] font-semibold text-brand shadow-card hover:bg-subtle"
          >
            <Crosshair className="h-3 w-3" />
            <span>Jump to next stop</span>
          </button>
        )}
      </div>

      {isSignalLost && !isTripEnded && (
        <div className="mb-2.5 rounded-chip border border-delay/35 bg-surface px-2.5 py-1.5 text-[11px] font-medium text-delay">
          Signal lost — ETAs shown below are last known estimates.
        </div>
      )}

      {loading && stops.length === 0 ? (
        <div className="space-y-3 py-2">
          {[1, 2, 3, 4].map((row) => (
            <div key={row} className="flex items-center gap-3 animate-pulse">
              <div className="h-4 w-4 rounded-full bg-subtle" />
              <div className="h-3.5 flex-1 rounded bg-subtle" />
              <div className="h-4 w-14 rounded bg-subtle" />
            </div>
          ))}
        </div>
      ) : stops.length === 0 ? (
        <div className="py-3 text-center">
          <p className="text-[12px] font-medium text-muted">
            Stop list unavailable
          </p>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="mt-2 min-h-[36px] rounded-chip border border-line bg-surface px-3 text-[12px] font-semibold text-ink hover:bg-subtle"
            >
              Retry
            </button>
          )}
        </div>
      ) : (
        <div
          ref={scrollContainerRef}
          onScroll={() => {
            userScrolledRef.current = true;
          }}
          onWheel={() => {
            userScrolledRef.current = true;
          }}
          onTouchMove={() => {
            userScrolledRef.current = true;
          }}
          className="relative space-y-0"
        >
          {stops.map((stop, idx) => {
            const isPassed = isTripEnded || stop.status === "passed";
            const isCurrent = !isTripEnded && stop.status === "current";
            const isLast = idx === stops.length - 1;
            const showBusEnRouteBeforeThis =
              hasBetweenBusMarker && idx === timeline?.currentStopIndex;

            const { name: cleanName, direction: diffDirection } =
              splitStopAndDirection(stop.name, bus.destination);

            const hasEta =
              !isPassed &&
              stop.etaMinutes !== null &&
              stop.etaMinutes !== undefined &&
              Boolean(stop.predictedArrivalTime);

            const delayMins =
              typeof stop.delayMinutes === "number" ? stop.delayMinutes : null;

            const isEstimated = Boolean(
              stop.isEstimated || (stop.etaMinutes !== null && stop.etaMinutes > 20)
            );

            return (
              <React.Fragment key={`${stop.id}-${stop.sequence}`}>
                {/* Bus icon positioned along vertical line between last passed and next stop */}
                {showBusEnRouteBeforeThis && (
                  <div className="relative flex items-center gap-3 py-1.5">
                    <div className="relative flex w-5 shrink-0 justify-center">
                      <span className="absolute -top-3 bottom-0 w-0.5 bg-brand/60" />
                      <span className="relative z-10 flex h-5 w-5 items-center justify-center rounded-full border-2 border-surface bg-brand text-white shadow-card">
                        <Bus className="h-2.5 w-2.5" />
                      </span>
                    </div>
                    <div className="flex flex-1 items-center justify-between rounded-chip border border-brand/25 bg-brand-tint px-2.5 py-1 text-[11px] font-semibold text-brand tabular-nums">
                      <span>
                        {bus.motionState === "stopped" || timeline?.isBusStopped
                          ? "Stopped"
                          : `Bus ${bus.routeNumber} • ${Math.round(
                              timeline?.smoothedSpeedKmh ?? bus.speedKmh
                            )} km/h`}
                      </span>
                      <span className="text-muted">En route</span>
                    </div>
                  </div>
                )}

                <div
                  ref={isCurrent ? nextStopRowRef : undefined}
                  className="relative flex items-start gap-3 py-2"
                >
                  {/* Vertical connecting line & dot/tick */}
                  <div className="relative flex w-5 shrink-0 flex-col items-center self-stretch">
                    {idx > 0 && (
                      <span
                        className={`-mt-2 h-2.5 w-0.5 ${
                          isPassed || isCurrent ? "bg-brand/60" : "bg-line"
                        }`}
                      />
                    )}

                    {isPassed ? (
                      <span className="relative z-10 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-line bg-subtle text-muted">
                        <Check className="h-2.5 w-2.5" strokeWidth={2.5} />
                      </span>
                    ) : isCurrent ? (
                      <span className="relative z-10 flex h-4 w-4 shrink-0 items-center justify-center">
                        <span
                          className={`h-3.5 w-3.5 rounded-full border-2 border-surface shadow-card ${
                            isSignalLost ? "bg-delay" : "bg-brand"
                          }`}
                        />
                      </span>
                    ) : (
                      <span className="relative z-10 mt-0.5 h-2.5 w-2.5 shrink-0 rounded-full border-2 border-muted/50 bg-surface" />
                    )}

                    {!isLast && (
                      <span
                        className={`mt-0.5 min-h-[18px] w-0.5 flex-1 ${
                          isPassed ? "bg-brand/40" : "bg-line"
                        }`}
                      />
                    )}
                  </div>

                  {/* Stop Details + Big Live ETA Right Column */}
                  <div className="flex min-w-0 flex-1 items-start justify-between gap-3 pb-1">
                    {/* Left: Full wrapped stop name + optional different direction + secondary schedule/delay */}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <p
                          className={`break-words text-[13px] font-semibold leading-snug ${
                            isPassed
                              ? "text-muted"
                              : isCurrent
                                ? "text-brand"
                                : "text-ink"
                          }`}
                        >
                          {cleanName}
                        </p>
                        {isCurrent && (
                          <span className="rounded-pill bg-brand px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white">
                            Next
                          </span>
                        )}
                      </div>

                      {diffDirection && !isPassed && (
                        <p className="mt-0.5 text-[11px] text-muted">
                          {diffDirection}
                        </p>
                      )}

                      {isPassed ? (
                        <p className="mt-0.5 text-[11px] text-muted">
                          {isTripEnded ? "Completed" : "Passed"}
                        </p>
                      ) : (
                        <p className="mt-0.5 text-[11px] text-muted tabular-nums">
                          {stop.scheduledTime ? (
                            <>
                              Scheduled {stop.scheduledTime}
                              {delayMins !== null && (
                                <>
                                  {" · "}
                                  {delayMins <= 1 ? (
                                    <span className="font-semibold text-live">
                                      On time
                                    </span>
                                  ) : delayMins <= 10 ? (
                                    <span className="font-semibold text-delay">
                                      {delayMins} min late
                                    </span>
                                  ) : (
                                    <span className="font-semibold text-heavy">
                                      {delayMins} min late
                                    </span>
                                  )}
                                </>
                              )}
                            </>
                          ) : (
                            <span>{stop.distanceKm} km away</span>
                          )}
                        </p>
                      )}
                    </div>

                    {/* Right: Big live time + "in X min" below it */}
                    {!isPassed && (
                      <div className="shrink-0 text-right tabular-nums">
                        {hasEta ? (
                          <>
                            <p
                              className={`text-[15px] font-bold leading-tight ${
                                isSignalLost ? "text-delay" : "text-ink"
                              }`}
                            >
                              {isSignalLost
                                ? `Last known · ${stop.predictedArrivalTime}`
                                : isEstimated
                                  ? `est. ${stop.predictedArrivalTime}`
                                  : stop.predictedArrivalTime}
                            </p>
                            <p className="mt-0.5 text-[11px] font-medium text-muted">
                              {stop.etaMinutes === 0
                                ? "Arriving"
                                : `in ${stop.etaMinutes} min`}
                              {isEstimated && !isSignalLost ? " · est." : ""}
                            </p>
                          </>
                        ) : (
                          <span
                            title="ETA unavailable"
                            className="inline-flex items-center gap-1 text-[14px] font-bold text-muted"
                          >
                            <span>—</span>
                            <Info className="h-3.5 w-3.5" aria-label="ETA unavailable" />
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </React.Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
}
