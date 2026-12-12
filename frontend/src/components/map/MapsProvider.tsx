"use client";

import React, { createContext, useContext, useEffect, useMemo, useState } from "react";
import { APIProvider } from "@vis.gl/react-google-maps";

const BUILD_TIME_KEY =
  process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY?.trim() || "";
const BUILD_TIME_MAP_ID =
  process.env.NEXT_PUBLIC_GOOGLE_MAPS_MAP_ID?.trim() || "DEMO_MAP_ID";

export function isUsableGoogleMapsKey(key = BUILD_TIME_KEY): boolean {
  const clean = key.trim();
  return (
    clean.length > 10 &&
    !clean.includes("your_google_maps_api_key") &&
    !clean.includes("YOUR_")
  );
}

interface MapsConfigContextValue {
  apiKey: string;
  mapId: string;
  hasUsableKey: boolean;
  configLoaded: boolean;
}

const MapsConfigContext = createContext<MapsConfigContextValue>({
  apiKey: BUILD_TIME_KEY,
  mapId: BUILD_TIME_MAP_ID,
  hasUsableKey: isUsableGoogleMapsKey(BUILD_TIME_KEY),
  configLoaded: isUsableGoogleMapsKey(BUILD_TIME_KEY),
});

export function useMapsConfig(): MapsConfigContextValue {
  return useContext(MapsConfigContext);
}

export function MapsProvider({
  children,
  initialApiKey = "",
  initialMapId = "",
}: {
  children: React.ReactNode;
  initialApiKey?: string;
  initialMapId?: string;
}) {
  const seedKey = (initialApiKey || BUILD_TIME_KEY).trim();
  const seedMapId = (initialMapId || BUILD_TIME_MAP_ID).trim() || "DEMO_MAP_ID";

  const [apiKey, setApiKey] = useState(seedKey);
  const [mapId, setMapId] = useState(seedMapId);
  const [configLoaded, setConfigLoaded] = useState(() =>
    isUsableGoogleMapsKey(seedKey)
  );

  // Sync if server-rendered prop updates
  useEffect(() => {
    if (seedKey && seedKey !== apiKey) {
      setApiKey(seedKey);
      if (isUsableGoogleMapsKey(seedKey)) {
        setConfigLoaded(true);
      }
    }
    if (seedMapId && seedMapId !== mapId) {
      setMapId(seedMapId);
    }
  }, [seedKey, seedMapId, apiKey, mapId]);

  // Runtime fetch from /api/config/maps if server secret wasn't inlined
  useEffect(() => {
    if (isUsableGoogleMapsKey(apiKey)) {
      setConfigLoaded(true);
      return;
    }
    let active = true;
    void fetch("/api/config/maps", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { apiKey?: string; mapId?: string } | null) => {
        if (!active || !data) return;
        if (data.apiKey && isUsableGoogleMapsKey(data.apiKey)) {
          setApiKey(data.apiKey.trim());
        }
        if (data.mapId && data.mapId.trim()) {
          setMapId(data.mapId.trim());
        }
      })
      .catch(() => {
        // Fallback grid remains active if no secret is set
      })
      .finally(() => {
        if (active) setConfigLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [apiKey]);

  const hasUsableKey = isUsableGoogleMapsKey(apiKey);

  const ctxValue = useMemo(
    () => ({ apiKey, mapId, hasUsableKey, configLoaded }),
    [apiKey, mapId, hasUsableKey, configLoaded]
  );

  return (
    <MapsConfigContext.Provider value={ctxValue}>
      {hasUsableKey ? (
        <APIProvider apiKey={apiKey} version="weekly" language="en" region="IN">
          {children}
        </APIProvider>
      ) : (
        children
      )}
    </MapsConfigContext.Provider>
  );
}
