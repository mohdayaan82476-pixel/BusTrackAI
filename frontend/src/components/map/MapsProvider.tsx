"use client";

import React, {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  APILoadingStatus,
  APIProvider,
  useApiLoadingStatus,
} from "@vis.gl/react-google-maps";
import { isUsableGoogleMapsKey } from "@/lib/mapsConfig";

export { isUsableGoogleMapsKey };

const BUILD_TIME_KEY =
  (
    process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY ||
    process.env.VITE_GOOGLE_MAPS_API_KEY ||
    ""
  ).trim();
const BUILD_TIME_MAP_ID =
  process.env.NEXT_PUBLIC_GOOGLE_MAPS_MAP_ID?.trim() || "DEMO_MAP_ID";

type MapsConsoleErrorKind = "quota" | "auth" | null;

interface SmartBusMapsWindow extends Window {
  gm_authFailure?: () => void;
  __smartbusGmpGuardsInstalled?: boolean;
  __smartbusLastMapsErrorKind?: MapsConsoleErrorKind;
  __smartbusLastMapsErrorAt?: number;
}

function installGlobalMapsErrorGuards(): void {
  if (typeof window === "undefined") return;
  const w = window as unknown as SmartBusMapsWindow;
  if (w.__smartbusGmpGuardsInstalled) return;
  w.__smartbusGmpGuardsInstalled = true;
  w.__smartbusLastMapsErrorKind = null;
  w.__smartbusLastMapsErrorAt = 0;

  const origError = console.error;
  console.error = (...args: unknown[]) => {
    origError.apply(console, args);
    const msg = args.map((a) => String(a)).join(" ");
    if (
      msg.includes("OverQuotaMapError") ||
      msg.includes("QuotaExceededError")
    ) {
      w.__smartbusLastMapsErrorKind = "quota";
      w.__smartbusLastMapsErrorAt = Date.now();
      window.dispatchEvent(new CustomEvent("gmp-quota-exceeded"));
    } else if (
      msg.includes("InvalidKeyMapError") ||
      msg.includes("ApiNotActivatedMapError") ||
      msg.includes("RefererNotAllowedMapError") ||
      msg.includes("DeletedApiProjectMapError") ||
      msg.includes("ExpiredKeyMapError")
    ) {
      w.__smartbusLastMapsErrorKind = "auth";
      w.__smartbusLastMapsErrorAt = Date.now();
      window.dispatchEvent(new CustomEvent("gmp-key-rejected"));
    }
  };

  const prevAuthFailure = w.gm_authFailure;
  w.gm_authFailure = () => {
    if (typeof prevAuthFailure === "function") {
      try {
        prevAuthFailure();
      } catch {
        // Ignore errors from any prior handler
      }
    }
    window.setTimeout(() => {
      const recentAuthError =
        w.__smartbusLastMapsErrorKind === "auth" &&
        Date.now() - (w.__smartbusLastMapsErrorAt ?? 0) < 1500;
      if (recentAuthError) {
        window.dispatchEvent(new CustomEvent("gmp-key-rejected"));
      } else {
        window.dispatchEvent(new CustomEvent("gmp-quota-exceeded"));
      }
    }, 40);
  };
}

// Tier 1 global listeners installed at client module load
installGlobalMapsErrorGuards();

function MapsStatusMonitor() {
  const status = useApiLoadingStatus();

  useEffect(() => {
    if (status === APILoadingStatus.AUTH_FAILURE && typeof window !== "undefined") {
      const w = window as unknown as SmartBusMapsWindow;
      const recentAuthError =
        w.__smartbusLastMapsErrorKind === "auth" &&
        Date.now() - (w.__smartbusLastMapsErrorAt ?? 0) < 3000;
      if (recentAuthError) {
        window.dispatchEvent(new CustomEvent("gmp-key-rejected"));
      } else if (w.__smartbusLastMapsErrorKind === "quota") {
        window.dispatchEvent(new CustomEvent("gmp-quota-exceeded"));
      }
    }
  }, [status]);

  return null;
}

interface MapsConfigContextValue {
  apiKey: string;
  mapId: string;
  hasUsableKey: boolean;
  configLoaded: boolean;
  keyRejected: boolean;
  quotaExceeded: boolean;
}

const MapsConfigContext = createContext<MapsConfigContextValue>({
  apiKey: BUILD_TIME_KEY,
  mapId: BUILD_TIME_MAP_ID,
  hasUsableKey: isUsableGoogleMapsKey(BUILD_TIME_KEY),
  configLoaded: isUsableGoogleMapsKey(BUILD_TIME_KEY),
  keyRejected: false,
  quotaExceeded: false,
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
  const seedKey = (
    isUsableGoogleMapsKey(initialApiKey) ? initialApiKey : BUILD_TIME_KEY
  ).trim();
  const seedMapId = (initialMapId || BUILD_TIME_MAP_ID).trim() || "DEMO_MAP_ID";

  const [apiKey, setApiKey] = useState(seedKey);
  const [mapId, setMapId] = useState(seedMapId);
  const [configLoaded, setConfigLoaded] = useState(() =>
    isUsableGoogleMapsKey(seedKey)
  );
  const [keyRejected, setKeyRejected] = useState(false);
  const [quotaExceeded, setQuotaExceeded] = useState(false);

  const apiKeyRef = useRef(apiKey);
  apiKeyRef.current = apiKey;
  const retriedRuntimeConfigRef = useRef(false);

  // Sync if server-rendered prop updates
  useEffect(() => {
    if (seedKey && seedKey !== apiKey) {
      setApiKey(seedKey);
      setKeyRejected(false);
      if (isUsableGoogleMapsKey(seedKey)) {
        setConfigLoaded(true);
      }
    }
    if (seedMapId && seedMapId !== mapId) {
      setMapId(seedMapId);
    }
  }, [seedKey, seedMapId, apiKey, mapId]);

  // Ensure listeners are attached and handle quota / invalid-key events
  useEffect(() => {
    installGlobalMapsErrorGuards();

    const handleQuotaExceeded = () => {
      setQuotaExceeded(true);
    };

    const handleKeyRejected = () => {
      if (!retriedRuntimeConfigRef.current) {
        retriedRuntimeConfigRef.current = true;
        void fetch("/api/config/maps", { cache: "no-store" })
          .then((res) => (res.ok ? res.json() : null))
          .then((data: { apiKey?: string; mapId?: string } | null) => {
            const nextKey = data?.apiKey?.trim() ?? "";
            if (
              isUsableGoogleMapsKey(nextKey) &&
              nextKey !== apiKeyRef.current
            ) {
              setApiKey(nextKey);
              if (data?.mapId?.trim()) {
                setMapId(data.mapId.trim());
              }
              setKeyRejected(false);
              setConfigLoaded(true);
              return;
            }
            setKeyRejected(true);
          })
          .catch(() => {
            setKeyRejected(true);
          });
      } else {
        setKeyRejected(true);
      }
    };

    window.addEventListener("gmp-quota-exceeded", handleQuotaExceeded);
    window.addEventListener("gmp-key-rejected", handleKeyRejected);
    return () => {
      window.removeEventListener("gmp-quota-exceeded", handleQuotaExceeded);
      window.removeEventListener("gmp-key-rejected", handleKeyRejected);
    };
  }, []);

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
          setKeyRejected(false);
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

  const hasUsableKey = isUsableGoogleMapsKey(apiKey) && !keyRejected;

  const ctxValue = useMemo(
    () => ({
      apiKey,
      mapId,
      hasUsableKey,
      configLoaded,
      keyRejected,
      quotaExceeded,
    }),
    [apiKey, mapId, hasUsableKey, configLoaded, keyRejected, quotaExceeded]
  );

  return (
    <MapsConfigContext.Provider value={ctxValue}>
      {quotaExceeded && (
        <div className="bg-amber-50 border-b border-amber-200 text-amber-900 px-4 py-2.5 text-xs md:text-sm text-center sticky top-0 z-50 shadow-sm shrink-0">
          <span>
            Google Maps Platform quota reached. If you are the app owner, visit{" "}
            <a
              href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-semibold text-amber-950 hover:text-amber-800"
            >
              maps developer site
            </a>{" "}
            for instructions to update your account.
          </span>
        </div>
      )}
      {hasUsableKey ? (
        <APIProvider
          key={apiKey}
          apiKey={apiKey}
          version="weekly"
          language="en"
          region="IN"
        >
          <MapsStatusMonitor />
          {children}
        </APIProvider>
      ) : (
        children
      )}
    </MapsConfigContext.Provider>
  );
}
