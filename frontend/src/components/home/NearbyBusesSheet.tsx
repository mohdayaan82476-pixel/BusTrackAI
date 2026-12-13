"use client";

import { useEffect, useRef, useState } from "react";
import { motion, PanInfo, useReducedMotion } from "framer-motion";
import {
  AlertCircle,
  CalendarClock,
  ChevronDown,
  ChevronUp,
  Expand,
  Plane,
  RefreshCw,
} from "lucide-react";
import { BusTelemetry, ServiceFilterChip } from "@/types/transit";
import { BusCard, BusCardSkeleton } from "./BusCard";
import { ServiceFilterChips } from "./ServiceFilterChips";
import { FeedCheckedFooter } from "./FeedCheckedFooter";
import { InlineBusDetailView } from "@/components/bus/InlineBusDetailView";

type SheetSnap = "peek" | "half" | "full";

interface NearbyBusesSheetProps {
  buses: BusTelemetry[];
  selectedBusId: string | null;
  onSelectBus: (bus: BusTelemetry) => void;
  activeFilter: ServiceFilterChip;
  onSelectFilter: (filter: ServiceFilterChip) => void;
  filterCounts: {
    city: number;
    pushpak: number;
    intercity: number;
  };
  isNightServiceIST?: boolean;
  loadingLiveFeed?: boolean;
  feedError?: boolean;
  feedErrorReason?: string | null;
  onRetry?: () => void;
  onExpandArea?: () => void;
  onViewMorningSchedule?: () => void;
  detailMode?: "live" | "scheduled" | null;
  detailBusId?: string | null;
  detailRouteId?: string | null;
  onCloseDetail?: () => void;
  onRoutePathReady?: (bus: BusTelemetry) => void;
  onScrollFreezeChange?: (frozen: boolean) => void;
  showOutOfService?: boolean;
  onToggleOutOfService?: (show: boolean) => void;
  outOfServiceCount?: number;
  showUnverified?: boolean;
  onToggleUnverified?: (show: boolean) => void;
  unverifiedCount?: number;
  isUpdatingFeed?: boolean;
  lastFetchAtMs?: number | null;
}

const SNAP_HEIGHT: Record<SheetSnap, string> = {
  peek: "25dvh",
  half: "50dvh",
  full: "90dvh",
};

export function NearbyBusesSheet({
  buses,
  selectedBusId,
  onSelectBus,
  activeFilter,
  onSelectFilter,
  filterCounts,
  isNightServiceIST = false,
  loadingLiveFeed = false,
  feedError = false,
  feedErrorReason = null,
  onRetry,
  onExpandArea,
  onViewMorningSchedule,
  detailMode = null,
  detailBusId = null,
  detailRouteId = null,
  onCloseDetail,
  onRoutePathReady,
  onScrollFreezeChange,
  showOutOfService = false,
  onToggleOutOfService,
  outOfServiceCount = 0,
  showUnverified = false,
  onToggleUnverified,
  unverifiedCount = 0,
  isUpdatingFeed = false,
  lastFetchAtMs = null,
}: NearbyBusesSheetProps) {
  const prefersReducedMotion = useReducedMotion();
  const [snap, setSnap] = useState<SheetSnap>("half");
  const [debouncedCount, setDebouncedCount] = useState<number>(buses.length);
  const listRef = useRef<HTMLDivElement | null>(null);
  const savedScrollRef = useRef<number>(0);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (debouncedCount === 0 && buses.length > 0) {
      setDebouncedCount(buses.length);
      return;
    }
    const t = setTimeout(() => setDebouncedCount(buses.length), 300);
    return () => clearTimeout(t);
  }, [buses.length, debouncedCount]);

  useEffect(() => {
    if (detailMode) {
      if (snap === "peek") setSnap("half");
    } else if (listRef.current && savedScrollRef.current > 0) {
      const top = savedScrollRef.current;
      requestAnimationFrame(() => {
        if (listRef.current) listRef.current.scrollTop = top;
      });
    }
  }, [detailMode, snap]);

  useEffect(() => {
    return () => {
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    };
  }, []);

  const handleDragStart = () => {
    onScrollFreezeChange?.(true);
  };

  const handleDragEnd = (
    _event: MouseEvent | TouchEvent | PointerEvent,
    info: PanInfo
  ) => {
    if (info.offset.y < -40 || info.velocity.y < -280) {
      setSnap((prev) => (prev === "peek" ? "half" : "full"));
    } else if (info.offset.y > 40 || info.velocity.y > 280) {
      setSnap((prev) => (prev === "full" ? "half" : "peek"));
    }
    setTimeout(() => onScrollFreezeChange?.(false), 300);
  };

  const toggleSnap = () => {
    setSnap((prev) =>
      prev === "peek" ? "half" : prev === "half" ? "full" : "peek"
    );
  };

  const handleListScroll = () => {
    if (listRef.current) {
      savedScrollRef.current = listRef.current.scrollTop;
    }
    onScrollFreezeChange?.(true);
    if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = setTimeout(() => {
      onScrollFreezeChange?.(false);
    }, 800);
  };

  return (
    <motion.section
      aria-label="Nearby Buses"
      drag="y"
      dragConstraints={{ top: 0, bottom: 0 }}
      dragElastic={0.14}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      animate={{ height: SNAP_HEIGHT[snap] }}
      transition={{ type: "spring", damping: 30, stiffness: 320 }}
      className="relative z-30 flex max-h-[calc(100dvh-64px)] w-full shrink-0 flex-col rounded-t-[16px] border-t border-line bg-surface shadow-float"
    >
      {/* Grabber Handle */}
      <button
        type="button"
        onClick={toggleSnap}
        aria-label="Resize nearby buses sheet"
        className="mx-auto flex min-h-[28px] w-24 shrink-0 items-center justify-center pt-1"
      >
        <span className="h-1 w-10 rounded-full bg-line" />
      </button>

      {detailMode ? (
        <InlineBusDetailView
          mode={detailMode}
          busId={detailBusId ?? undefined}
          routeIdOrNumber={detailRouteId ?? undefined}
          onBack={() => onCloseDetail?.()}
          onSelectBus={onSelectBus}
          onRoutePathReady={onRoutePathReady}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col px-4 pb-2">
          {/* Horizontally Scrollable Filter Chips (36px height, 12px gap) */}
          <div className="mb-2 shrink-0">
            <ServiceFilterChips
              activeFilter={activeFilter}
              onSelectFilter={onSelectFilter}
              counts={filterCounts}
            />
          </div>

          {/* Sheet Header */}
          <div className="mb-2 flex shrink-0 items-center justify-between gap-2">
            <button
              type="button"
              onClick={toggleSnap}
              className="flex min-h-[36px] min-w-0 items-center gap-1.5 text-left"
            >
              <h2 className="truncate text-[14px] font-semibold text-ink tabular-nums">
                {debouncedCount} {debouncedCount === 1 ? "bus" : "buses"} nearby
              </h2>
              {isUpdatingFeed && (
                <span className="inline-flex shrink-0 items-center rounded-pill border border-line bg-subtle px-1.5 py-0.5 text-[10px] font-medium text-muted">
                  Updating...
                </span>
              )}
              {snap === "full" ? (
                <ChevronDown className="h-4 w-4 shrink-0 text-muted" />
              ) : (
                <ChevronUp className="h-4 w-4 shrink-0 text-muted" />
              )}
            </button>
          </div>

          {/* Visibility toggles (hidden by default) */}
          {((onToggleUnverified && (unverifiedCount > 0 || showUnverified)) ||
            (onToggleOutOfService && (outOfServiceCount > 0 || showOutOfService))) && (
            <div
              onPointerDown={(e) => e.stopPropagation()}
              className="mb-2 flex shrink-0 flex-wrap items-center gap-1.5"
            >
              {onToggleUnverified && (unverifiedCount > 0 || showUnverified) && (
                <label className="flex cursor-pointer items-center gap-1.5 rounded-chip border border-line bg-canvas px-2 py-1 text-[11px] font-medium text-muted">
                  <input
                    type="checkbox"
                    checked={showUnverified}
                    onChange={(e) => onToggleUnverified(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-line accent-brand"
                  />
                  <span className="whitespace-nowrap">
                    Show unverified vehicles
                    {unverifiedCount > 0 ? ` (${unverifiedCount})` : ""}
                  </span>
                </label>
              )}
              {onToggleOutOfService && (outOfServiceCount > 0 || showOutOfService) && (
                <label className="flex cursor-pointer items-center gap-1.5 rounded-chip border border-line bg-canvas px-2 py-1 text-[11px] font-medium text-muted">
                  <input
                    type="checkbox"
                    checked={showOutOfService}
                    onChange={(e) => onToggleOutOfService(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-line accent-brand"
                  />
                  <span className="whitespace-nowrap">
                    Out of service
                    {outOfServiceCount > 0 ? ` (${outOfServiceCount})` : ""}
                  </span>
                </label>
              )}
            </div>
          )}

          {/* Scrollable Bus List / States */}
          <div
            ref={listRef}
            onScroll={handleListScroll}
            onPointerDown={(e) => e.stopPropagation()}
            className="thin-scrollbar min-h-0 flex-1 space-y-2 overflow-y-auto pb-1"
          >
            {loadingLiveFeed && buses.length === 0 ? (
              <>
                <BusCardSkeleton />
                <BusCardSkeleton />
                <BusCardSkeleton />
              </>
            ) : feedError && buses.length === 0 ? (
              <div className="rounded-card border border-line bg-canvas p-4 text-center">
                <AlertCircle className="mx-auto mb-2 h-6 w-6 text-heavy" />
                <p className="text-[14px] font-semibold text-ink">
                  Unable to reach live transit feed
                </p>
                <p className="mt-1 text-[12px] text-muted">
                  {feedErrorReason || "Check your connection and try loading TGSRTC buses again."}
                </p>
                {onRetry && (
                  <button
                    type="button"
                    onClick={onRetry}
                    className="mt-3 inline-flex min-h-[44px] items-center justify-center gap-2 rounded-card bg-brand px-4 py-2 text-[13px] font-semibold text-white transition-colors hover:bg-brand-hover"
                  >
                    <RefreshCw className="h-4 w-4" />
                    <span>Retry</span>
                  </button>
                )}
              </div>
            ) : buses.length === 0 ? (
              <div className="rounded-card border border-line bg-canvas p-4 text-center">
                <p className="text-[14px] font-semibold text-ink">
                  No live buses right now
                </p>
                <p className="mt-1 text-[12px] text-muted">
                  Try widening your search radius or checking scheduled departures.
                </p>
                <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                  {onToggleUnverified && !showUnverified && unverifiedCount > 0 && (
                    <button
                      type="button"
                      onClick={() => onToggleUnverified(true)}
                      className="inline-flex min-h-[44px] items-center gap-1.5 rounded-card border border-line bg-surface px-3.5 py-2 text-[13px] font-semibold text-ink shadow-card hover:bg-subtle"
                    >
                      <span>Show unverified vehicles ({unverifiedCount})</span>
                    </button>
                  )}
                  {onToggleOutOfService && !showOutOfService && outOfServiceCount > 0 && (
                    <button
                      type="button"
                      onClick={() => onToggleOutOfService(true)}
                      className="inline-flex min-h-[44px] items-center gap-1.5 rounded-card border border-line bg-surface px-3.5 py-2 text-[13px] font-semibold text-ink shadow-card hover:bg-subtle"
                    >
                      <span>Show out of service ({outOfServiceCount})</span>
                    </button>
                  )}
                  {onExpandArea && (
                    <button
                      type="button"
                      onClick={onExpandArea}
                      className="inline-flex min-h-[44px] items-center gap-1.5 rounded-card border border-line bg-surface px-3.5 py-2 text-[13px] font-semibold text-ink shadow-card hover:bg-subtle"
                    >
                      <Expand className="h-4 w-4 text-brand" />
                      <span>Widen Search (60 km)</span>
                    </button>
                  )}
                  {activeFilter !== "pushpak" && isNightServiceIST && (
                    <button
                      type="button"
                      onClick={() => onSelectFilter("pushpak")}
                      className="inline-flex min-h-[44px] items-center gap-1.5 rounded-card border border-line bg-surface px-3.5 py-2 text-[13px] font-semibold text-ink shadow-card hover:bg-subtle"
                    >
                      <Plane className="h-4 w-4 text-brand" />
                      <span>24/7 Airport Buses</span>
                    </button>
                  )}
                  {onViewMorningSchedule && (
                    <button
                      type="button"
                      onClick={onViewMorningSchedule}
                      className="inline-flex min-h-[44px] items-center gap-1.5 rounded-card bg-brand px-3.5 py-2 text-[13px] font-semibold text-white hover:bg-brand-hover"
                    >
                      <CalendarClock className="h-4 w-4" />
                      <span>Morning Schedule</span>
                    </button>
                  )}
                </div>
              </div>
            ) : (
              buses.map((bus) => (
                <motion.div
                  key={bus.id}
                  layout="position"
                  initial={prefersReducedMotion ? false : { opacity: 0 }}
                  animate={{ opacity: 1 }}
                  transition={{
                    duration: prefersReducedMotion ? 0 : 0.24,
                    ease: "easeOut",
                  }}
                >
                  <BusCard
                    bus={bus}
                    selected={selectedBusId === bus.id}
                    lastFetchAtMs={lastFetchAtMs}
                    feedError={feedError}
                    onClick={() => {
                      if (listRef.current) {
                        savedScrollRef.current = listRef.current.scrollTop;
                      }
                      onSelectBus(bus);
                    }}
                  />
                </motion.div>
              ))
            )}
          </div>
          <div className="-mx-4 -mb-2 mt-1">
            <FeedCheckedFooter
              lastFetchAtMs={lastFetchAtMs}
              isUpdatingFeed={isUpdatingFeed}
            />
          </div>
        </div>
      )}
    </motion.section>
  );
}
