"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { motion, PanInfo } from "framer-motion";
import { Bus, ChevronUp, ChevronDown } from "lucide-react";
import { BusStatusSeverity, BusTelemetry } from "@/types/transit";
import { HorizontalScrollStrip } from "@/components/ui/HorizontalScrollStrip";

interface NearbyBusesSheetProps {
  buses: BusTelemetry[];
  selectedBusId: string | null;
  onSelectBus: (bus: BusTelemetry) => void;
}

const BADGE_STYLE: Record<BusStatusSeverity, string> = {
  on_time: "bg-[#10B981] text-[#09090B]",
  minor_delay: "bg-[#F59E0B] text-[#09090B]",
  heavy_delay: "bg-[#EF4444] text-white",
};

const ETA_COLOR: Record<BusStatusSeverity, string> = {
  on_time: "text-[#10B981]",
  minor_delay: "text-[#F59E0B]",
  heavy_delay: "text-[#EF4444]",
};

const PILL_STYLE: Record<BusStatusSeverity, string> = {
  on_time: "bg-[#10B981]/15 text-[#10B981]",
  minor_delay: "bg-[#F59E0B]/15 text-[#F59E0B]",
  heavy_delay: "bg-[#EF4444]/15 text-[#EF4444]",
};

export function NearbyBusesSheet({
  buses,
  selectedBusId,
  onSelectBus,
}: NearbyBusesSheetProps) {
  const router = useRouter();
  const [expanded, setExpanded] = useState(false);

  const handleDragEnd = (
    _event: MouseEvent | TouchEvent | PointerEvent,
    info: PanInfo
  ) => {
    if (info.offset.y < -35 || info.velocity.y < -250) {
      setExpanded(true);
    } else if (info.offset.y > 35 || info.velocity.y > 250) {
      setExpanded(false);
    }
  };

  return (
    <motion.section
      aria-label="Nearby Buses"
      drag="y"
      dragConstraints={{ top: 0, bottom: 0 }}
      dragElastic={0.18}
      onDragEnd={handleDragEnd}
      animate={{ height: expanded ? 300 : 176 }}
      transition={{ type: "spring", damping: 28, stiffness: 320 }}
      className="relative z-30 flex w-full shrink-0 flex-col rounded-t-2xl border-t border-[#2C2C2E] bg-[#1C1C1E] px-4 pt-2 pb-2.5"
    >
      {/* Drag Handle */}
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-label={expanded ? "Collapse nearby buses" : "Expand nearby buses"}
        className="mx-auto mb-2 flex w-16 flex-col items-center justify-center py-0.5"
      >
        <span className="h-1 w-10 rounded-full bg-[#3A3A3C]" />
      </button>

      {/* Sheet Header */}
      <div className="mb-2 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <h2 className="text-[15px] font-semibold text-white">Nearby Buses</h2>
          {expanded ? (
            <ChevronDown className="h-4 w-4 text-[#A1A1AA]" />
          ) : (
            <ChevronUp className="h-4 w-4 text-[#A1A1AA]" />
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <span className="h-1.5 w-1.5 rounded-full bg-[#10B981]" />
          <span className="text-xs font-medium text-[#A1A1AA]">
            Live feeds active
          </span>
        </div>
      </div>

      {/* Horizontal Scrollable Cards */}
      <HorizontalScrollStrip
        ariaLabel="Nearby Buses Carousel"
        scrollStep={274}
        showArrows={true}
        className="gap-3 pb-1"
      >
        {buses.map((bus) => {
          const isSelected = selectedBusId === bus.id;
          return (
            <motion.div
              key={bus.id}
              whileTap={{ scale: 0.98 }}
              onClick={() => {
                onSelectBus(bus);
                router.push(`/bus/${encodeURIComponent(bus.id)}`);
              }}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelectBus(bus);
                  router.push(`/bus/${encodeURIComponent(bus.id)}`);
                }
              }}
              className={`w-[262px] min-w-[262px] max-w-[262px] shrink-0 cursor-grab active:cursor-grabbing rounded-xl border bg-[#121212] p-3.5 transition-colors ${
                isSelected
                  ? "border-[#10B981]"
                  : "border-[#2C2C2E] hover:border-[#3F3F46]"
              }`}
            >
              <div className="mb-2.5 flex items-center justify-between">
                <span
                  className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-bold ${
                    BADGE_STYLE[bus.severity]
                  }`}
                >
                  <Bus className="h-3.5 w-3.5" strokeWidth={2.4} />
                  <span>{bus.routeNumber}</span>
                </span>
                <span
                  className={`text-sm font-bold ${ETA_COLOR[bus.severity]}`}
                >
                  {bus.etaMinutes} min
                </span>
              </div>

              <p className="truncate text-sm font-semibold text-white">
                {bus.routeName}
              </p>

              <div className="mt-2.5 flex items-center justify-between text-xs">
                <span className="text-[#A1A1AA]">
                  {bus.distanceKm} km away
                </span>
                <span
                  className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                    PILL_STYLE[bus.severity]
                  }`}
                >
                  {bus.statusLabel}
                </span>
              </div>
            </motion.div>
          );
        })}
      </HorizontalScrollStrip>

      {/* Extra details visible when sheet is dragged/expanded upward */}
      {expanded && (
        <div className="mt-3 flex-1 space-y-2 overflow-y-auto border-t border-[#2C2C2E] pt-3">
          <p className="text-[11px] font-semibold tracking-wider text-[#A1A1AA] uppercase">
            Next Corridor Arrivals
          </p>
          {buses.slice(0, 3).map((bus) => (
            <button
              key={`row-${bus.id}`}
              type="button"
              onClick={() => router.push(`/bus/${encodeURIComponent(bus.id)}`)}
              className="flex w-full items-center justify-between rounded-xl border border-[#2C2C2E] bg-[#121212] px-3 py-2 text-left hover:border-[#3F3F46]"
            >
              <div className="min-w-0 flex-1 pr-2">
                <p className="truncate text-xs font-semibold text-white">
                  {bus.routeNumber} • {bus.nextStop}
                </p>
                <p className="text-[11px] text-[#A1A1AA]">
                  {bus.speedKmh} km/h • {bus.occupancy} occupancy
                </p>
              </div>
              <span className={`text-xs font-bold ${ETA_COLOR[bus.severity]}`}>
                {bus.etaMinutes}m
              </span>
            </button>
          ))}
        </div>
      )}
    </motion.section>
  );
}
