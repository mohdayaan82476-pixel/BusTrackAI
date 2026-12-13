"use client";

import { useEffect, useRef } from "react";
import { useSharedNow1s } from "@/lib/liveClock";

export const LOCAL_ETA_STEP_MS = 30_000; // Update "in X min" every 30s between polls
export const MAX_UNEXPLAINED_ETA_JUMP_UP_MINS = 2;

export interface EtaTrackState {
  /** Smoothed base ETA (minutes) anchored at anchorMs. */
  smoothedBaseEtaMins: number;
  /** Timestamp (ms) when smoothedBaseEtaMins was anchored. */
  anchorMs: number;
  /** Last raw server ETA received. */
  lastServerEtaMins: number;
  /** Bus speed at last update so we know if the bus truly slowed. */
  lastSpeedKmh: number;
}

/**
 * Pure local ETA countdown + upward-jump damper:
 * - Between polls, counts down locally in 30s (0.5 min) steps while keeping clock time fixed.
 * - On new poll, eases to the new server ETA and never jumps up by > 2 min at once
 *   unless the bus truly slowed (speed dropped > 35% or speed < 8 km/h).
 */
export function computeLocalCountdownEta(
  state: EtaTrackState,
  nowMs: number
): number {
  const elapsedSteps = Math.max(
    0,
    Math.floor((nowMs - state.anchorMs) / LOCAL_ETA_STEP_MS)
  );
  const elapsedMins = elapsedSteps * 0.5;
  return Math.max(0, state.smoothedBaseEtaMins - elapsedMins);
}

export function reconcileServerEta(params: {
  prev: EtaTrackState | null;
  serverEtaMins: number;
  speedKmh: number;
  nowMs: number;
}): EtaTrackState {
  const { prev, serverEtaMins, speedKmh, nowMs } = params;
  const cleanServer = Math.max(0, serverEtaMins);

  if (!prev) {
    return {
      smoothedBaseEtaMins: cleanServer,
      anchorMs: nowMs,
      lastServerEtaMins: cleanServer,
      lastSpeedKmh: speedKmh,
    };
  }

  const currentDisplayed = computeLocalCountdownEta(prev, nowMs);
  const delta = cleanServer - currentDisplayed;

  const trulySlowed =
    speedKmh < 8 ||
    (prev.lastSpeedKmh >= 10 && speedKmh < prev.lastSpeedKmh * 0.65);

  let nextBase: number;
  if (delta > MAX_UNEXPLAINED_ETA_JUMP_UP_MINS && !trulySlowed) {
    // Cap upward jump to +2 min unless the bus genuinely slowed down
    nextBase = currentDisplayed + MAX_UNEXPLAINED_ETA_JUMP_UP_MINS;
  } else if (Math.abs(delta) <= 0.4) {
    // Tiny jitter: smoothly keep moving toward server value
    nextBase = currentDisplayed + delta * 0.6;
  } else {
    // Ease gently toward the new server ETA (75% blend on small shifts, exact on drops/slowdowns)
    nextBase =
      delta > 0 && !trulySlowed
        ? currentDisplayed + delta * 0.75
        : cleanServer;
  }

  return {
    smoothedBaseEtaMins: Math.max(0, Number(nextBase.toFixed(2))),
    anchorMs: nowMs,
    lastServerEtaMins: cleanServer,
    lastSpeedKmh: speedKmh,
  };
}

/**
 * Hook for a single bus ETA that counts down locally every 30s between polls
 * and smooths poll arrivals cleanly.
 */
export function useLocalCountdownEta(
  key: string,
  serverEtaMins: number | null,
  speedKmh: number,
  paused: boolean
): number | null {
  const nowMs = useSharedNow1s();
  const stateRef = useRef<{ key: string; track: EtaTrackState | null }>({
    key,
    track: null,
  });

  if (stateRef.current.key !== key) {
    stateRef.current = { key, track: null };
  }

  useEffect(() => {
    if (
      paused ||
      serverEtaMins === null ||
      !Number.isFinite(serverEtaMins)
    ) {
      if (serverEtaMins === null) {
        stateRef.current.track = null;
      }
      return;
    }
    const prev = stateRef.current.track;
    // Reconcile when server ETA actually changes or on first seed
    if (!prev || prev.lastServerEtaMins !== serverEtaMins) {
      stateRef.current.track = reconcileServerEta({
        prev,
        serverEtaMins,
        speedKmh,
        nowMs: Date.now(),
      });
    }
  }, [key, serverEtaMins, speedKmh, paused]);

  if (serverEtaMins === null || !Number.isFinite(serverEtaMins)) {
    return null;
  }
  if (paused) {
    return Math.max(0, Math.round(serverEtaMins));
  }

  const track =
    stateRef.current.track ??
    reconcileServerEta({
      prev: null,
      serverEtaMins,
      speedKmh,
      nowMs,
    });
  if (!stateRef.current.track) {
    stateRef.current.track = track;
  }

  return Math.max(0, Math.round(computeLocalCountdownEta(track, nowMs)));
}

/**
 * Hook for a map of stop ETAs (stopKey -> serverEtaMinutes) that count down locally
 * every 30s between polls while keeping clock times fixed.
 */
export function useLocalTimelineEtas(
  busId: string,
  stops: Array<{ key: string; etaMinutes: number | null }>,
  speedKmh: number,
  paused: boolean
): Map<string, number | null> {
  const nowMs = useSharedNow1s();
  const storeRef = useRef<{
    busId: string;
    tracks: Map<string, EtaTrackState>;
  }>({
    busId,
    tracks: new Map(),
  });

  if (storeRef.current.busId !== busId) {
    storeRef.current = { busId, tracks: new Map() };
  }

  const result = new Map<string, number | null>();
  const tracks = storeRef.current.tracks;

  for (const s of stops) {
    if (s.etaMinutes === null || !Number.isFinite(s.etaMinutes)) {
      result.set(s.key, null);
      continue;
    }
    if (paused) {
      result.set(s.key, Math.max(0, Math.round(s.etaMinutes)));
      continue;
    }
    const prev = tracks.get(s.key) ?? null;
    const track =
      !prev || prev.lastServerEtaMins !== s.etaMinutes
        ? reconcileServerEta({
            prev,
            serverEtaMins: s.etaMinutes,
            speedKmh,
            nowMs,
          })
        : prev;
    tracks.set(s.key, track);
    result.set(s.key, Math.max(0, Math.round(computeLocalCountdownEta(track, nowMs))));
  }

  return result;
}
