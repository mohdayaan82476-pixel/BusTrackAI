"use client";

import React, { memo } from "react";
import { ArrowUp } from "lucide-react";
import { BusMotionState, BusStatusSeverity } from "@/types/transit";

interface BusMarkerPillProps {
  routeNumber: string;
  severity: BusStatusSeverity;
  bearing?: number;
  speedKmh?: number;
  motionState?: BusMotionState;
  selected?: boolean;
  compact?: boolean;
  showLiveMotionBadge?: boolean;
  onClick?: () => void;
}

const STATUS_DOT_COLOR: Record<BusStatusSeverity, string> = {
  on_time: "bg-emerald-400",
  minor_delay: "bg-amber-400",
  heavy_delay: "bg-rose-400",
};

const MOTION_BADGE_CONFIG: Record<BusMotionState, { label: string; dotClass: string }> = {
  moving: { label: "Moving", dotClass: "bg-emerald-400 animate-pulse" },
  slow_traffic: { label: "Slow Traffic", dotClass: "bg-amber-400" },
  stopped: { label: "Stopped", dotClass: "bg-rose-400" },
  arrived: { label: "Arrived", dotClass: "bg-emerald-400" },
};

function resolveMotionState(motionState: BusMotionState | undefined, speedKmh: number): BusMotionState {
  if (motionState) return motionState;
  if (speedKmh < 1) return "stopped";
  if (speedKmh <= 10) return "slow_traffic";
  return "moving";
}

export const BusMarkerPill = memo(function BusMarkerPill({
  routeNumber,
  severity,
  bearing = 0,
  speedKmh = 0,
  motionState,
  selected = false,
  compact = false,
  showLiveMotionBadge = true,
  onClick,
}: BusMarkerPillProps) {
  const resolvedMotion = resolveMotionState(motionState, speedKmh);
  const motionBadge = MOTION_BADGE_CONFIG[resolvedMotion];
  const displaySpeed =
    resolvedMotion === "stopped" || resolvedMotion === "arrived"
      ? 0
      : Math.max(1, Math.round(speedKmh));

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`${selected ? "Selected " : ""}Bus ${routeNumber}`}
      style={{ willChange: "transform" }}
      className={`group relative flex h-9 items-center justify-center overflow-visible rounded-full focus:outline-none ${
        compact ? "w-[64px]" : "w-[68px]"
      } ${selected ? "z-50" : "z-10"}`}
    >
      {selected && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 rounded-full border-2 border-emerald-300/75 shadow-[0_0_0_4px_rgba(16,185,129,0.18)]"
        />
      )}

      {selected && showLiveMotionBadge && (
        <span className="pointer-events-none absolute bottom-full left-1/2 mb-1.5 flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-full border border-white/50 bg-zinc-950/95 px-1.5 py-1 text-[8px] font-semibold leading-none text-zinc-100 shadow-lg">
          <span className={`h-1.5 w-1.5 rounded-full ${motionBadge.dotClass}`} />
          <span>
            {resolvedMotion === "arrived"
              ? motionBadge.label
              : `${motionBadge.label} · ${displaySpeed} km/h`}
          </span>
        </span>
      )}

      <span
        aria-hidden="true"
        className={`relative flex h-8 items-center gap-1.5 rounded-full border px-2 shadow-lg transition-transform duration-150 group-hover:scale-105 group-active:scale-95 ${
          selected
            ? "border-emerald-200 bg-emerald-500 text-zinc-950 shadow-emerald-950/50"
            : "border-white bg-zinc-950 text-white shadow-black/45"
        }`}
      >
        <svg viewBox="0 0 24 24" className="h-[18px] w-[18px] shrink-0" fill="none">
          <path
            d="M5 16.5V6.8C5 5.25 6.25 4 7.8 4h8.4C17.75 4 19 5.25 19 6.8v9.7"
            fill="currentColor"
          />
          <path d="M7.5 6.5h9v5h-9z" fill={selected ? "#047857" : "#27272a"} />
          <path d="M7.5 13h2.7v2H7.5zm6.3 0h2.7v2h-2.7z" fill={selected ? "#d1fae5" : "#a1a1aa"} />
          <path d="M7 18h1.2v2H7zm8.8 0H17v2h-1.2z" fill="currentColor" />
          <path d="M3.5 10.5 5 11v3l-1.5.5zm15.5.5 1.5-.5v4l-1.5-.5z" fill={selected ? "#047857" : "#52525b"} />
        </svg>
        <span className={`h-4 w-px shrink-0 ${selected ? "bg-emerald-900/35" : "bg-white/25"}`} />
        <span className="whitespace-nowrap text-[10px] font-extrabold leading-none tracking-tight">
          {routeNumber}
        </span>
        <ArrowUp
          className="h-2.5 w-2.5 shrink-0"
          style={{ transform: `rotate(${Math.round(bearing)}deg)` }}
          strokeWidth={2.75}
        />
        <span
          className={`absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full border-2 ${
            selected ? "border-emerald-500" : "border-zinc-950"
          } ${STATUS_DOT_COLOR[severity]}`}
        />
      </span>
    </button>
  );
});
