"use client";

import React, { memo, useRef } from "react";
import { BusMotionState, BusStatusSeverity } from "@/types/transit";

export interface TopDownBusIconProps {
  routeNumber: string;
  severity: BusStatusSeverity;
  bearing?: number;
  speedKmh?: number;
  motionState?: BusMotionState;
  brandColor?: string;
  selected?: boolean;
  dimmed?: boolean;
  compact?: boolean;
  showLiveMotionBadge?: boolean;
  onClick?: () => void;
}

const STATUS_DOT: Record<BusStatusSeverity, string> = {
  on_time: "#15803D",
  minor_delay: "#D97706",
  heavy_delay: "#DC2626",
};

const MOTION_BADGE_CONFIG: Record<
  BusMotionState,
  { label: string; dotColor: string }
> = {
  moving: {
    label: "Live",
    dotColor: "#15803D",
  },
  slow_traffic: {
    label: "Slow",
    dotColor: "#D97706",
  },
  stopped: {
    label: "Stopped",
    dotColor: "#DC2626",
  },
  arrived: {
    label: "Arrived",
    dotColor: "#15803D",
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
 * Clean top-down 2D rotating bus marker (North = 0deg by default).
 * Zero neon glow; uses flat TGSRTC brand colors and upright route & live speed tags.
 */
export const TopDownBusIcon = memo(function TopDownBusIcon({
  routeNumber,
  severity,
  bearing = 0,
  speedKmh = 0,
  motionState,
  brandColor = "#B91C1C",
  selected = false,
  dimmed = false,
  compact = false,
  showLiveMotionBadge = true,
  onClick,
}: TopDownBusIconProps) {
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
  const svgHeight = selected ? 46 : compact ? 32 : 38;

  const bodyFill = selected ? brandColor : "#FFFFFF";
  const bodyStroke = selected ? "#FFFFFF" : brandColor;
  const mirrorFill = selected ? "#111827" : "#4B5563";
  const acFill = selected ? "rgba(255,255,255,0.22)" : "#F1F3F5";
  const acStroke = selected ? "rgba(255,255,255,0.5)" : "#D1D5DB";
  const statusAccent = selected ? "#FFFFFF" : STATUS_DOT[severity];

  const containerClass = `group relative flex items-center justify-center focus:outline-none transition-opacity duration-150 ${
    selected ? "scale-110 z-20 opacity-100" : dimmed ? "z-10 opacity-45" : "z-10 opacity-100"
  }`;

  const content = (
    <>
      {selected && showLiveMotionBadge && (
        <span className="pointer-events-none absolute bottom-full mb-1.5 left-1/2 -translate-x-1/2 flex items-center gap-1.5 whitespace-nowrap rounded-full border border-line bg-surface px-2 py-0.5 text-[10px] font-semibold leading-none text-ink shadow-float tabular-nums">
          <span
            className="h-1.5 w-1.5 rounded-full"
            style={{ backgroundColor: badge.dotColor }}
          />
          <span>
            {resolvedMotion === "arrived"
              ? badge.label
              : `${badge.label} • ${displaySpeed} km/h`}
          </span>
        </span>
      )}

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
          className="drop-shadow-[0_2px_4px_rgba(0,0,0,0.35)]"
        >
          <rect x="0.8" y="10.5" width="3" height="4.2" rx="1.2" fill={mirrorFill} />
          <rect x="24.2" y="10.5" width="3" height="4.2" rx="1.2" fill={mirrorFill} />

          <rect
            x="3.5"
            y="2"
            width="21"
            height="48"
            rx="6"
            fill={bodyFill}
            stroke={bodyStroke}
            strokeWidth={selected ? "1.6" : "1.5"}
          />

          <path
            d="M5.6 8.2C5.6 6.4 7.1 5.4 9.2 5.4H18.8C20.9 5.4 22.4 6.4 22.4 8.2L21.5 14.2C21.3 15.1 20.5 15.6 19.6 15.6H8.4C7.5 15.6 6.7 15.1 6.5 14.2L5.6 8.2Z"
            fill="#111827"
          />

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
          <rect
            x="9.5"
            y="29.6"
            width="9"
            height="2.4"
            rx="1.2"
            fill={statusAccent}
          />

          <rect x="7" y="43.5" width="14" height="3.6" rx="1.6" fill="#1F2937" />
          <rect x="5.4" y="48.1" width="3.6" height="1.5" rx="0.75" fill="#DC2626" />
          <rect x="19" y="48.1" width="3.6" height="1.5" rx="0.75" fill="#DC2626" />
        </svg>
      </span>

      <span
        style={
          selected
            ? { backgroundColor: brandColor, color: "#FFFFFF", borderColor: brandColor }
            : undefined
        }
        className={`pointer-events-none absolute top-full mt-1 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-md border px-1.5 py-0.5 font-bold leading-none shadow-card tabular-nums ${
          selected
            ? "text-[10px]"
            : compact
              ? "border-line bg-surface text-ink text-[9px]"
              : "border-line bg-surface text-ink text-[10px]"
        }`}
      >
        {routeNumber}
      </span>
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-label={selected ? `Selected Bus ${routeNumber}` : `Bus ${routeNumber}`}
        className={containerClass}
      >
        {content}
      </button>
    );
  }

  return (
    <div
      aria-label={selected ? `Selected Bus ${routeNumber}` : `Bus ${routeNumber}`}
      className={containerClass}
    >
      {content}
    </div>
  );
});
