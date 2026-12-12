"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { BellRing, Info, X } from "lucide-react";
import { triggerBusArrivalAlert } from "@/lib/alerts";
import {
  AppSettings,
  BusTelemetry,
  CrowdReport,
  ReportIssueType,
  ServiceFilterChip,
  VoiceLanguage,
} from "@/types/transit";
import {
  fetchBusDetailsWithOutcome,
  fetchCrowdReports,
  fetchNearbyBuses,
  submitCrowdReport,
  subscribeLiveBuses,
} from "@/lib/api";

const WATCHED_BUSES_STORAGE_KEY = "smartbus_watched_buses_v1";
const THEME_STORAGE_KEY = "smartbus_theme_v1";
const SIGNAL_HOLD_WINDOW_MS = 120_000; // Keep missing selected bus for 2 minutes before toast

export type AppTheme = "light" | "dark";

interface ArrivalBannerState {
  busId: string;
  routeNumber: string;
  etaMinutes: number;
  nextStop: string;
}

interface TransitContextValue {
  theme: AppTheme;
  setTheme: (theme: AppTheme) => void;
  toggleTheme: () => void;
  buses: BusTelemetry[];
  pushpakBuses: BusTelemetry[];
  activeFilter: ServiceFilterChip;
  setActiveFilter: (filter: ServiceFilterChip) => void;
  isNightServiceIST: boolean;
  dataSource: "live_tgsrtc" | "simulator" | "offline";
  loadingLiveFeed: boolean;
  feedError: boolean;
  retryLiveFeed: () => Promise<void>;
  selectedBusId: string | null;
  setSelectedBusId: (id: string | null) => void;
  pinnedBus: BusTelemetry | null;
  pinBus: (bus: BusTelemetry) => void;
  clearPinnedBus: () => void;
  setListScrollFrozen: (frozen: boolean) => void;
  resortBusList: () => void;
  favorites: string[];
  toggleFavorite: (busId: string) => void;
  notifiedBusIds: string[];
  toggleNotifyBus: (busId: string) => boolean;
  reports: CrowdReport[];
  addReport: (payload: {
    busId: string;
    routeNumber: string;
    issueType: ReportIssueType;
    comment?: string;
  }) => Promise<CrowdReport>;
  settings: AppSettings;
  updateSettings: (patch: Partial<AppSettings>) => void;
  voiceOpen: boolean;
  setVoiceOpen: (open: boolean) => void;
  voiceLanguage: VoiceLanguage;
  setVoiceLanguage: (lang: VoiceLanguage) => void;
  getBusById: (id: string) => BusTelemetry | undefined;
  refreshNearbyAt: (lat: number, lng: number, radiusKm?: number) => Promise<void>;
  ensureBusInList: (bus: BusTelemetry) => void;
  activeArrivalBanner: ArrivalBannerState | null;
  dismissArrivalBanner: () => void;
  signalToastMessage: string | null;
  dismissSignalToast: () => void;
}

const DEFAULT_SETTINGS: AppSettings = {
  liveUpdatesEnabled: true,
  voiceAudioReply: true,
  alertThresholdMins: 5,
  defaultLanguage: "EN",
  compactMarkers: false,
};

function compareNullableEta(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

function sanitizeIncomingFleet(list: BusTelemetry[]): BusTelemetry[] {
  const fresh = list.filter(
    (b) => typeof b.gpsAgeSeconds !== "number" || b.gpsAgeSeconds <= 300
  );
  const byVehicle = new Map<string, BusTelemetry>();
  for (const bus of fresh) {
    const key = bus.id.trim();
    if (!key) continue;
    const prev = byVehicle.get(key);
    if (!prev) {
      byVehicle.set(key, bus);
      continue;
    }
    const prevAge =
      typeof prev.gpsAgeSeconds === "number" ? prev.gpsAgeSeconds : 9999;
    const currAge =
      typeof bus.gpsAgeSeconds === "number" ? bus.gpsAgeSeconds : 9999;
    if (
      currAge < prevAge ||
      (currAge === prevAge && compareNullableEta(bus.etaMinutes, prev.etaMinutes) < 0)
    ) {
      byVehicle.set(key, bus);
    }
  }
  return Array.from(byVehicle.values());
}

const TransitContext = createContext<TransitContextValue | null>(null);

export function TransitProvider({ children }: { children: React.ReactNode }) {
  const [theme, setTheme] = useState<AppTheme>("light");
  const [themeReady, setThemeReady] = useState(false);
  const [buses, setBuses] = useState<BusTelemetry[]>([]);
  const [pushpakBuses, setPushpakBuses] = useState<BusTelemetry[]>([]);
  const [activeFilter, setActiveFilter] = useState<ServiceFilterChip>("city");
  const [isNightServiceIST, setIsNightServiceIST] = useState(false);
  const [dataSource, setDataSource] = useState<
    "live_tgsrtc" | "simulator" | "offline"
  >("live_tgsrtc");
  const [loadingLiveFeed, setLoadingLiveFeed] = useState(true);
  const [feedError, setFeedError] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);

  // Stable selection strictly keyed by vehicleId (never auto-selected by polls)
  const [selectedBusId, setSelectedBusIdState] = useState<string | null>(null);
  const selectedBusIdRef = useRef<string | null>(null);
  const [pinnedBus, setPinnedBus] = useState<BusTelemetry | null>(null);
  const pinnedBusRef = useRef<BusTelemetry | null>(null);

  // Keyed Map<vehicleId, BusTelemetry> + stable list order + missing-signal timer
  const busesMapRef = useRef<Map<string, BusTelemetry>>(new Map());
  const orderedIdsRef = useRef<string[]>([]);
  const listFrozenRef = useRef<boolean>(false);
  const selectedMissingSinceRef = useRef<{
    busId: string;
    sinceMs: number;
    toasted: boolean;
  } | null>(null);

  const [signalToastMessage, setSignalToastMessage] = useState<string | null>(
    null
  );
  const [favorites, setFavorites] = useState<string[]>([]);
  const [notifiedBusIds, setNotifiedBusIds] = useState<string[]>([]);
  const [storageReady, setStorageReady] = useState(false);
  const [activeArrivalBanner, setActiveArrivalBanner] =
    useState<ArrivalBannerState | null>(null);
  const firedAlertIdsRef = useRef<Set<string>>(new Set());
  const [reports, setReports] = useState<CrowdReport[]>([]);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [voiceLanguage, setVoiceLanguage] = useState<VoiceLanguage>("EN");

  const setSelectedBusId = useCallback((id: string | null) => {
    selectedBusIdRef.current = id;
    setSelectedBusIdState(id);
    selectedMissingSinceRef.current = null;
  }, []);

  /**
   * Merge incoming feed updates into busesMapRef keyed by vehicleId.
   * Never re-orders the list while a bus is selected or the user is scrolling/dragging.
   * Retains a missing selected bus in signal-lost state for 2 mins before firing toast.
   */
  const mergeFleetUpdates = useCallback(
    (incomingRaw: BusTelemetry[], forceResort = false): BusTelemetry[] => {
      const cleaned = sanitizeIncomingFleet(incomingRaw);
      const nowMs = Date.now();
      const incomingIds = new Set(cleaned.map((b) => b.id));
      const nextMap = new Map<string, BusTelemetry>();

      for (const bus of cleaned) {
        nextMap.set(bus.id, bus);
      }

      const activeSelectedId = selectedBusIdRef.current;
      const pinned = pinnedBusRef.current;

      // Keep pinnedBus if not yet in cleaned nearby list
      if (pinned) {
        const freshPin = nextMap.get(pinned.id);
        if (freshPin) {
          pinnedBusRef.current = freshPin;
          setPinnedBus(freshPin);
        } else {
          nextMap.set(pinned.id, pinned);
        }
      }

      // Preserve selected bus up to 2 minutes if missing from poll (never switch away silently)
      if (activeSelectedId && !incomingIds.has(activeSelectedId)) {
        const prevSelected =
          busesMapRef.current.get(activeSelectedId) ??
          (pinned?.id === activeSelectedId ? pinned : undefined);
        if (prevSelected) {
          const tracker = selectedMissingSinceRef.current;
          const sinceMs =
            tracker && tracker.busId === activeSelectedId ? tracker.sinceMs : nowMs;
          const missingElapsedMs = nowMs - sinceMs;
          const alreadyToasted =
            tracker && tracker.busId === activeSelectedId ? tracker.toasted : false;
          const lostAgeSec = Math.max(
            prevSelected.gpsAgeSeconds ?? 40,
            Math.round(missingElapsedMs / 1000) + 40
          );
          const updatedSelected: BusTelemetry = {
            ...prevSelected,
            gpsAgeSeconds: lostAgeSec,
            lifecycleState: "signal_lost",
          };
          nextMap.set(activeSelectedId, updatedSelected);

          if (missingElapsedMs >= SIGNAL_HOLD_WINDOW_MS && !alreadyToasted) {
            selectedMissingSinceRef.current = {
              busId: activeSelectedId,
              sinceMs,
              toasted: true,
            };
            setSignalToastMessage("Bus no longer live");
          } else if (!tracker || tracker.busId !== activeSelectedId) {
            selectedMissingSinceRef.current = {
              busId: activeSelectedId,
              sinceMs,
              toasted: false,
            };
          }
        }
      } else if (activeSelectedId && incomingIds.has(activeSelectedId)) {
        selectedMissingSinceRef.current = null;
      }

      busesMapRef.current = nextMap;

      const freezeOrder =
        !forceResort && (Boolean(activeSelectedId) || listFrozenRef.current);

      let resultOrder: string[];
      if (freezeOrder && orderedIdsRef.current.length > 0) {
        const kept = orderedIdsRef.current.filter((id) => nextMap.has(id));
        const keptSet = new Set(kept);
        const newcomers = Array.from(nextMap.keys())
          .filter((id) => !keptSet.has(id))
          .sort((a, b) => {
            const ba = nextMap.get(a)!;
            const bb = nextMap.get(b)!;
            return (
              compareNullableEta(ba.etaMinutes, bb.etaMinutes) ||
              ba.distanceKm - bb.distanceKm
            );
          });
        resultOrder = [...kept, ...newcomers];
      } else {
        resultOrder = Array.from(nextMap.values())
          .sort(
            (a, b) =>
              compareNullableEta(a.etaMinutes, b.etaMinutes) ||
              a.distanceKm - b.distanceKm
          )
          .map((b) => b.id);
      }

      orderedIdsRef.current = resultOrder;
      return resultOrder
        .map((id) => nextMap.get(id))
        .filter((b): b is BusTelemetry => Boolean(b));
    },
    []
  );

  const resortBusList = useCallback(() => {
    const sorted = Array.from(busesMapRef.current.values()).sort(
      (a, b) =>
        compareNullableEta(a.etaMinutes, b.etaMinutes) ||
        a.distanceKm - b.distanceKm
    );
    orderedIdsRef.current = sorted.map((b) => b.id);
    setBuses(sorted);
  }, []);

  const setListScrollFrozen = useCallback((frozen: boolean) => {
    listFrozenRef.current = frozen;
  }, []);

  // Evaluate IST late-night window (23:00-05:00) cleanly after mount
  useEffect(() => {
    const checkIstNight = () => {
      try {
        const hourStr = new Intl.DateTimeFormat("en-US", {
          timeZone: "Asia/Kolkata",
          hour: "numeric",
          hour12: false,
        }).format(new Date());
        const hour = Number.parseInt(hourStr, 10) % 24;
        const fleetNight = buses.some((b) => Boolean(b.isNightService));
        setIsNightServiceIST(hour >= 23 || hour < 5 || fleetNight);
      } catch {
        setIsNightServiceIST(false);
      }
    };
    checkIstNight();
    const timer = setInterval(checkIstNight, 60_000);
    return () => clearInterval(timer);
  }, [buses]);

  // Initial hydration (never auto-selects first bus)
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [{ buses: fetched, fromBackend }, pushpakRes, fetchedReports] =
          await Promise.all([
            fetchNearbyBuses(),
            fetchNearbyBuses(17.4375, 78.4483, 8, "pushpak"),
            fetchCrowdReports(),
          ]);
        if (!active) return;
        if (fromBackend) {
          const merged = mergeFleetUpdates(fetched, true);
          setBuses(merged);
          setDataSource("live_tgsrtc");
          setFeedError(false);
        } else {
          setBuses(mergeFleetUpdates([], false));
          setDataSource("offline");
          setFeedError(true);
        }
        if (pushpakRes.fromBackend) {
          setPushpakBuses(
            sanitizeIncomingFleet(pushpakRes.buses).sort((a, b) =>
              compareNullableEta(a.etaMinutes, b.etaMinutes)
            )
          );
        }
        if (fetchedReports.length > 0) {
          setReports(fetchedReports);
        }
      } finally {
        if (active) setLoadingLiveFeed(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [mergeFleetUpdates]);

  // Refresh city-wide Pushpak Airport fleet every 15s
  useEffect(() => {
    if (!settings.liveUpdatesEnabled) return;
    let active = true;
    const refreshPushpak = async () => {
      const res = await fetchNearbyBuses(17.4375, 78.4483, 8, "pushpak");
      if (active && res.fromBackend) {
        setPushpakBuses(
          sanitizeIncomingFleet(res.buses).sort((a, b) =>
            compareNullableEta(a.etaMinutes, b.etaMinutes)
          )
        );
      }
    };
    if (activeFilter === "pushpak") {
      void refreshPushpak();
    }
    const timer = setInterval(() => {
      void refreshPushpak();
    }, 15000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [activeFilter, settings.liveUpdatesEnabled]);

  // WebSocket live stream (merges into keyed Map, never switches selection)
  useEffect(() => {
    if (!settings.liveUpdatesEnabled) {
      setWsConnected(false);
      return;
    }

    const unsubscribe = subscribeLiveBuses(
      (liveBuses, source) => {
        const merged = mergeFleetUpdates(liveBuses, false);
        setBuses(merged);
        setDataSource(source);
        setFeedError(false);
        setLoadingLiveFeed(false);
      },
      (connected) => {
        setWsConnected(connected);
      }
    );

    return unsubscribe;
  }, [settings.liveUpdatesEnabled, mergeFleetUpdates]);

  // Keep pinned/selected city-wide bus telemetry updated without breaking selection
  useEffect(() => {
    if (!pinnedBus?.id || !settings.liveUpdatesEnabled) return;
    const pinnedId = pinnedBus.id;
    let active = true;

    const pollPinned = async () => {
      const outcome = await fetchBusDetailsWithOutcome(pinnedId);
      if (!active || pinnedBusRef.current?.id !== pinnedId) return;
      if (outcome.kind === "telemetry") {
        const fresh = outcome.bus;
        pinnedBusRef.current = fresh;
        setPinnedBus(fresh);
        busesMapRef.current.set(fresh.id, fresh);
        setBuses((prev) =>
          prev.some((b) => b.id === fresh.id)
            ? prev.map((b) => (b.id === fresh.id ? fresh : b))
            : [fresh, ...prev]
        );
      }
    };

    void pollPinned();
    const timer = setInterval(() => {
      void pollPinned();
    }, 4000);

    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [pinnedBus?.id, settings.liveUpdatesEnabled]);

  // REST polling fallback if WebSocket is offline
  useEffect(() => {
    if (!settings.liveUpdatesEnabled || wsConnected) return;
    const timer = setInterval(() => {
      void fetchNearbyBuses().then(({ buses: fetched, fromBackend }) => {
        if (!fromBackend) {
          setDataSource("offline");
          setFeedError(true);
          return;
        }
        const merged = mergeFleetUpdates(fetched, false);
        setBuses(merged);
        setDataSource("live_tgsrtc");
        setFeedError(false);
      });
    }, 15000);
    return () => clearInterval(timer);
  }, [settings.liveUpdatesEnabled, wsConnected, mergeFleetUpdates]);

  const toggleFavorite = useCallback((busId: string) => {
    setFavorites((prev) =>
      prev.includes(busId)
        ? prev.filter((id) => id !== busId)
        : [...prev, busId]
    );
  }, []);

  // Theme sync
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === "dark" || saved === "light") {
        setTheme(saved);
      }
    } catch {
      // Ignore storage access errors
    } finally {
      setThemeReady(true);
    }
  }, []);

  useEffect(() => {
    if (!themeReady) return;
    document.documentElement.classList.toggle("dark", theme === "dark");
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage access errors
    }
  }, [theme, themeReady]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === "light" ? "dark" : "light"));
  }, []);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(WATCHED_BUSES_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          setNotifiedBusIds(
            parsed.filter((v): v is string => typeof v === "string")
          );
        }
      }
    } catch {
      // Ignore storage errors
    } finally {
      setStorageReady(true);
    }
  }, []);

  useEffect(() => {
    if (!storageReady) return;
    try {
      window.localStorage.setItem(
        WATCHED_BUSES_STORAGE_KEY,
        JSON.stringify(notifiedBusIds)
      );
    } catch {
      // Ignore storage errors
    }
  }, [notifiedBusIds, storageReady]);

  useEffect(() => {
    if (notifiedBusIds.length === 0) return;
    for (const bus of buses) {
      if (bus.lifecycleState === "trip_ended") continue;
      const watched =
        notifiedBusIds.includes(bus.id) ||
        notifiedBusIds.includes(bus.routeNumber);
      if (!watched) continue;

      if (
        typeof bus.etaMinutes === "number" &&
        bus.etaMinutes <= 5 &&
        !firedAlertIdsRef.current.has(bus.id)
      ) {
        firedAlertIdsRef.current.add(bus.id);
        triggerBusArrivalAlert(bus);
        setActiveArrivalBanner({
          busId: bus.id,
          routeNumber: bus.routeNumber,
          etaMinutes: Math.max(1, Math.round(bus.etaMinutes)),
          nextStop: bus.nextStop,
        });
      }
    }
  }, [buses, notifiedBusIds]);

  useEffect(() => {
    if (!activeArrivalBanner) return;
    const timer = setTimeout(() => setActiveArrivalBanner(null), 7000);
    return () => clearTimeout(timer);
  }, [activeArrivalBanner]);

  useEffect(() => {
    if (!signalToastMessage) return;
    const timer = setTimeout(() => setSignalToastMessage(null), 5000);
    return () => clearTimeout(timer);
  }, [signalToastMessage]);

  const dismissArrivalBanner = useCallback(() => {
    setActiveArrivalBanner(null);
  }, []);

  const dismissSignalToast = useCallback(() => {
    setSignalToastMessage(null);
  }, []);

  const toggleNotifyBus = useCallback((busId: string) => {
    let added = false;
    setNotifiedBusIds((prev) => {
      if (prev.includes(busId)) {
        added = false;
        firedAlertIdsRef.current.delete(busId);
        return prev.filter((id) => id !== busId);
      }
      added = true;
      firedAlertIdsRef.current.delete(busId);
      return [...prev, busId];
    });
    return added;
  }, []);

  const addReport = useCallback(
    async (payload: {
      busId: string;
      routeNumber: string;
      issueType: ReportIssueType;
      comment?: string;
    }) => {
      const bus = buses.find((b) => b.id === payload.busId);
      const report = await submitCrowdReport({
        ...payload,
        lat: bus?.lat,
        lng: bus?.lng,
      });
      setReports((prev) => [report, ...prev]);
      return report;
    },
    [buses]
  );

  const updateSettings = useCallback((patch: Partial<AppSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      if (patch.defaultLanguage) {
        setVoiceLanguage(patch.defaultLanguage);
      }
      return next;
    });
  }, []);

  const getBusById = useCallback(
    (id: string) =>
      busesMapRef.current.get(id) ??
      buses.find(
        (b) =>
          b.id.toLowerCase() === id.toLowerCase() ||
          b.routeNumber.toLowerCase() === id.toLowerCase()
      ) ??
      pushpakBuses.find(
        (b) =>
          b.id.toLowerCase() === id.toLowerCase() ||
          b.routeNumber.toLowerCase() === id.toLowerCase()
      ),
    [buses, pushpakBuses]
  );

  const refreshNearbyAt = useCallback(
    async (lat: number, lng: number, radiusKm = 8) => {
      setLoadingLiveFeed(true);
      try {
        const { buses: fetched, fromBackend } = await fetchNearbyBuses(
          lat,
          lng,
          radiusKm
        );
        if (fromBackend) {
          const merged = mergeFleetUpdates(fetched, true);
          setBuses(merged);
          setDataSource("live_tgsrtc");
          setFeedError(false);
        } else {
          setDataSource("offline");
          setFeedError(true);
        }
      } finally {
        setLoadingLiveFeed(false);
      }
    },
    [mergeFleetUpdates]
  );

  const retryLiveFeed = useCallback(async () => {
    await refreshNearbyAt(17.4375, 78.4483, 8);
  }, [refreshNearbyAt]);

  const pinBus = useCallback(
    (bus: BusTelemetry) => {
      pinnedBusRef.current = bus;
      setPinnedBus(bus);
      setSelectedBusId(bus.id);
      busesMapRef.current.set(bus.id, bus);
      if (!orderedIdsRef.current.includes(bus.id)) {
        orderedIdsRef.current = [bus.id, ...orderedIdsRef.current];
      }
      setBuses((prev) =>
        prev.some((b) => b.id === bus.id)
          ? prev.map((b) => (b.id === bus.id ? bus : b))
          : [bus, ...prev]
      );
    },
    [setSelectedBusId]
  );

  const clearPinnedBus = useCallback(() => {
    const prevPinnedId = pinnedBusRef.current?.id;
    pinnedBusRef.current = null;
    setPinnedBus(null);
    if (selectedBusIdRef.current === prevPinnedId) {
      setSelectedBusId(null);
    }
  }, [setSelectedBusId]);

  const ensureBusInList = useCallback(
    (bus: BusTelemetry) => {
      pinBus(bus);
    },
    [pinBus]
  );

  const value = useMemo<TransitContextValue>(
    () => ({
      theme,
      setTheme,
      toggleTheme,
      buses,
      pushpakBuses,
      activeFilter,
      setActiveFilter,
      isNightServiceIST,
      dataSource,
      loadingLiveFeed,
      feedError,
      retryLiveFeed,
      selectedBusId,
      setSelectedBusId,
      pinnedBus,
      pinBus,
      clearPinnedBus,
      setListScrollFrozen,
      resortBusList,
      favorites,
      toggleFavorite,
      notifiedBusIds,
      toggleNotifyBus,
      reports,
      addReport,
      settings,
      updateSettings,
      voiceOpen,
      setVoiceOpen,
      voiceLanguage,
      setVoiceLanguage,
      getBusById,
      refreshNearbyAt,
      ensureBusInList,
      activeArrivalBanner,
      dismissArrivalBanner,
      signalToastMessage,
      dismissSignalToast,
    }),
    [
      theme,
      toggleTheme,
      buses,
      pushpakBuses,
      activeFilter,
      isNightServiceIST,
      dataSource,
      loadingLiveFeed,
      feedError,
      retryLiveFeed,
      selectedBusId,
      setSelectedBusId,
      pinnedBus,
      pinBus,
      clearPinnedBus,
      setListScrollFrozen,
      resortBusList,
      favorites,
      toggleFavorite,
      notifiedBusIds,
      toggleNotifyBus,
      reports,
      addReport,
      settings,
      updateSettings,
      voiceOpen,
      voiceLanguage,
      getBusById,
      refreshNearbyAt,
      ensureBusInList,
      activeArrivalBanner,
      dismissArrivalBanner,
      signalToastMessage,
      dismissSignalToast,
    ]
  );

  return (
    <TransitContext.Provider value={value}>
      {children}
      {activeArrivalBanner && (
        <div
          role="status"
          aria-live="polite"
          className="fixed left-1/2 top-4 z-[100] flex w-[calc(100%-2rem)] max-w-[398px] -translate-x-1/2 items-center justify-between gap-3 rounded-card border border-line bg-surface px-3.5 py-2.5 text-ink shadow-float"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-chip bg-brand text-white">
              <BellRing className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <p className="text-xs font-semibold text-ink tabular-nums">
                Bus {activeArrivalBanner.routeNumber} •{" "}
                {activeArrivalBanner.etaMinutes} min away
              </p>
              <p className="truncate text-[11px] text-muted">
                Approaching {activeArrivalBanner.nextStop}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={dismissArrivalBanner}
            aria-label="Dismiss arrival alert"
            className="rounded-md p-1 text-muted hover:bg-subtle hover:text-ink"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {signalToastMessage && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-20 left-1/2 z-[100] flex items-center gap-2.5 -translate-x-1/2 rounded-pill border border-line bg-surface px-4 py-2 text-xs font-semibold text-ink shadow-float"
        >
          <Info className="h-4 w-4 text-delay" />
          <span>{signalToastMessage}</span>
          <button
            type="button"
            onClick={dismissSignalToast}
            aria-label="Dismiss status toast"
            className="rounded-full p-0.5 text-muted hover:text-ink"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </TransitContext.Provider>
  );
}

export function useTransit() {
  const ctx = useContext(TransitContext);
  if (!ctx) {
    throw new Error("useTransit must be used within a TransitProvider");
  }
  return ctx;
}
