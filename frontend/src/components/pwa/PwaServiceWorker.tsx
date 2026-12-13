"use client";

import { useEffect } from "react";

/**
 * Registers SmartBus AI's static-shell PWA service worker on the client.
 */
export function PwaServiceWorker() {
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      !("serviceWorker" in navigator)
    ) {
      return;
    }

    if (process.env.NODE_ENV !== "production") {
      try {
        void navigator.serviceWorker
          .getRegistrations()
          .then((regs) => Promise.all(regs.map((r) => r.unregister())))
          .catch(() => {});
      } catch {
        // Ignore SecurityError in sandboxed iframes
      }
      try {
        if ("caches" in window) {
          void caches
            .keys()
            .then((keys) =>
              Promise.all(
                keys
                  .filter((k) => k.startsWith("smartbus-shell-"))
                  .map((k) => caches.delete(k))
              )
            )
            .catch(() => {});
        }
      } catch {
        // Ignore cache access restrictions in sandboxed iframes
      }
      return;
    }

    const isLocalhost =
      window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1";
    const isSecure = window.location.protocol === "https:";
    if (!isLocalhost && !isSecure) return;

    try {
      void navigator.serviceWorker.register("/sw.js").catch(() => {
        // Ignore registration failure cleanly
      });
    } catch {
      // Ignore SecurityError in sandboxed iframes
    }
  }, []);

  return null;
}
