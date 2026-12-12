"use client";

import React from "react";
import { ArrowLeft, Bus, CalendarClock, Clock } from "lucide-react";
import { ScheduledRouteInfo, ServiceStatusType } from "@/types/transit";
import { formatRouteTitle } from "@/lib/formatTransit";

interface ScheduledFallbackCardProps {
  queryLabel: string;
  serviceStatus?: ServiceStatusType;
  statusMessage?: string | null;
  nextBusLabel?: string | null;
  scheduledRoutes?: ScheduledRouteInfo[];
  onSelectScheduledRoute?: (routeIdOrNumber: string) => void;
  onBackToNearby?: () => void;
  compact?: boolean;
}

export function ScheduledFallbackCard({
  queryLabel,
  serviceStatus = "no_live_bus_now",
  statusMessage,
  nextBusLabel,
  scheduledRoutes = [],
  onSelectScheduledRoute,
  onBackToNearby,
  compact = false,
}: ScheduledFallbackCardProps) {
  const isEnded = serviceStatus === "service_ended_today";

  const headline =
    statusMessage ||
    (isEnded
      ? `Service ended for ${queryLabel || "this route"} today`
      : `No live buses to ${queryLabel || "this stop"} right now`);

  const nextScheduleCallout =
    nextBusLabel ||
    (scheduledRoutes[0]?.nextBusLabel ??
      "No live GPS buses right now — check morning/peak hours or nearby stops");

  return (
    <div
      className={`rounded-xl border border-line bg-surface shadow-card ${
        compact ? "p-3" : "p-3.5"
      }`}
    >
      {/* Status Badge */}
      <div className="flex items-center justify-between gap-2">
        <span
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
            isEnded
              ? "border-heavy/35 bg-brand-tint text-heavy"
              : "border-delay/35 bg-subtle text-delay"
          }`}
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              isEnded ? "bg-heavy" : "bg-delay"
            }`}
          />
          {isEnded ? "Service ended for today" : "No live bus right now"}
        </span>
      </div>

      {/* Prominent Next Bus Callout */}
      <div className="mt-2.5">
        <p className="text-xs font-semibold text-ink">
          {queryLabel ? `No live buses for ${queryLabel} right now` : headline}
        </p>
        <div className="mt-1.5 flex items-start gap-2 rounded-lg border border-line bg-canvas px-2.5 py-2">
          <CalendarClock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-brand" />
          <p className="text-[11px] font-semibold text-ink tabular-nums">
            {nextScheduleCallout}
          </p>
        </div>
      </div>

      {/* Matching GTFS Scheduled Routes */}
      {scheduledRoutes.length > 0 && (
        <div className="mt-3 space-y-1.5">
          <p className="text-[11px] font-medium text-muted">
            Scheduled TGSRTC routes
          </p>
          <div className="space-y-1.5">
            {scheduledRoutes.map((route) => {
              const routeEnded = route.serviceStatus === "service_ended_today";
              const { title } = formatRouteTitle(
                route.routeName,
                route.origin,
                route.destination
              );
              const routeKey = route.routeId || route.routeNumber;
              return (
                <button
                  key={`${route.routeNumber}-${route.stopName ?? ""}`}
                  type="button"
                  onClick={() => onSelectScheduledRoute?.(routeKey)}
                  className="min-h-[44px] w-full rounded-lg border border-line bg-canvas px-2.5 py-2 text-left transition-colors hover:bg-subtle focus:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="inline-flex shrink-0 items-center gap-1 rounded bg-brand px-1.5 py-0.5 text-[11px] font-bold text-white tabular-nums">
                        <Bus className="h-2.5 w-2.5" />
                        {route.routeNumber}
                      </span>
                      <span className="truncate text-[12px] font-medium text-ink">
                        {title}
                      </span>
                    </div>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-1 text-[11px] tabular-nums">
                    <span
                      className={
                        routeEnded
                          ? "font-medium text-heavy"
                          : "font-medium text-delay"
                      }
                    >
                      {route.nextBusLabel}
                    </span>
                    {route.firstBusTime && route.lastBusTime && (
                      <span className="inline-flex items-center gap-1 text-muted">
                        <Clock className="h-2.5 w-2.5" />
                        {route.firstBusTime} – {route.lastBusTime}
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {onBackToNearby && (
        <button
          type="button"
          onClick={onBackToNearby}
          className="mt-3 flex min-h-[40px] w-full items-center justify-center gap-1.5 rounded-lg border border-line bg-canvas px-3 py-1.5 text-xs font-semibold text-ink hover:bg-subtle"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Back to live buses</span>
        </button>
      )}
    </div>
  );
}
