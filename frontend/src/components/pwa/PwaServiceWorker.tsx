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

    const isLocalhost =
      window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1";
    const isSecure = window.location.protocol === "https:";
    if (!isLocalhost && !isSecure) return;

    void navigator.serviceWorker.register("/sw.js").catch(() => {
      // Ignore registration failure cleanly
    });
  }, []);

  return null;
}
