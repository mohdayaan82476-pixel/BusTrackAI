import {
  BusMotionState,
  BusStatusSeverity,
  ServiceType,
} from "@/types/transit";

export const HYDERABAD_BOUNDS = {
  latMin: 17.15,
  latMax: 17.7,
  lonMin: 78.15,
  lonMax: 78.8,
} as const;

export const HYDERABAD_CENTER = {
  lat: 17.4375,
  lng: 78.4483,
} as const;

const IST_OFFSET_SECONDS = 5 * 3600 + 30 * 60; // UTC+05:30

export function isInHyderabadBounds(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= HYDERABAD_BOUNDS.latMin &&
    lat <= HYDERABAD_BOUNDS.latMax &&
    lng >= HYDERABAD_BOUNDS.lonMin &&
    lng <= HYDERABAD_BOUNDS.lonMax
  );
}

export function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const r = 6371.0;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

export function calculateBearing(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const phi1 = (lat1 * Math.PI) / 180;
  const phi2 = (lat2 * Math.PI) / 180;
  const dLon = ((lng2 - lng1) * Math.PI) / 180;
  const x = Math.sin(dLon) * Math.cos(phi2);
  const y =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLon);
  return Math.round(((Math.atan2(x, y) * 180) / Math.PI + 360) % 360);
}

export function classifyServiceType(
  routeShortName: string,
  routeLongName: string
): ServiceType {
  const text = `${routeShortName} ${routeLongName}`.toLowerCase();
  if (
    text.includes("pushpak") ||
    text.includes("airport") ||
    text.includes("rgia") ||
    /^a[jlmp]\b/i.test(routeShortName.trim())
  ) {
    return "pushpak";
  }
  if (
    text.includes("express") ||
    text.includes("metro") ||
    text.includes("ac") ||
    text.includes("vajra") ||
    text.includes("garuda") ||
    text.includes("super luxury") ||
    text.includes("rajdhani")
  ) {
    return "express";
  }
  return "ordinary";
}

export function getIstSecondsOfDay(nowMs = Date.now()): number {
  const istEpochSec = Math.floor(nowMs / 1000) + IST_OFFSET_SECONDS;
  return ((istEpochSec % 86400) + 86400) % 86400;
}

export function isNightServiceIST(nowMs = Date.now()): boolean {
  const hour = Math.floor(getIstSecondsOfDay(nowMs) / 3600);
  return hour >= 23 || hour < 5;
}

export function parseGtfsTimeToSec(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const parts = raw.trim().split(":");
  if (parts.length < 2) return null;
  const h = Number.parseInt(parts[0], 10);
  const m = Number.parseInt(parts[1], 10);
  const s = parts[2] ? Number.parseInt(parts[2], 10) : 0;
  if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s)) {
    return null;
  }
  return h * 3600 + m * 60 + s;
}

export function formatIstSecondsTo12h(totalSec: number): string {
  const norm = ((Math.round(totalSec) % 86400) + 86400) % 86400;
  const hour24 = Math.floor(norm / 3600);
  const minute = Math.floor((norm % 3600) / 60);
  const meridiem = hour24 >= 12 ? "PM" : "AM";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${String(minute).padStart(2, "0")} ${meridiem}`;
}

export function formatUnixToIst12h(unixSec: number): string {
  const istSecOfDay = ((Math.round(unixSec) + IST_OFFSET_SECONDS) % 86400 + 86400) % 86400;
  return formatIstSecondsTo12h(istSecOfDay);
}

/**
 * Classifies schedule delay without ever stating or speculating on a cause.
 */
export function classifyDelay(delayMinutes: number): {
  severity: BusStatusSeverity;
  statusLabel: string;
} {
  const rounded = Math.round(delayMinutes);
  if (rounded >= 6) {
    return { severity: "heavy_delay", statusLabel: `Delayed ${rounded} min` };
  }
  if (rounded >= 2) {
    return { severity: "minor_delay", statusLabel: `${rounded} min late` };
  }
  return { severity: "on_time", statusLabel: "On Time" };
}

export function classifyMotionState(
  speedKmh: number,
  distanceToFinalStopKm?: number
): BusMotionState {
  if (
    typeof distanceToFinalStopKm === "number" &&
    distanceToFinalStopKm <= 0.08 &&
    speedKmh <= 5
  ) {
    return "arrived";
  }
  if (speedKmh < 2) {
    return "stopped";
  }
  if (speedKmh < 12) {
    return "slow_traffic";
  }
  return "moving";
}

/**
 * Computes live ETA in minutes.
 * Returns null when an ETA cannot be computed (e.g. vehicle speed is 0/unavailable and no
 * TripUpdate arrival timestamp exists). Never fabricates a fallback ETA or cites a delay cause.
 */
export function computeEtaMinutes(params: {
  distanceKm: number;
  speedKmh: number | null;
  tripUpdateArrivalUnix?: number | null;
  nowUnix: number;
  roadFactor?: number;
}): number | null {
  const {
    distanceKm,
    speedKmh,
    tripUpdateArrivalUnix,
    nowUnix,
    roadFactor = 1.22,
  } = params;

  if (
    typeof tripUpdateArrivalUnix === "number" &&
    Number.isFinite(tripUpdateArrivalUnix) &&
    tripUpdateArrivalUnix > 0
  ) {
    const diffSec = tripUpdateArrivalUnix - nowUnix;
    const diffMins = Math.round(diffSec / 60);
    if (diffSec >= 30 && diffMins <= 240) {
      return Math.max(1, diffMins);
    }
    if (diffSec >= -30 && diffSec < 30 && distanceKm <= 0.15) {
      return 0;
    }
  }

  if (!Number.isFinite(distanceKm) || distanceKm < 0) {
    return null;
  }

  if (distanceKm <= 0.08) {
    return 0;
  }

  if (speedKmh === null || !Number.isFinite(speedKmh) || speedKmh < 2) {
    return null;
  }

  const boundedSpeed = Math.min(65, Math.max(4, speedKmh));
  const roadDistKm = distanceKm * roadFactor;
  return Math.max(1, Math.round((roadDistKm / boundedSpeed) * 60));
}

export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[.'’]/g, "")
    .replace(/[-_,/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
