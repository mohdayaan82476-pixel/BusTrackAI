"use client";

import React, { use, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AnimatePresence, motion } from "framer-motion";
import {
  ArrowLeft,
  Bell,
  BellRing,
  Check,
  Clock,
  Layers,
  Sparkles,
} from "lucide-react";
import { useTransit } from "@/context/TransitContext";
import { fetchBusDetails } from "@/lib/api";
import { SmartBusMap } from "@/components/map/SmartBusMap";
import { NotificationsDrawer } from "@/components/modals/NotificationsDrawer";
import { BusStatusSeverity, BusTelemetry } from "@/types/transit";

const STATUS_TEXT_COLOR: Record<BusStatusSeverity, string> = {
  on_time: "text-[#10B981]",
  minor_delay: "text-[#F59E0B]",
  heavy_delay: "text-[#EF4444]",
};

const CONGESTION_BADGE: Record<"Low" | "Moderate" | "High", string> = {
  Low: "bg-emerald-500/15 text-[#10B981] border-emerald-500/30",
  Moderate: "bg-amber-500/15 text-[#F59E0B] border-amber-500/30",
  High: "bg-rose-500/15 text-[#EF4444] border-rose-500/30",
};

export default function BusDetailsPage({
  params,
}: {
  params: Promise<{ id: string[] }>;
}) {
  const { id } = use(params);
  const router = useRouter();
  const {
    buses,
    getBusById,
    notifiedBusIds,
    toggleNotifyBus,
    reports,
  } = useTransit();

  const decodedId = id.map(decodeURIComponent).join("/");
  const contextBus = getBusById(decodedId);
  const [fetchedBus, setFetchedBus] = useState<BusTelemetry | null>(null);

  useEffect(() => {
    let active = true;
    void fetchBusDetails(decodedId).then((res) => {
      if (active && res) setFetchedBus(res);
    });
    return () => {
      active = false;
    };
  }, [decodedId]);

  const bus = contextBus ?? fetchedBus ?? buses[1] ?? buses[0];

  const [notifOpen, setNotifOpen] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [showTraffic, setShowTraffic] = useState(true);

  const isAlertSet = notifiedBusIds.includes(bus.id);
  const hasUnreadBell = reports.length > 0 || notifiedBusIds.length > 0;

  const handleToggleNotify = () => {
    const added = toggleNotifyBus(bus.id);
    setToastMessage(
      added
        ? `Alert set: We'll notify you when Bus ${bus.routeNumber} is 5 mins away`
        : `Arrival alert turned off for Bus ${bus.routeNumber}`
    );
    setTimeout(() => setToastMessage(null), 2800);
  };

  return (
    <div className="relative flex h-[100dvh] sm:h-full w-full flex-col overflow-hidden bg-[#121212]">
      {/* Top Half: Dark-Mode Google Map with Route Polyline */}
      <div className="relative h-[42%] w-full shrink-0 overflow-hidden bg-[#121212]">
        <SmartBusMap
          buses={[bus]}
          focusBus={bus}
          selectedBusId={bus.id}
          showPolyline={true}
          showTraffic={showTraffic}
          center={{ lat: bus.lat, lng: bus.lng }}
          zoom={12.8}
          forceEmeraldFocusMarker={true}
          showMissingKeyBanner={false}
          mapInstanceId={`smartbus-detail-${bus.id}`}
        />

        {/* Floating Live Traffic Toggle */}
        <div className="pointer-events-none absolute bottom-6 right-4 z-30">
          <button
            type="button"
            onClick={() => setShowTraffic((prev) => !prev)}
            aria-label="Toggle live traffic layer"
            aria-pressed={showTraffic}
            title={showTraffic ? "Live Traffic: ON" : "Live Traffic: OFF"}
            className={`pointer-events-auto flex h-10 w-10 items-center justify-center rounded-full border bg-zinc-950/90 backdrop-blur-md shadow-lg transition-all hover:bg-zinc-900 active:scale-95 ${
              showTraffic
                ? "border-emerald-500/60 text-emerald-400 ring-1 ring-emerald-500/30"
                : "border-white/15 text-zinc-400"
            }`}
          >
            <Layers className="h-4 w-4" />
          </button>
        </div>

        {/* Floating Top Controls: Back (left) and Bell (right) */}
        <div className="pointer-events-none absolute inset-x-0 top-0 z-30 flex items-center justify-between px-4 pt-4">
          <button
            type="button"
            onClick={() => router.back()}
            aria-label="Back to map"
            className="pointer-events-auto flex h-10 w-10 items-center justify-center rounded-xl border border-[#2C2C2E] bg-[#1C1C1E] text-white shadow-md transition-colors hover:bg-[#2C2C2E] active:scale-95"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>

          <button
            type="button"
            onClick={() => setNotifOpen(true)}
            aria-label="Open notifications"
            className="pointer-events-auto relative flex h-10 w-10 items-center justify-center rounded-xl border border-[#2C2C2E] bg-[#1C1C1E] text-white shadow-md transition-colors hover:bg-[#2C2C2E] active:scale-95"
          >
            <Bell className="h-5 w-5" />
            {hasUnreadBell && (
              <span className="absolute right-2.5 top-2.5 h-2 w-2 rounded-full bg-[#10B981]" />
            )}
          </button>
        </div>
      </div>

      {/* Bottom Half: Clean Details Sheet (No bottom nav bar on this screen) */}
      <div className="relative z-20 -mt-3 flex flex-1 flex-col rounded-t-2xl border-t border-[#2C2C2E] bg-[#1C1C1E] px-5 pt-3 pb-6">
        {/* Handle */}
        <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-[#3A3A3C]" />

        {/* Header Row */}
        <div className="mb-5 flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            {/* Solid emerald badge with bus number inside */}
            <div className="flex h-10 min-w-[44px] shrink-0 items-center justify-center rounded-xl bg-[#10B981] px-2.5 text-sm font-bold text-[#09090B]">
              {bus.routeNumber}
            </div>

            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="h-2 w-2 shrink-0 rounded-full bg-[#10B981]" />
                <h1 className="truncate text-[16px] font-semibold text-white">
                  {bus.routeName}
                </h1>
              </div>
              <p className="mt-0.5 truncate text-xs text-[#A1A1AA]">
                {bus.corridor}
              </p>
            </div>
          </div>

          <div className="shrink-0 text-right">
            <span className="block text-[11px] font-medium text-[#A1A1AA]">
              Next Stop
            </span>
            <span className="text-[13px] font-semibold text-white">
              {bus.nextStop}
            </span>
          </div>
        </div>

        {/* Hero ETA Card */}
        <div className="mb-3.5 flex items-center justify-between rounded-xl border border-[#2C2C2E] bg-[#121212] p-4">
          <div>
            <span className="block text-[11px] font-semibold tracking-wider text-[#A1A1AA] uppercase">
              ESTIMATED ARRIVAL
            </span>
            <p className="mt-1 text-xl font-bold tracking-tight text-white">
              Arriving in {bus.etaMinutes} mins
            </p>
          </div>
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-[#2C2C2E] bg-[#1C1C1E] text-[#10B981]">
            <Clock className="h-5 w-5" />
          </div>
        </div>

        {/* 3-Column Metrics */}
        <div className="mb-3.5 grid grid-cols-3 gap-2.5">
          <div className="rounded-xl border border-[#2C2C2E] bg-[#121212] px-2.5 py-2.5 text-center">
            <span className="block text-[11px] font-medium text-[#A1A1AA]">
              Speed
            </span>
            <span className="mt-1 block text-sm font-bold text-white">
              {bus.speedKmh} km/h
            </span>
          </div>

          <div className="rounded-xl border border-[#2C2C2E] bg-[#121212] px-2.5 py-2.5 text-center">
            <span className="block text-[11px] font-medium text-[#A1A1AA]">
              Distance
            </span>
            <span className="mt-1 block text-sm font-bold text-white">
              {bus.distanceKm} km
            </span>
          </div>

          <div className="rounded-xl border border-[#2C2C2E] bg-[#121212] px-2.5 py-2.5 text-center">
            <span className="block text-[11px] font-medium text-[#A1A1AA]">
              Status
            </span>
            <span
              className={`mt-1 block text-sm font-bold ${
                STATUS_TEXT_COLOR[bus.severity]
              }`}
            >
              {bus.statusLabel}
            </span>
          </div>
        </div>

        {/* AI Delay Forecast Glassmorphic Card */}
        {(() => {
          const mlDelay =
            bus.mlPredictedDelayMins ??
            (bus.severity === "on_time"
              ? 0.8
              : bus.severity === "minor_delay"
                ? 5.5
                : 12.2);
          const congestion: "Low" | "Moderate" | "High" =
            bus.congestionLevel ??
            (mlDelay < 4 ? "Low" : mlDelay < 10 ? "Moderate" : "High");
          const confidencePct = Math.round((bus.mlConfidence ?? 0.92) * 100);

          return (
            <div className="mb-4 flex items-center justify-between rounded-xl border border-white/10 bg-zinc-950/80 px-3.5 py-2.5 backdrop-blur-md">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5 text-[#10B981]" />
                  <span className="text-[11px] font-semibold tracking-wide text-[#A1A1AA] uppercase">
                    AI Delay Forecast
                  </span>
                </div>
                <p className="mt-0.5 text-xs font-semibold text-white">
                  {mlDelay < 1
                    ? "Smooth corridor • Minimal delay"
                    : `+${mlDelay} mins predicted delay`}{" "}
                  <span className="font-normal text-[#A1A1AA]">
                    • {confidencePct}% conf.
                  </span>
                </p>
              </div>
              <span
                className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${CONGESTION_BADGE[congestion]}`}
              >
                {congestion}
              </span>
            </div>
          );
        })()}

        {/* Full-Width Emerald CTA Button with generous bottom safe-area padding */}
        <button
          type="button"
          onClick={handleToggleNotify}
          className={`mt-auto flex w-full items-center justify-center gap-2 rounded-xl py-4 text-[15px] font-bold transition-all active:scale-[0.99] ${
            isAlertSet
              ? "border border-[#10B981] bg-[#121212] text-[#10B981]"
              : "bg-[#10B981] text-[#09090B] hover:opacity-95"
          }`}
        >
          {isAlertSet ? (
            <>
              <Check className="h-5 w-5" strokeWidth={2.5} />
              <span>Alert Set ✓</span>
            </>
          ) : (
            <>
              <BellRing className="h-5 w-5" strokeWidth={2.2} />
              <span>Notify Me When 5 Mins Away</span>
            </>
          )}
        </button>
      </div>

      {/* Toast Feedback */}
      <AnimatePresence>
        {toastMessage && (
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 16 }}
            className="pointer-events-none absolute bottom-24 left-4 right-4 z-40 rounded-xl border border-[#2C2C2E] bg-[#121212] px-4 py-3 text-center text-xs font-medium text-white shadow-xl"
          >
            {toastMessage}
          </motion.div>
        )}
      </AnimatePresence>

      <NotificationsDrawer
        open={notifOpen}
        onClose={() => setNotifOpen(false)}
      />
    </div>
  );
}
