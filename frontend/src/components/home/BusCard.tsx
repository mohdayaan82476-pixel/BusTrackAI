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
    (bus.routeNumber || bus.routeName || bus.id || "BUS").trim() || "BUS";
  const { title } = formatRouteTitle(bus.routeName, bus.origin, bus.destination);
  const nextStopLabel = formatStopName(bus.nextStop) || "En route";
  const ageSec =
    typeof bus.gpsAgeSeconds === "number"
      ? Math.max(0, Math.round(bus.gpsAgeSeconds))
      : null;
  const isFreshLive = ageSec !== null && ageSec < 60;
  const delayMins = Math.max(0, Math.round(bus.delayMinutes || 0));

  let statusText = "On time";
  let statusColorClass = "text-live";
  if (delayMins >= 6) {
    statusText = `Delayed ${delayMins} min`;
    statusColorClass = "text-heavy";
  } else if (delayMins >= 1) {
    statusText = `${delayMins} min late`;
    statusColorClass = "text-delay";
  }

  const etaLabel =
    bus.etaMinutes === null || !Number.isFinite(bus.etaMinutes)
      ? "—"
      : bus.etaMinutes <= 0
        ? "Arriving"
        : `${Math.round(bus.etaMinutes)} min`;

  return (
    <button
      type="button"
      onClick={onClick}
      className={`grid min-h-[88px] w-full grid-cols-[56px_minmax(0,1fr)_auto] gap-x-3 gap-y-1.5 rounded-card border p-3 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand ${
        selected
          ? "border-line border-l-[3px] border-l-brand bg-brand-tint"
          : "border-line bg-surface hover:bg-subtle/60"
      } ${compact ? "w-[300px] min-w-[300px] max-w-[300px] shrink-0" : ""}`}
    >
      {/* Row 1, Col 1: Fixed 56x32 brand route chip */}
      <div className="flex h-8 w-[56px] items-center justify-center rounded-chip bg-brand px-1.5 text-[14px] font-bold leading-none text-white tabular-nums">
        <span className="truncate">{routeLabel}</span>
      </div>

      {/* Row 1, Col 2: Origin -> Destination (14px semibold, max 2 lines, wrap, no ellipsis) */}
      <div className="min-w-0 self-start">
        <p className="max-h-[38px] overflow-hidden break-words text-[14px] font-semibold leading-[19px] text-ink">
          {title}
        </p>
      </div>

      {/* Row 1, Col 3: Right-aligned ETA (18px bold) */}
      <div className="self-start text-right">
        <span className="whitespace-nowrap text-[18px] font-bold leading-tight text-ink tabular-nums">
          {etaLabel}
        </span>
      </div>

      {/* Row 2: Next stop + right-aligned status */}
      <div className="col-span-3 flex items-center justify-between gap-2 pt-0.5">
        <span className="min-w-0 truncate text-[12px] text-muted">
          Next: {nextStopLabel}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[12px] font-semibold tabular-nums">
          {isFreshLive && (
            <>
              <span className="inline-flex items-center gap-1 text-live">
                <span className="h-1.5 w-1.5 rounded-full bg-live animate-pulse" />
                <span>Live</span>
              </span>
              <span aria-hidden="true" className="text-muted">
                ·
              </span>
            </>
          )}
          <span className={statusColorClass}>{statusText}</span>
        </span>
      </div>

      {/* Row 3: Single-line meta, never cut off */}
      <div className="col-span-3 flex items-center whitespace-nowrap text-[12px] text-muted tabular-nums">
        <span>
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
