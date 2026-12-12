"use client";

import { useEffect, useRef, useState } from "react";
import { BusMotionState, BusTelemetry, LatLng } from "@/types/transit";

export interface SmoothBusEntry {
  startLat: number;
  startLng: number;
  targetLat: number;
  targetLng: number;
  currentLat: number;
  currentLng: number;
  startTime: number;
  durationMs: number;
  bearing: number;
  targetBearing: number;
  speedKmh: number;
  motionState?: BusMotionState;
  lastUpdateTs: number;
  lastServerTimestamp: number | null;
  destPoint: LatLng | null;
  nextStopPoint: LatLng | null;
  routeEndPoint: LatLng | null;
  routePath: LatLng[];
}

export interface SmoothBusPoint {
  lat: number;
  lng: number;
  bearing: number;
  speedKmh: number;
  motionState?: BusMotionState;
}

const EARTH_RADIUS_KM = 6371.0;
const JUMP_SNAP_KM = 0.5; // 500 meters: snap immediately on trip reset/large jump
const MIN_DISPLACEMENT_KM = 0.005; // 5 meters
const BACKWARD_HOLD_METERS = 25;
const STOP_APPROACH_METERS = 60;
const MIN_DEAD_RECKON_SPEED_KMH = 5;
const MIN_DEG_DELTA = 0.000005;
const MAX_DEAD_RECKON_SEC = 5.0;
const DEAD_RECKON_FACTOR = 0.7;
const DEFAULT_DURATION_MS = 4500;
const STATE_SYNC_INTERVAL_MS = 50; // ~20fps smooth React state flush

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  return haversineKm(lat1, lng1, lat2, lng2) * 1000;
}

function computeBearingDeg(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const phi1 = (lat1 * Math.PI) / 180;
  const phi2 = (lat2 * Math.PI) / 180;
  const dLam = ((lng2 - lng1) * Math.PI) / 180;
  const y = Math.sin(dLam) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLam);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function lerpAngleShortest(fromDeg: number, toDeg: number, t: number): number {
  const delta = ((toDeg - fromDeg + 540) % 360) - 180;
  return (fromDeg + delta * t + 360) % 360;
}

function isBehindHeading(
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
  bearingDeg: number
): boolean {
  const dLat = toLat - fromLat;
  const dLng = (toLng - fromLng) * Math.cos((fromLat * Math.PI) / 180);
  const brngRad = (bearingDeg * Math.PI) / 180;
  const forwardDot = dLat * Math.cos(brngRad) + dLng * Math.sin(brngRad);
  return forwardDot < 0;
}

function parseServerTs(updatedAt: string | undefined): number | null {
  if (!updatedAt) return null;
  const parsed = Date.parse(updatedAt);
  return Number.isNaN(parsed) ? null : parsed;
}

function extractRouteAnchors(bus: BusTelemetry): {
  destPoint: LatLng | null;
  nextStopPoint: LatLng | null;
  routeEndPoint: LatLng | null;
} {
  const stops = bus.stops;
  const routeEndPoint =
    bus.routePath.length > 0 ? bus.routePath[bus.routePath.length - 1] : null;
  const destStop = stops.length > 0 ? stops[stops.length - 1] : null;
  const destPoint = destStop
    ? { lat: destStop.lat, lng: destStop.lng }
    : routeEndPoint;

  const matchedNext = stops.find(
    (s) => s.name.trim().toLowerCase() === bus.nextStop.trim().toLowerCase()
  );
  const nextStop = matchedNext ?? stops[0] ?? null;
  const nextStopPoint = nextStop
    ? { lat: nextStop.lat, lng: nextStop.lng }
    : null;

  return { destPoint, nextStopPoint, routeEndPoint };
}

function extrapolateForward(
  lat: number,
  lng: number,
  bearingDeg: number,
  speedKmh: number,
  extraSec: number
): LatLng {
  const distKm = ((DEAD_RECKON_FACTOR * speedKmh) / 3600) * extraSec;
  const brngRad = (bearingDeg * Math.PI) / 180;
  const latRad = (lat * Math.PI) / 180;
  const dLat = (distKm / EARTH_RADIUS_KM) * Math.cos(brngRad) * (180 / Math.PI);
  const dLng =
    ((distKm / (EARTH_RADIUS_KM * Math.max(0.2, Math.cos(latRad)))) *
      Math.sin(brngRad) *
      180) /
    Math.PI;
  return { lat: lat + dLat, lng: lng + dLng };
}

function isNearTerminalOrStop(entry: SmoothBusEntry): boolean {
  if (
    entry.destPoint &&
    haversineMeters(
      entry.targetLat,
      entry.targetLng,
      entry.destPoint.lat,
      entry.destPoint.lng
    ) <= STOP_APPROACH_METERS
  ) {
    return true;
  }
  if (
    entry.nextStopPoint &&
    haversineMeters(
      entry.targetLat,
      entry.targetLng,
      entry.nextStopPoint.lat,
      entry.nextStopPoint.lng
    ) <= STOP_APPROACH_METERS
  ) {
    return true;
  }
  if (
    entry.routeEndPoint &&
    haversineMeters(
      entry.targetLat,
      entry.targetLng,
      entry.routeEndPoint.lat,
      entry.routeEndPoint.lng
    ) <= STOP_APPROACH_METERS
  ) {
    return true;
  }
  return false;
}

function clampAgainstEnd(proj: LatLng, entry: SmoothBusEntry): LatLng {
  const boundary = entry.destPoint ?? entry.routeEndPoint;
  if (!boundary) return proj;

  const distTargetToBoundary = haversineMeters(
    entry.targetLat,
    entry.targetLng,
    boundary.lat,
    boundary.lng
  );
  const distTargetToProj = haversineMeters(
    entry.targetLat,
    entry.targetLng,
    proj.lat,
    proj.lng
  );

  // Never extrapolate past destination or route end
  if (distTargetToProj >= distTargetToBoundary) {
    return boundary;
  }

  // Also ensure projection stays between target and boundary (positive dot product)
  const cosLat = Math.cos((entry.targetLat * Math.PI) / 180);
  const toEndLat = boundary.lat - entry.targetLat;
  const toEndLng = (boundary.lng - entry.targetLng) * cosLat;
  const projToEndLat = boundary.lat - proj.lat;
  const projToEndLng = (boundary.lng - proj.lng) * cosLat;
  if (toEndLat * projToEndLat + toEndLng * projToEndLng <= 0) {
    return boundary;
  }

  return proj;
}

/**
 * Provides smooth 20fps state-synced vehicle coordinates & heading interpolation
 * with anti-backward GPS drift protection, server-timestamp ordering, and clamped dead-reckoning.
 */
export function useSmoothBusPositions(
  buses: BusTelemetry[]
): Map<string, SmoothBusPoint> {
  const stateMapRef = useRef<Map<string, SmoothBusEntry>>(new Map());
  const lastEmittedRef = useRef<Map<string, SmoothBusPoint>>(new Map());
  const [positions, setPositions] = useState<Map<string, SmoothBusPoint>>(() => {
    const init = new Map<string, SmoothBusPoint>();
    for (const b of buses) {
      const initDest = extractRouteAnchors(b).destPoint;
      const initArrived =
        b.motionState === "arrived" ||
        (initDest !== null &&
          haversineMeters(b.lat, b.lng, initDest.lat, initDest.lng) <= 40 &&
          b.speedKmh <= 5);
      init.set(b.id, {
        lat: initArrived && initDest ? initDest.lat : b.lat,
        lng: initArrived && initDest ? initDest.lng : b.lng,
        bearing: b.bearing,
        speedKmh: initArrived ? 0 : b.speedKmh,
        motionState: initArrived ? "arrived" : b.motionState,
      });
    }
    return init;
  });

  useEffect(() => {
    const now = performance.now();
    const map = stateMapRef.current;
    const activeIds = new Set<string>();
    let snappedImmediate = false;

    for (const bus of buses) {
      activeIds.add(bus.id);
      const existing = map.get(bus.id);
      const serverTs = parseServerTs(bus.updatedAt);
      const anchors = extractRouteAnchors(bus);
      const arrivedAtDest =
        bus.motionState === "arrived" ||
        (anchors.destPoint !== null &&
          haversineMeters(
            bus.lat,
            bus.lng,
            anchors.destPoint.lat,
            anchors.destPoint.lng
          ) <= 40 &&
          bus.speedKmh <= 5);
      const resolvedMotionState: BusMotionState | undefined = arrivedAtDest
        ? "arrived"
        : bus.motionState;
      const resolvedLat =
        arrivedAtDest && anchors.destPoint ? anchors.destPoint.lat : bus.lat;
      const resolvedLng =
        arrivedAtDest && anchors.destPoint ? anchors.destPoint.lng : bus.lng;
      const resolvedSpeed = arrivedAtDest ? 0 : bus.speedKmh;

      if (!existing) {
        map.set(bus.id, {
          startLat: resolvedLat,
          startLng: resolvedLng,
          targetLat: resolvedLat,
          targetLng: resolvedLng,
          currentLat: resolvedLat,
          currentLng: resolvedLng,
          startTime: now,
          durationMs: DEFAULT_DURATION_MS,
          bearing: bus.bearing,
          targetBearing: bus.bearing,
          speedKmh: resolvedSpeed,
          motionState: resolvedMotionState,
          lastUpdateTs: now,
          lastServerTimestamp: serverTs,
          ...anchors,
          routePath: bus.routePath,
        });
        snappedImmediate = true;
        continue;
      }

      // Ignore stale/duplicate server pings (older than or equal to last processed timestamp)
      if (
        serverTs !== null &&
        existing.lastServerTimestamp !== null &&
        serverTs <= existing.lastServerTimestamp
      ) {
        continue;
      }

      const jumpFromCurrentKm = haversineKm(
        existing.currentLat,
        existing.currentLng,
        resolvedLat,
        resolvedLng
      );
      const jumpFromCurrentMeters = jumpFromCurrentKm * 1000;

      // Snap immediately if trip reset / large jump (> 500m) or arrived at destination
      if (jumpFromCurrentKm > JUMP_SNAP_KM || resolvedMotionState === "arrived") {
        map.set(bus.id, {
          startLat: resolvedLat,
          startLng: resolvedLng,
          targetLat: resolvedLat,
          targetLng: resolvedLng,
          currentLat: resolvedLat,
          currentLng: resolvedLng,
          startTime: now,
          durationMs: DEFAULT_DURATION_MS,
          bearing: bus.bearing,
          targetBearing: bus.bearing,
          speedKmh: resolvedSpeed,
          motionState: resolvedMotionState,
          lastUpdateTs: now,
          lastServerTimestamp: serverTs ?? existing.lastServerTimestamp,
          ...anchors,
          routePath: bus.routePath,
        });
        snappedImmediate = true;
        continue;
      }

      // Hold current position on small backward GPS drift (< 25m) or jitter while stopped
      const isBackwardDrift =
        jumpFromCurrentMeters < BACKWARD_HOLD_METERS &&
        isBehindHeading(
          existing.currentLat,
          existing.currentLng,
          bus.lat,
          bus.lng,
          existing.bearing
        );
      const isStoppedJitter =
        (bus.motionState === "stopped" || bus.speedKmh < 1) &&
        jumpFromCurrentMeters < BACKWARD_HOLD_METERS;

      if (isBackwardDrift || isStoppedJitter) {
        existing.startLat = existing.currentLat;
        existing.startLng = existing.currentLng;
        existing.targetLat = existing.currentLat;
        existing.targetLng = existing.currentLng;
        existing.startTime = now;
        existing.speedKmh = bus.speedKmh;
        existing.motionState = bus.motionState;
        existing.lastUpdateTs = now;
        existing.lastServerTimestamp = serverTs ?? existing.lastServerTimestamp;
        existing.destPoint = anchors.destPoint;
        existing.nextStopPoint = anchors.nextStopPoint;
        existing.routeEndPoint = anchors.routeEndPoint;
        existing.routePath = bus.routePath;
        continue;
      }

      const targetMovedKm = haversineKm(
        existing.targetLat,
        existing.targetLng,
        bus.lat,
        bus.lng
      );

      if (targetMovedKm > MIN_DISPLACEMENT_KM) {
        const pingInterval = now - existing.lastUpdateTs;
        const durationMs =
          pingInterval > 800 && pingInterval < 20000
            ? Math.max(3200, Math.min(8000, pingInterval * 0.95))
            : DEFAULT_DURATION_MS;

        const computedBearing =
          jumpFromCurrentKm > MIN_DISPLACEMENT_KM
            ? computeBearingDeg(
                existing.currentLat,
                existing.currentLng,
                bus.lat,
                bus.lng
              )
            : bus.bearing;

        existing.startLat = existing.currentLat;
        existing.startLng = existing.currentLng;
        existing.targetLat = bus.lat;
        existing.targetLng = bus.lng;
        existing.startTime = now;
        existing.durationMs = durationMs;
        existing.targetBearing = computedBearing;
        existing.speedKmh = bus.speedKmh;
        existing.motionState = bus.motionState;
        existing.lastUpdateTs = now;
        existing.lastServerTimestamp = serverTs ?? existing.lastServerTimestamp;
        existing.destPoint = anchors.destPoint;
        existing.nextStopPoint = anchors.nextStopPoint;
        existing.routeEndPoint = anchors.routeEndPoint;
        existing.routePath = bus.routePath;
      } else {
        existing.speedKmh = bus.speedKmh;
        existing.motionState = bus.motionState;
        existing.lastServerTimestamp = serverTs ?? existing.lastServerTimestamp;
        existing.destPoint = anchors.destPoint;
        existing.nextStopPoint = anchors.nextStopPoint;
        existing.routeEndPoint = anchors.routeEndPoint;
        existing.routePath = bus.routePath;
      }
    }

    let pruned = false;
    for (const id of Array.from(map.keys())) {
      if (!activeIds.has(id)) {
        map.delete(id);
        pruned = true;
      }
    }

    if (snappedImmediate || pruned || lastEmittedRef.current.size !== map.size) {
      const snapshot = new Map<string, SmoothBusPoint>();
      for (const [id, entry] of map.entries()) {
        snapshot.set(id, {
          lat: entry.currentLat,
          lng: entry.currentLng,
          bearing: entry.bearing,
          speedKmh: entry.speedKmh,
          motionState: entry.motionState,
        });
      }
      lastEmittedRef.current = snapshot;
      setPositions(snapshot);
    }
  }, [buses]);

  useEffect(() => {
    let rafId = 0;
    let lastSyncTs = 0;
    let running = false;

    const tick = (now: number) => {
      if (typeof document !== "undefined" && document.hidden) {
        running = false;
        return;
      }

      const map = stateMapRef.current;

      for (const entry of map.values()) {
        if (entry.motionState === "arrived") {
          entry.currentLat = entry.targetLat;
          entry.currentLng = entry.targetLng;
          continue;
        }

        const elapsed = Math.max(0, now - entry.startTime);

        if (elapsed < entry.durationMs) {
          const t = elapsed / entry.durationMs;
          entry.currentLat =
            entry.startLat + (entry.targetLat - entry.startLat) * t;
          entry.currentLng =
            entry.startLng + (entry.targetLng - entry.startLng) * t;
          entry.bearing = lerpAngleShortest(
            entry.bearing,
            entry.targetBearing,
            Math.min(1, t * 0.35 + 0.08)
          );
        } else {
          const extraSec = (elapsed - entry.durationMs) / 1000;
          const canDeadReckon =
            entry.speedKmh >= MIN_DEAD_RECKON_SPEED_KMH &&
            entry.motionState !== "stopped" &&
            !isNearTerminalOrStop(entry) &&
            extraSec <= MAX_DEAD_RECKON_SEC;

          if (canDeadReckon) {
            const rawProj = extrapolateForward(
              entry.targetLat,
              entry.targetLng,
              entry.targetBearing,
              entry.speedKmh,
              extraSec
            );
            const clamped = clampAgainstEnd(rawProj, entry);
            entry.currentLat = clamped.lat;
            entry.currentLng = clamped.lng;
            entry.bearing = lerpAngleShortest(
              entry.bearing,
              entry.targetBearing,
              0.2
            );
          } else {
            // Stop cleanly at target coordinate (never overshoot into dead-reckoning)
            entry.currentLat = entry.targetLat;
            entry.currentLng = entry.targetLng;
          }
        }
      }

      if (now - lastSyncTs >= STATE_SYNC_INTERVAL_MS) {
        const prevEmitted = lastEmittedRef.current;
        let hasSignificantDelta = prevEmitted.size !== map.size;

        if (!hasSignificantDelta) {
          for (const [id, entry] of map.entries()) {
            const prev = prevEmitted.get(id);
            const bearingDelta = prev
              ? Math.abs(((entry.bearing - prev.bearing + 540) % 360) - 180)
              : 0;
            if (
              !prev ||
              Math.abs(entry.currentLat - prev.lat) >= MIN_DEG_DELTA ||
              Math.abs(entry.currentLng - prev.lng) >= MIN_DEG_DELTA ||
              bearingDelta >= 1.5
            ) {
              hasSignificantDelta = true;
              break;
            }
          }
        }

        if (hasSignificantDelta) {
          lastSyncTs = now;
          const snapshot = new Map<string, SmoothBusPoint>();
          for (const [id, entry] of map.entries()) {
            snapshot.set(id, {
              lat: entry.currentLat,
              lng: entry.currentLng,
              bearing: entry.bearing,
              speedKmh: entry.speedKmh,
              motionState: entry.motionState,
            });
          }
          lastEmittedRef.current = snapshot;
          setPositions(snapshot);
        }
      }

      rafId = requestAnimationFrame(tick);
    };

    const startLoop = () => {
      if (running) return;
      if (typeof document !== "undefined" && document.hidden) return;
      running = true;
      rafId = requestAnimationFrame(tick);
    };

    const handleVisibility = () => {
      if (document.hidden) {
        if (rafId) cancelAnimationFrame(rafId);
        running = false;
      } else {
        startLoop();
      }
    };

    startLoop();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibility);
    }

    return () => {
      running = false;
      if (rafId) cancelAnimationFrame(rafId);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibility);
      }
    };
  }, []);

  return positions;
}
