"use client";

import React from "react";
import { Bus, Check, Clock, Navigation } from "lucide-react";
import { BusStopsTimelineResponse, BusTelemetry } from "@/types/transit";
import { formatStopName } from "@/lib/formatTransit";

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
  const isSignalLost = timeline?.status === "signal_lost";
  const isTripEnded = timeline?.status === "trip_ended";

  const hasBetweenBusMarker =
    !isTripEnded &&
    stops.length > 1 &&
    timeline !== null &&
    timeline.currentStopIndex > 0 &&
    timeline.progressRatio < timeline.currentStopIndex &&
    timeline.currentStopIndex - timeline.progressRatio >= 0.05;

  return (
    <div className="rounded-card border border-line bg-canvas p-3.5">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span
            className={`h-2 w-2 rounded-full ${
              isTripEnded
                ? "bg-muted"
                : isSignalLost
                  ? "bg-delay"
                  : "bg-live"
            }`}
          />
          <h2 className="text-[13px] font-semibold text-ink">
            Route stop timeline
          </h2>
        </div>
        {stops.length > 0 && (
          <span className="rounded-pill border border-line bg-surface px-2 py-0.5 text-[11px] font-medium text-muted tabular-nums">
            {stops.length} stops
          </span>
        )}
      </div>

      {isSignalLost && (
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
              <div className="h-4 w-12 rounded bg-subtle" />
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
        <div className="relative space-y-0">
          {stops.map((stop, idx) => {
            const isPassed = isTripEnded || stop.status === "passed";
            const isCurrent = !isTripEnded && stop.status === "current";
            const isLast = idx === stops.length - 1;
            const showBusEnRouteBeforeThis =
              hasBetweenBusMarker && idx === timeline?.currentStopIndex;
            const cleanName = formatStopName(stop.name);
            const isPaused = stop.predictedArrivalTime === "Paused / Traffic";

            return (
              <React.Fragment key={`${stop.id}-${stop.sequence}`}>
                {showBusEnRouteBeforeThis && (
                  <div className="relative flex items-center gap-3 py-2">
                    <div className="relative flex w-5 shrink-0 justify-center">
                      <span className="absolute -top-3 bottom-0 w-0.5 bg-brand/60" />
                      <span className="relative h-3 w-3 rounded-full border-2 border-surface bg-brand shadow-card" />
                    </div>
                    <div className="flex flex-1 items-center justify-between rounded-chip border border-brand/30 bg-brand-tint px-2.5 py-1.5">
                      <span className="flex items-center gap-1.5 text-[11px] font-semibold text-brand tabular-nums">
                        <Bus className="h-3.5 w-3.5" />
                        <span>
                          {isSignalLost
                            ? "Last known position"
                            : bus.speedKmh <= 0.5 ||
                                bus.motionState === "stopped" ||
                                timeline?.isBusStopped
                              ? "Stopped / Traffic"
                              : `En route • ${Math.round(bus.speedKmh)} km/h`}
                        </span>
                      </span>
                      <span className="text-[11px] font-medium text-ink tabular-nums">
                        {isSignalLost
                          ? `Last known • ${stop.etaMinutes}m`
                          : isPaused
                            ? "Paused"
                            : stop.predictedArrivalTime
                              ? `${stop.predictedArrivalTime} • ${stop.etaMinutes}m`
                              : `${stop.etaMinutes}m`}
                      </span>
                    </div>
                  </div>
                )}

                <div className="relative flex items-start gap-3 py-2">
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
                    ) : isCurrent && !hasBetweenBusMarker ? (
                      <span className="relative z-10 flex h-4 w-4 shrink-0 items-center justify-center">
                        <span
                          className={`h-3 w-3 rounded-full border-2 border-surface shadow-card ${
                            isSignalLost ? "bg-delay" : "bg-live"
                          }`}
                        />
                      </span>
                    ) : (
                      <span
                        className={`relative z-10 mt-0.5 h-2.5 w-2.5 shrink-0 rounded-full border-2 bg-surface ${
                          isCurrent ? "border-brand" : "border-muted/50"
                        }`}
                      />
                    )}

                    {!isLast && (
                      <span
                        className={`mt-0.5 min-h-[14px] w-0.5 flex-1 ${
                          isPassed ? "bg-brand/40" : "bg-line"
                        }`}
                      />
                    )}
                  </div>

                  <div className="flex min-w-0 flex-1 items-center justify-between gap-2 pb-1">
                    <div className="min-w-0">
                      <p
                        className={`truncate text-[12px] font-semibold ${
                          isPassed
                            ? "text-muted"
                            : isCurrent
                              ? "text-brand"
                              : "text-ink"
                        }`}
                      >
                        {cleanName}
                      </p>
                      <div className="mt-0.5 flex items-center gap-2 text-[11px] tabular-nums">
                        {isPassed ? (
                          <span className="text-muted">
                            {isTripEnded ? "Completed" : "Passed"}
                          </span>
                        ) : (
                          <>
                            <span className="inline-flex items-center gap-0.5 text-muted">
                              <Navigation className="h-2.5 w-2.5" />
                              {stop.distanceKm} km
                            </span>
                            {stop.scheduledTime && (
                              <span className="text-muted">
                                • Sched {stop.scheduledTime}
                              </span>
                            )}
                          </>
                        )}
                      </div>
                    </div>

                    {!isPassed && (
                      <span
                        className={`inline-flex shrink-0 items-center gap-1 rounded-pill border px-2 py-0.5 text-[11px] font-semibold tabular-nums ${
                          isSignalLost
                            ? "border-delay/40 bg-surface text-delay"
                            : isPaused
                              ? "border-delay/40 bg-subtle text-delay"
                              : isCurrent
                                ? "border-live/35 bg-surface text-live"
                                : "border-line bg-surface text-ink"
                        }`}
                      >
                        <Clock
                          className={`h-2.5 w-2.5 ${
                            isSignalLost || isPaused ? "text-delay" : "text-live"
                          }`}
                        />
                        {isSignalLost
                          ? `Last known · ${stop.etaMinutes} min`
                          : isPaused
                            ? "Stopped"
                            : stop.predictedArrivalTime
                              ? `${stop.predictedArrivalTime} · ${
                                  stop.etaMinutes === 0
                                    ? "Arriving"
                                    : `${stop.etaMinutes} min`
                                }`
                              : stop.etaMinutes === 0
                                ? "Arriving"
                                : `${stop.etaMinutes} min`}
                      </span>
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
