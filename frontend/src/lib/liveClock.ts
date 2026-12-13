"use client";

import { useSyncExternalStore } from "react";

let currentNowMs = Date.now();
let timerId: ReturnType<typeof setInterval> | null = null;
const subscribers = new Set<() => void>();
let visibilityBound = false;

function emitTick() {
  currentNowMs = Date.now();
  for (const fn of subscribers) {
    fn();
  }
}

function startTimer() {
  if (timerId !== null || typeof window === "undefined") return;
  if (typeof document !== "undefined" && document.hidden) return;
  currentNowMs = Date.now();
  timerId = setInterval(emitTick, 1000);
}

function stopTimer() {
  if (timerId !== null) {
    clearInterval(timerId);
    timerId = null;
  }
}

function handleVisibilityChange() {
  if (typeof document === "undefined") return;
  if (document.hidden) {
    stopTimer();
  } else if (subscribers.size > 0) {
    emitTick();
    startTimer();
  }
}

function subscribe(callback: () => void): () => void {
  subscribers.add(callback);
  if (typeof document !== "undefined" && !visibilityBound) {
    visibilityBound = true;
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }
  if (subscribers.size === 1) {
    startTimer();
  }

  return () => {
    subscribers.delete(callback);
    if (subscribers.size === 0) {
      stopTimer();
    }
  };
}

function getSnapshot(): number {
  return currentNowMs;
}

const SERVER_FALLBACK_MS = 0;
function getServerSnapshot(): number {
  return SERVER_FALLBACK_MS;
}

/**
 * One shared 1-second timer across all visible bus cards, detail views, and footers.
 * Automatically pauses when the tab is hidden and resumes immediately when visible.
 */
export function useSharedNow1s(): number {
  const now = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  return now || Date.now();
}
