"use client";

import React, { memo } from "react";
import { BusTelemetry } from "@/types/transit";
import { formatRouteTitle, formatStopName } from "@/lib/formatTransit";

interface BusCardProps {
  bus: BusTelemetry;
  selected?: boolean;
  onClick: () => void;
  compact?: boolean;
}

function formatUpdatedAge(ageSec: number | null): string {
  if (ageSec === null) return "Updated recently";
  if (ageSec < 60) return `Updated ${ageSec}s ago`;
  const mins = Math.max(1, Math.floor(ageSec / 60));
  return `Updated ${mins}m ago`;
}

export const BusCard = memo(function BusCard({
  bus,
  selected = false,
  onClick,
  compact = false,
}: BusCardProps) {
  const routeLabel =
    (
      bus.routeNumber ||
      bus.vehiclePlate ||
      bus.routeName ||
      bus.id ||
      "BUS"
    ).trim() || "BUS";
  const { title } = formatRouteTitle(bus.routeName, bus.origin, bus.destination);
  const ageSec =
    typeof bus.gpsAgeSeconds === "number"
      ? Math.max(0, Math.round(bus.gpsAgeSeconds))
      : null;

  const serviceStatus =
    bus.serviceStatus ??
    (bus.isOutOfService || bus.lifecycleState === "trip_ended"
      ? "not_in_service"
      : bus.isParked
        ? "parked"
        : ageSec !== null && ageSec >= (bus.liveThresholdSec ?? 300)
          ? "signal_lost"
          : "live");

  const category = bus.verificationCategory;
  const isNotInService =
    category === "out_of_service" || serviceStatus === "not_in_service";
  const isParked = category === "parked" || serviceStatus === "parked";
  const isUnverified = category === "unverified";
  const isMovingGpsOnly = category === "moving_gps_only";
  const isSignalLost = !isNotInService && !isUnverified && serviceStatus === "signal_lost";
  const isUnmatched = bus.tripMatchMethod === "unmatched";

  const showNextStop =
    !isNotInService &&
    !isParked &&
    !isUnverified &&
    !isMovingGpsOnly &&
    !isUnmatched &&
    Boolean(bus.nextStop?.trim());
  const nextStopLabel = showNextStop ? formatStopName(bus.nextStop) : "";

  // Only show delay when exact match, in service, and |delay| <= 45 min
  const hasPlausibleDelay =
    !isNotInService &&
    !isUnverified &&
    !isMovingGpsOnly &&
    !isUnmatched &&
    typeof bus.actualDelayMins === "number" &&
    Number.isFinite(bus.actualDelayMins) &&
    Math.abs(bus.actualDelayMins) <= 45;
  const delayMins = hasPlausibleDelay ? Math.round(bus.actualDelayMins!) : null;

  let delayText: string | null = null;
  let delayColorClass = "text-live";
  if (delayMins !== null) {
    if (delayMins >= 6) {
      delayText = `Delayed ${delayMins} min`;
      delayColorClass = "text-heavy";
    } else if (delayMins >= 1) {
      delayText = `${delayMins} min late`;
      delayColorClass = "text-delay";
    } else {
      delayText = "On time";
      delayColorClass = "text-live";
    }
  }

  const etaLabel =
    isNotInService ||
    isParked ||
    isUnverified ||
    isMovingGpsOnly ||
    bus.etaMinutes === null ||
    !Number.isFinite(bus.etaMinutes)
      ? "—"
      : bus.etaMinutes <= 0
        ? "Arriving"
        : `${Math.round(bus.etaMinutes)} min`;

  return (
    <button
      type="button"
      onClick={onClick}
      className={`grid min-h-[88px] w-full grid-cols-[auto_minmax(0,1fr)_auto] gap-x-3 gap-y-1.5 rounded-card border p-3 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand ${
        selected
          ? "border-line border-l-[3px] border-l-brand bg-brand-tint"
          : isNotInService || isUnverified || isParked
            ? "border-line bg-subtle/50 hover:bg-subtle"
            : "border-line bg-surface hover:bg-subtle/60"
      } ${compact ? "w-[300px] min-w-[300px] max-w-[300px] shrink-0" : ""}`}
    >
      {/* Row 1, Col 1: Brand route chip */}
      <div
        className={`flex h-8 min-w-[56px] max-w-[96px] items-center justify-center rounded-chip px-1.5 font-bold leading-none tabular-nums ${
          isNotInService || isUnverified || isParked
            ? "bg-subtle border border-line text-muted"
            : "bg-brand text-white"
        } ${routeLabel.length > 5 ? "text-[11px]" : "text-[14px]"}`}
      >
        <span className="truncate">{routeLabel}</span>
      </div>

      {/* Row 1, Col 2: Origin -> Destination (14px semibold, max 2 lines) */}
      <div className="min-w-0 self-start">
        <p
          className={`max-h-[38px] overflow-hidden break-words text-[14px] font-semibold leading-[19px] ${
            isNotInService || isUnverified ? "text-muted" : "text-ink"
          }`}
        >
          {title}
        </p>
      </div>

      {/* Row 1, Col 3: Right-aligned ETA */}
      <div className="self-start text-right">
        <span
          className={`whitespace-nowrap text-[18px] font-bold leading-tight tabular-nums ${
            etaLabel === "—" ? "text-muted" : "text-ink"
          }`}
        >
          {etaLabel}
        </span>
      </div>

      {/* Row 2: Next stop / neutral status note + single canonical status */}
      <div className="col-span-3 flex items-center justify-between gap-2 pt-0.5">
        <span className="min-w-0 truncate text-[12px] text-muted">
          {isNotInService
            ? "Out of service · trip data not updated"
            : isParked
              ? bus.activeReason || "Parked / not moving"
              : isUnverified
                ? bus.activeReason || "Unverified GPS"
                : showNextStop
                  ? `Next: ${nextStopLabel}`
                  : isSignalLost
                    ? "ETAs are last known"
                    : isMovingGpsOnly || bus.scheduleUnavailable || isUnmatched
                      ? "Schedule unavailable"
                      : `${bus.distanceKm.toFixed(1)} km away`}
        </span>

        <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[12px] font-semibold tabular-nums">
          {isNotInService ? (
            <span className="text-muted">Out of service</span>
          ) : isParked ? (
            <span className="text-muted">Parked</span>
          ) : isUnverified ? (
            <span className="text-delay">Unverified</span>
          ) : isSignalLost ? (
            <span className="text-delay">Signal lost</span>
          ) : isMovingGpsOnly ? (
            <span className="inline-flex items-center gap-1 text-live">
              <span className="h-1.5 w-1.5 rounded-full bg-live animate-pulse" />
              <span>Moving (GPS only)</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-live">
              <span className="h-1.5 w-1.5 rounded-full bg-live animate-pulse" />
              <span>Scheduled in service</span>
            </span>
          )}
          {delayText && (
            <>
              <span aria-hidden="true" className="text-muted">
                ·
              </span>
              <span className={delayColorClass}>{delayText}</span>
            </>
          )}
        </span>
      </div>

      {/* Row 3: Single-line meta */}
      <div className="col-span-3 flex items-center whitespace-nowrap text-[12px] text-muted tabular-nums">
        <span>
          {!isNotInService && !isParked && (isMovingGpsOnly || isUnverified || isUnmatched)
            ? `${Math.round(bus.speedKmh)} km/h · `
            : ""}
          {bus.distanceKm.toFixed(1)} km away · {formatUpdatedAge(ageSec)}
        </span>
      </div>
    </button>
  );
});

export function BusCardSkeleton() {
  return (
    <div className="grid min-h-[88px] w-full animate-pulse grid-cols-[56px_minmax(0,1fr)_auto] gap-x-3 gap-y-2 rounded-card border border-line bg-surface p-3">
      <div className="h-8 w-[56px] rounded-chip bg-subtle" />
      <div className="space-y-1.5 pt-0.5">
        <div className="h-3.5 w-4/5 rounded bg-subtle" />
        <div className="h-3.5 w-2/3 rounded bg-subtle" />
      </div>
      <div className="h-5 w-12 rounded bg-subtle" />
      <div className="col-span-3 flex items-center justify-between gap-4 pt-1">
        <div className="h-3 w-36 rounded bg-subtle" />
        <div className="h-3 w-20 rounded bg-subtle" />
      </div>
      <div className="col-span-3 h-3 w-44 rounded bg-subtle" />
    </div>
  );
}
