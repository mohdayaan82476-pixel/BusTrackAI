"use client";

import React, { memo, useRef } from "react";
import { BusMotionState, BusStatusSeverity } from "@/types/transit";

export interface TopDownBusIconProps {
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

const STATUS_ACCENT: Record<BusStatusSeverity, string> = {
  on_time: "#10B981",
  minor_delay: "#F59E0B",
  heavy_delay: "#EF4444",
};

const MOTION_BADGE_CONFIG: Record<
  BusMotionState,
  { label: string; dotClass: string }
> = {
  moving: {
    label: "Moving",
    dotClass: "bg-emerald-400 animate-pulse",
  },
  slow_traffic: {
    label: "Slow Traffic",
    dotClass: "bg-amber-400",
  },
  stopped: {
    label: "Stopped",
    dotClass: "bg-rose-400",
  },
  arrived: {
    label: "Arrived",
    dotClass: "bg-emerald-400",
  },
};

function resolveMotionState(
  motionState: BusMotionState | undefined,
  speedKmh: number
): BusMotionState {
  if (motionState) return motionState;
  if (speedKmh < 1) return "stopped";
  if (speedKmh <= 10) return "slow_traffic";
  return "moving";
}

/**
 * Rapido-style top-down 2D rotating SVG bus marker (North = 0deg by default).
 * Only the SVG bus wrapper rotates along travel heading; route & motion micro-badges remain upright.
 */
export const TopDownBusIcon = memo(function TopDownBusIcon({
  routeNumber,
  severity,
  bearing = 0,
  speedKmh = 0,
  motionState,
  selected = false,
  compact = false,
  showLiveMotionBadge = true,
  onClick,
}: TopDownBusIconProps) {
  // Maintain shortest-arc continuous angle so 359deg -> 1deg never spins backward
  const unwrappedRef = useRef<number>(bearing);
  const prevRaw = unwrappedRef.current;
  const normPrev = ((prevRaw % 360) + 360) % 360;
  const normTarget = ((bearing % 360) + 360) % 360;
  const delta = ((normTarget - normPrev + 540) % 360) - 180;
  const continuousBearing = Math.round((prevRaw + delta) * 10) / 10;
  unwrappedRef.current = continuousBearing;

  const resolvedMotion = resolveMotionState(motionState, speedKmh);
  const badge = MOTION_BADGE_CONFIG[resolvedMotion];
  const displaySpeed =
    resolvedMotion === "stopped" || resolvedMotion === "arrived"
      ? 0
      : Math.max(1, Math.round(speedKmh));

  const svgWidth = selected ? 26 : compact ? 18 : 22;
  const svgHeight = selected ? 48 : compact ? 33 : 40;

  const bodyFill = selected ? "#10B981" : "#F4F4F5";
  const bodyStroke = selected ? "#047857" : "#D4D4D8";
  const mirrorFill = selected ? "#065F46" : "#3F3F46";
  const acFill = selected ? "#059669" : "#E4E4E7";
  const acStroke = selected ? "#34D399" : "#D4D4D8";
  const statusAccent = selected ? "#ECFDF5" : STATUS_ACCENT[severity];

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={selected ? `Selected Bus ${routeNumber}` : `Bus ${routeNumber}`}
      style={{ willChange: "transform" }}
      className={`group relative flex items-center justify-center focus:outline-none ${
        selected
          ? "scale-110 z-50"
          : "z-10 transition-transform duration-150 hover:scale-105 active:scale-95"
      }`}
    >
      {/* Upright floating live speed & motion micro-badge above selected bus */}
      {selected && showLiveMotionBadge && (
        <span className="pointer-events-none absolute bottom-full mb-1.5 left-1/2 -translate-x-1/2 flex items-center gap-1 whitespace-nowrap rounded-full border border-white/15 bg-zinc-950/95 px-2 py-0.5 text-[9px] font-semibold leading-none text-zinc-100 shadow-md">
          <span className={`h-1.5 w-1.5 rounded-full ${badge.dotClass}`} />
          <span>
            {resolvedMotion === "arrived"
              ? badge.label
              : `${badge.label} • ${displaySpeed} km/h`}
          </span>
        </span>
      )}

      {/* Subtle pulsing halo ring centered behind selected bus */}
      {selected && (
        <span className="pointer-events-none absolute inset-0 flex items-center justify-center">
          {resolvedMotion !== "stopped" && resolvedMotion !== "arrived" && (
            <span
              aria-hidden="true"
              className="absolute h-11 w-11 rounded-full bg-emerald-500/30 animate-ping"
              style={{ animationDuration: "2.1s" }}
            />
          )}
          <span
            aria-hidden="true"
            className="absolute h-9 w-9 rounded-full bg-emerald-500/20 ring-1 ring-emerald-400/45"
          />
        </span>
      )}

      {/* Rotating top-down 2D bus SVG wrapper ONLY */}
      <span
        style={{
          transform: `rotate(${continuousBearing}deg)`,
          transition: "transform 300ms linear",
          willChange: "transform",
        }}
        className="relative flex items-center justify-center"
      >
        <svg
          width={svgWidth}
          height={svgHeight}
          viewBox="0 0 28 52"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className="drop-shadow-[0_3px_4px_rgba(0,0,0,0.65)]"
        >
          {/* Side mirrors near front windshield */}
          <rect x="0.8" y="10.5" width="3" height="4.2" rx="1.2" fill={mirrorFill} />
          <rect x="24.2" y="10.5" width="3" height="4.2" rx="1.2" fill={mirrorFill} />

          {/* Main rounded top-down bus body */}
          <rect
            x="3.5"
            y="2"
            width="21"
            height="48"
            rx="6"
            fill={bodyFill}
            stroke={bodyStroke}
            strokeWidth="1.2"
          />

          {/* Subtle side window roof bevel lines */}
          <rect
            x="5.2"
            y="4"
            width="17.6"
            height="44"
            rx="4.4"
            stroke={selected ? "#34D399" : "#FFFFFF"}
            strokeOpacity={selected ? "0.45" : "0.65"}
            strokeWidth="0.7"
          />

          {/* Headlights at front corners (pointing North) */}
          <rect x="5.4" y="2.6" width="4" height="1.8" rx="0.9" fill="#FEF9C3" />
          <rect x="18.6" y="2.6" width="4" height="1.8" rx="0.9" fill="#FEF9C3" />

          {/* Dark panoramic front windshield */}
          <path
            d="M5.6 8.2C5.6 6.4 7.1 5.4 9.2 5.4H18.8C20.9 5.4 22.4 6.4 22.4 8.2L21.5 14.2C21.3 15.1 20.5 15.6 19.6 15.6H8.4C7.5 15.6 6.7 15.1 6.5 14.2L5.6 8.2Z"
            fill="#09090B"
          />
          {/* Subtle windshield glass reflection */}
          <path
            d="M7.6 7.4L12.5 7.4L9.2 13.8H7.8L7.6 7.4Z"
            fill="#FFFFFF"
            fillOpacity="0.18"
          />

          {/* Roof AC unit + status color accent */}
          <rect
            x="8"
            y="20"
            width="12"
            height="14"
            rx="2.6"
            fill={acFill}
            stroke={acStroke}
            strokeWidth="0.9"
          />
          <line
            x1="10"
            y1="23.5"
            x2="18"
            y2="23.5"
            stroke={selected ? "#064E3B" : "#A1A1AA"}
            strokeWidth="1"
            strokeLinecap="round"
          />
          <line
            x1="10"
            y1="26.5"
            x2="18"
            y2="26.5"
            stroke={selected ? "#064E3B" : "#A1A1AA"}
            strokeWidth="1"
            strokeLinecap="round"
          />
          {/* Status accent indicator strip */}
          <rect
            x="9.5"
            y="29.6"
            width="9"
            height="2.4"
            rx="1.2"
            fill={statusAccent}
          />

          {/* Compact rear window */}
          <rect x="7" y="43.5" width="14" height="3.6" rx="1.6" fill="#18181B" />

          {/* Rear tail lights */}
          <rect x="5.4" y="48.1" width="3.6" height="1.5" rx="0.75" fill="#EF4444" />
          <rect x="19" y="48.1" width="3.6" height="1.5" rx="0.75" fill="#EF4444" />
        </svg>
      </span>

      {/* Non-rotating upright route number micro-badge below bus icon */}
      <span
        className={`pointer-events-none absolute top-full mt-1 left-1/2 -translate-x-1/2 whitespace-nowrap rounded border px-1.5 py-0.5 font-bold leading-none shadow-sm ${
          selected
            ? "border-emerald-400/60 bg-zinc-950/95 text-[10px] text-emerald-300"
            : compact
              ? "border-white/15 bg-zinc-950/90 text-[9px] text-white"
              : "border-white/15 bg-zinc-950/90 text-[10px] text-white"
        }`}
      >
        {routeNumber}
      </span>
    </button>
  );
});
