"use client";

import { memo } from "react";
import { BusTelemetry } from "@/types/transit";
import { formatRouteTitle, formatStopName } from "@/lib/formatTransit";
import { useSharedNow1s } from "@/lib/liveClock";
import { computeBusLiveAgeSec, formatTickingAge } from "@/lib/liveLatency";
import { useLocalCountdownEta } from "@/lib/localEta";
import {
  extractBusPingTimestampMs,
  isWaitingForNextGpsUpdate,
} from "@/lib/livePolling";
import {
  isUnverifiedVehicleCategory,
  NO_PLATE_REPORTED,
} from "@/lib/transitPlausibility";

interface BusCardProps {
  bus: BusTelemetry;
  selected?: boolean;
  onClick: () => void;
  compact?: boolean;
  lastFetchAtMs?: number | null;
  feedError?: boolean;
}

export const BusCard = memo(function BusCard({
  bus,
  selected = false,
  onClick,
  compact = false,
  lastFetchAtMs = null,
  feedError = false,
}: BusCardProps) {
  const now1sMs = useSharedNow1s();
  const routeLabel =
    (
      bus.displayedName ||
      bus.routeNumber ||
      bus.vehiclePlate ||
      (bus.id ? `ID ${bus.id}` : "ID")
    ).trim() || "ID";
  const plateLabel =
    bus.plateDisplay?.trim() ||
    bus.vehiclePlate?.trim() ||
    NO_PLATE_REPORTED;
  const { title } = formatRouteTitle(bus.routeName, bus.origin, bus.destination);
  const ageSec = computeBusLiveAgeSec(bus, now1sMs);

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
  const isUnverifiedVehicle = isUnverifiedVehicleCategory(category);
  const isSignalLost =
    !isNotInService && !isUnverifiedVehicle && serviceStatus === "signal_lost";
  const isUnmatched = bus.tripMatchMethod === "unmatched";
  const isExactTripMatch =
    !isUnverifiedVehicle &&
    (bus.tripMatchMethod === "exact_trip_id" ||
      bus.tripMatchMethod === "exact_trip_id_start_time");
  const isScheduledNotLiveGps =
    isExactTripMatch && (isSignalLost || isNotInService);
  const nearestStopLabel =
    bus.nearestStopName &&
    typeof bus.nearestStopDistanceM === "number" &&
    bus.nearestStopDistanceM <= 300
      ? formatStopName(bus.nearestStopName)
      : null;

  const showNextStop =
    !isNotInService &&
    !isParked &&
    !isUnverifiedVehicle &&
    !isUnmatched &&
    !isScheduledNotLiveGps &&
    Boolean(bus.nextStop?.trim());
  const nextStopLabel = showNextStop ? formatStopName(bus.nextStop) : "";

  // Only show delay when exact match, in service, and |delay| <= 45 min
  const hasPlausibleDelay =
    !isNotInService &&
    !isUnverifiedVehicle &&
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

  const etaPaused =
    isNotInService ||
    isParked ||
    isUnverifiedVehicle ||
    isSignalLost;
  const localEtaMins = useLocalCountdownEta(
    `${bus.id}:${bus.nextStop || "next"}`,
    etaPaused ? null : bus.etaMinutes,
    bus.speedKmh,
    etaPaused
  );

  const etaLabel =
    etaPaused || localEtaMins === null
      ? "—"
      : localEtaMins <= 0
        ? "Arriving"
        : `in ${localEtaMins} min`;

  return (
    <button
      type="button"
      onClick={onClick}
      className={`grid min-h-[88px] w-full grid-cols-[auto_minmax(0,1fr)_auto] gap-x-3 gap-y-1.5 rounded-card border p-3 text-left transition-colors duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand ${
        selected
          ? "border-line border-l-[3px] border-l-brand bg-brand-tint"
          : isNotInService || isUnverifiedVehicle || isParked
            ? "border-line bg-subtle/50 hover:bg-subtle"
            : "border-line bg-surface hover:bg-subtle/60"
      } ${compact ? "w-[300px] min-w-[300px] max-w-[300px] shrink-0" : ""}`}
    >
      {/* Row 1, Col 1: Route chip (auto-width, wraps cleanly up to 2 lines, no truncation) */}
      <div
        className={`inline-flex min-h-8 min-w-[56px] w-auto items-center justify-center rounded-chip px-2 py-1 text-center font-bold leading-[1.15] tabular-nums ${
          compact ? "max-w-[116px]" : "max-w-[140px]"
        } ${
          isNotInService || isUnverifiedVehicle || isParked
            ? "bg-subtle border border-line text-muted"
            : "bg-brand text-white"
        } ${
          routeLabel.length > 8
            ? "text-[11px]"
            : routeLabel.length > 5
              ? "text-[12px]"
              : "text-[14px]"
        }`}
      >
        <span className="max-w-full break-words whitespace-normal leading-[1.15]">
          {routeLabel}
        </span>
      </div>

      {/* Row 1, Col 2: Origin -> Destination (14px semibold, max 2 lines) */}
      <div className="min-w-0 self-start">
        <p
          className={`max-h-[38px] overflow-hidden break-words text-[14px] font-semibold leading-[19px] ${
            isNotInService || isUnverifiedVehicle ? "text-muted" : "text-ink"
          }`}
        >
          {title}
        </p>
      </div>

      {/* Row 1, Col 3: Right-aligned local-countdown ETA */}
      <div className="self-start text-right">
        <span
          className={`num-tick whitespace-nowrap text-[17px] font-bold leading-tight tabular-nums ${
            etaLabel === "—" ? "text-muted" : "text-ink"
          }`}
        >
          {etaLabel}
        </span>
      </div>

      {/* Row 2: Next stop / neutral status note + single canonical status */}
      <div className="col-span-3 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 pt-0.5">
        <span className="min-w-0 truncate text-[12px] text-muted">
          {isScheduledNotLiveGps
            ? "Scheduled · not live GPS"
            : isNotInService
              ? "Out of service · trip data not updated"
              : isParked
                ? bus.activeReason || "Parked / not moving"
                : isUnverifiedVehicle
                  ? category === "unknown_identity"
                    ? "Unknown identity · no trip, route, or plate"
                    : category === "moving_gps_only"
                      ? `Moving GPS-only · ${Math.round(bus.speedKmh)} km/h`
                      : bus.activeReason || "Unverified GPS"
                  : showNextStop
                    ? `Next: ${nextStopLabel}`
                    : isSignalLost
                      ? "Signal lost"
                      : bus.scheduleUnavailable || isUnmatched
                        ? "Schedule unavailable"
                        : `${bus.distanceKm.toFixed(1)} km away`}
        </span>

        <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[12px] font-semibold tabular-nums">
          {isNotInService ? (
            <span className="rounded-pill border border-line bg-subtle px-2 py-0.5 text-[11px] font-semibold text-muted">
              {isScheduledNotLiveGps ? "Scheduled · not live GPS" : "Out of service"}
            </span>
          ) : isParked ? (
            <span className="rounded-pill border border-line bg-subtle px-2 py-0.5 text-[11px] font-semibold text-muted">
              Parked
            </span>
          ) : isUnverifiedVehicle ? (
            <span className="rounded-pill border border-line bg-subtle px-2 py-0.5 text-[11px] font-semibold text-muted">
              Unverified
            </span>
          ) : isSignalLost ? (
            <span className="text-delay">Signal lost</span>
          ) : (
            <span className="inline-flex items-center gap-1 text-live">
              <span className="live-dot-pulse h-1.5 w-1.5 rounded-full bg-live" />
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

      {/* Row 3: Authentic plate (or No plate reported) + distance + ticking real GPS position age + optional <=300m nearest stop */}
      <div className="col-span-3 flex flex-col gap-0.5 text-[12px] text-muted tabular-nums">
        <div className="num-tick flex flex-wrap items-baseline gap-x-1 gap-y-0.5 whitespace-normal break-words leading-snug">
          <span
            className={
              plateLabel === NO_PLATE_REPORTED
                ? "text-muted"
                : "font-mono font-medium text-ink/80"
            }
          >
            {plateLabel}
          </span>
          <span aria-hidden="true">·</span>
          <span>{bus.distanceKm.toFixed(1)} km</span>
          <span aria-hidden="true">·</span>
          <span className="break-words">Updated {formatTickingAge(ageSec)}</span>
        </div>
        {nearestStopLabel && (
          <span className="break-words leading-snug text-[11px] text-muted">
            Last seen near {nearestStopLabel}
          </span>
        )}
        {!isNotInService &&
          !isParked &&
          isWaitingForNextGpsUpdate({
            lastFeedCheckedAtMs: lastFetchAtMs,
            busPingTsMs: extractBusPingTimestampMs(bus),
            nowMs: now1sMs,
            hasFeedError: feedError,
          }) && (
            <span className="break-words leading-snug text-[11px] text-muted">
              Waiting for the next GPS update from TGSRTC
            </span>
          )}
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
