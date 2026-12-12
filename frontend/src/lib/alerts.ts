"use client";

import { BusTelemetry } from "@/types/transit";

/**
 * Request browser notification permission if not yet decided.
 */
export async function requestNotificationPermission(): Promise<
  NotificationPermission | "unsupported"
> {
  if (typeof window === "undefined" || !("Notification" in window)) {
    return "unsupported";
  }
  if (Notification.permission === "default") {
    try {
      return await Notification.requestPermission();
    } catch {
      return Notification.permission;
    }
  }
  return Notification.permission;
}

/**
 * Play a short pleasant 3-note chime using Web Audio API (no external asset needed).
 */
export function playArrivalChime(): void {
  if (typeof window === "undefined") return;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!AudioCtx) return;

  try {
    const ctx = new AudioCtx();
    const notes = [523.25, 659.25, 783.99]; // C5 -> E5 -> G5
    const now = ctx.currentTime;

    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = now + idx * 0.11;
      const stop = start + 0.28;

      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, start);

      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.14, start + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, stop);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(stop);
    });

    setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 1000);
  } catch {
    // Ignore audio context autoplay blocks safely
  }
}

/**
 * Trigger real browser notification, Web Audio chime, and mobile vibration.
 */
export function triggerBusArrivalAlert(bus: BusTelemetry): void {
  if (typeof bus.etaMinutes !== "number" || !Number.isFinite(bus.etaMinutes)) {
    return;
  }
  const etaMins = Math.max(1, Math.round(bus.etaMinutes));
  const etaUnit = etaMins === 1 ? "min" : "mins";

  if (
    typeof window !== "undefined" &&
    "Notification" in window &&
    Notification.permission === "granted"
  ) {
    try {
      new Notification("SmartBus • Bus Arriving", {
        body: `Route ${bus.routeNumber} is ${etaMins} ${etaUnit} away from ${bus.nextStop || "your stop"}.`,
        icon: "/icons/icon-192.png",
        badge: "/icons/icon-192.png",
        tag: `smartbus-arrival-${bus.id}`,
      });
    } catch {
      // Fallback gracefully on platforms restricting direct Notification constructor
    }
  }

  playArrivalChime();

  if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
    try {
      navigator.vibrate([200, 100, 200]);
    } catch {
      // Ignore vibration errors
    }
  }
}
