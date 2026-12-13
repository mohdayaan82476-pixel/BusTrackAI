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
  DEFAULT_HYDERABAD_LAT,
  DEFAULT_HYDERABAD_LON,
  DEFAULT_RADIUS_KM,
  fetchBusDetailsWithOutcome,
  fetchCrowdReports,
  fetchNearbyBuses,
  submitCrowdReport,
  subscribeLiveBuses,
  type TransitPipelineCounts,
} from "@/lib/api";

import {
  applyBusHysteresis,
  type HysteresisEntry,
  shouldAcceptClientDrop,
} from "@/lib/snapshotStability";
import { classifyTransitCategory } from "@/lib/formatTransit";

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
  isUpdatingFeed: boolean;
  feedError: boolean;
  feedErrorReason: string | null;
  pipelineCounts: TransitPipelineCounts | null;
  fleetMedianPingIntervalSec: number;
  showOutOfService: boolean;
  setShowOutOfService: (show: boolean) => void;
  showUnverified: boolean;
  setShowUnverified: (show: boolean) => void;
  lastFetchStatus: string;
  lastClientError: string | null;
  lastFetchAt: string | null;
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
  const byVehicle = new Map<string, BusTelemetry>();
  for (const bus of list) {
    if (!Number.isFinite(bus.lat) || !Number.isFinite(bus.lng)) continue;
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
  const [isUpdatingFeed, setIsUpdatingFeed] = useState(false);
  const [feedError, setFeedError] = useState(false);
  const [feedErrorReason, setFeedErrorReason] = useState<string | null>(null);
  const [pipelineCounts, setPipelineCounts] =
    useState<TransitPipelineCounts | null>(null);
  const [fleetMedianPingIntervalSec, setFleetMedianPingIntervalSec] =
    useState<number>(150);
  const [showOutOfService, setShowOutOfService] = useState<boolean>(false);
  const [showUnverified, setShowUnverifiedState] = useState<boolean>(false);
  const showUnverifiedRef = useRef<boolean>(false);
  const [lastFetchStatus, setLastFetchStatus] = useState<string>("Loading...");
  const [lastClientError, setLastClientError] = useState<string | null>(null);
  const [lastFetchAt, setLastFetchAt] = useState<string | null>(null);
  const [wsConnected, setWsConnected] = useState(false);

  // Stable selection strictly keyed by vehicleId (never auto-selected by polls)
  const [selectedBusId, setSelectedBusIdState] = useState<string | null>(null);
  const selectedBusIdRef = useRef<string | null>(null);
  const [pinnedBus, setPinnedBus] = useState<BusTelemetry | null>(null);
  const pinnedBusRef = useRef<BusTelemetry | null>(null);

  // Keyed Map<vehicleId, BusTelemetry> + hysteresis Map + 2-poll drop confirmation guard
  const busesMapRef = useRef<Map<string, BusTelemetry>>(new Map());
  const hysteresisMapRef = useRef<Map<string, HysteresisEntry>>(new Map());
  const pendingDropConfirmedRef = useRef<boolean>(false);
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
   * Merge incoming feed updates into a Map keyed by vehicleId with:
   * - Client-side < 50% drop guard (requires 2 consecutive low-count polls)
   * - 3-consecutive-missed-poll hysteresis so buses never vanish on a single poll
   * - Frozen list order while a bus is selected or the user is scrolling/dragging
   */
  const mergeFleetUpdates = useCallback(
    (
      incomingRaw: BusTelemetry[],
      forceResort = false,
      bypassDropGuard = false
    ): BusTelemetry[] => {
      const cleaned = sanitizeIncomingFleet(incomingRaw);
      const nowMs = Date.now();
      const prevCount = busesMapRef.current.size;

      // Guard against sudden < 50% drops unless confirmed by 2 consecutive polls
      if (!bypassDropGuard) {
        const dropCheck = shouldAcceptClientDrop({
          previousCount: prevCount,
          incomingCount: cleaned.length,
          pendingLowCountConfirmed: pendingDropConfirmedRef.current,
        });
        pendingDropConfirmedRef.current = dropCheck.nextPendingLowCount;

        if (!dropCheck.accept && prevCount > 0) {
          return orderedIdsRef.current
            .map((id) => busesMapRef.current.get(id))
            .filter((b): b is BusTelemetry => Boolean(b));
        }
      } else {
        pendingDropConfirmedRef.current = false;
        hysteresisMapRef.current = new Map();
      }

      const hyst = applyBusHysteresis({
        previous: hysteresisMapRef.current,
        incoming: cleaned,
        maxMissedPolls: 3,
        nowUnix: Math.floor(nowMs / 1000),
      });
      hysteresisMapRef.current = hyst.nextMap;

      const nextMap = new Map<string, BusTelemetry>();
      const incomingIds = new Set(cleaned.map((b) => b.id));
      for (const bus of hyst.buses) {
        nextMap.set(bus.id, bus);
      }

      const activeSelectedId = selectedBusIdRef.current;
      const pinned = pinnedBusRef.current;

      if (pinned) {
        const freshPin = nextMap.get(pinned.id);
        if (freshPin) {
          pinnedBusRef.current = freshPin;
          setPinnedBus(freshPin);
        } else {
          nextMap.set(pinned.id, pinned);
        }
      }

      // Preserve selected bus in signal-lost state for SIGNAL_HOLD_WINDOW_MS even past 3 missed polls
      if (activeSelectedId && !incomingIds.has(activeSelectedId)) {
        const prevSelected =
          nextMap.get(activeSelectedId) ??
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
            prevSelected.gpsAgeSeconds ?? 0,
            Math.round(missingElapsedMs / 1000)
          );
          const thresholdSec = prevSelected.liveThresholdSec ?? 300;
          const updatedSelected: BusTelemetry =
            prevSelected.isOutOfService || prevSelected.serviceStatus === "not_in_service"
              ? { ...prevSelected, gpsAgeSeconds: lostAgeSec }
              : {
                  ...prevSelected,
                  gpsAgeSeconds: lostAgeSec,
                  lifecycleState:
                    lostAgeSec >= thresholdSec ? "signal_lost" : prevSelected.lifecycleState,
                  serviceStatus:
                    lostAgeSec >= thresholdSec ? "signal_lost" : prevSelected.serviceStatus,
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
      const ordered = resultOrder
        .map((id) => nextMap.get(id))
        .filter((b): b is BusTelemetry => Boolean(b));

      setPushpakBuses(
        ordered.filter((b) => classifyTransitCategory(b) === "pushpak")
      );
      return ordered;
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
        const [nearbyRes, fetchedReports] = await Promise.all([
          fetchNearbyBuses(
            DEFAULT_HYDERABAD_LAT,
            DEFAULT_HYDERABAD_LON,
            DEFAULT_RADIUS_KM,
            undefined,
            true,
            showUnverifiedRef.current
          ),
          fetchCrowdReports(),
        ]);
        if (!active) return;
        setLastFetchAt(new Date().toISOString());
        if (nearbyRes.pipelineCounts) {
          setPipelineCounts(nearbyRes.pipelineCounts);
        }
        if (nearbyRes.fromBackend) {
          const merged = mergeFleetUpdates(nearbyRes.buses, true);
          const sampleMedian = merged.find(
            (b) => typeof b.fleetMedianPingIntervalSec === "number"
          )?.fleetMedianPingIntervalSec;
          if (typeof sampleMedian === "number") {
            setFleetMedianPingIntervalSec(sampleMedian);
          }
          setBuses(merged);
          setDataSource("live_tgsrtc");
          setFeedError(false);
          setFeedErrorReason(null);
          setLastClientError(null);
          setIsUpdatingFeed(Boolean(nearbyRes.stale));
          setLastFetchStatus(
            nearbyRes.stale
              ? `OK (${nearbyRes.httpStatus ?? 200}, stale)`
              : `OK (${nearbyRes.httpStatus ?? 200})`
          );
        } else {
          const reason =
            nearbyRes.errorReason ?? "Unable to reach live transit feed";
          if (busesMapRef.current.size === 0) {
            setDataSource("offline");
            setFeedError(true);
          } else {
            setIsUpdatingFeed(true);
          }
          setFeedErrorReason(reason);
          setLastClientError(reason);
          setLastFetchStatus(
            nearbyRes.httpStatus ? `HTTP ${nearbyRes.httpStatus}` : "Failed"
          );
        }
        if (fetchedReports.length > 0) {
          setReports(fetchedReports);
        }
      } catch (err: unknown) {
        if (!active) return;
        const msg =
          err instanceof Error && err.message
            ? err.message
            : "Unexpected client fetch error";
        console.error("[SmartBus] Initial hydration failed:", err);
        if (busesMapRef.current.size === 0) {
          setDataSource("offline");
          setFeedError(true);
        } else {
          setIsUpdatingFeed(true);
        }
        setFeedErrorReason(msg);
        setLastClientError(msg);
        setLastFetchStatus("Error");
        setLastFetchAt(new Date().toISOString());
      } finally {
        if (active) setLoadingLiveFeed(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [mergeFleetUpdates]);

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
        setFeedErrorReason(null);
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

  // REST polling fallback if WebSocket is offline — preserves previous list with "Updating..." chip during refresh or failures
  useEffect(() => {
    if (!settings.liveUpdatesEnabled || wsConnected) return;
    let cancelled = false;

    const runPoll = async () => {
      if (busesMapRef.current.size > 0) {
        setIsUpdatingFeed(true);
      }
      try {
        const res = await fetchNearbyBuses(
          DEFAULT_HYDERABAD_LAT,
          DEFAULT_HYDERABAD_LON,
          DEFAULT_RADIUS_KM,
          undefined,
          true,
          showUnverifiedRef.current
        );
        if (cancelled) return;
        setLastFetchAt(new Date().toISOString());
        if (res.pipelineCounts) {
          setPipelineCounts(res.pipelineCounts);
        }
        if (!res.fromBackend) {
          const reason = res.errorReason ?? "Unable to reach live transit feed";
          if (busesMapRef.current.size === 0) {
            setDataSource("offline");
            setFeedError(true);
          } else {
            // Keep previous list visible with "Updating..." chip; never flash 0 or 1
            setIsUpdatingFeed(true);
          }
          setFeedErrorReason(reason);
          setLastClientError(reason);
          setLastFetchStatus(
            res.httpStatus ? `HTTP ${res.httpStatus}` : "Failed"
          );
          return;
        }
        const merged = mergeFleetUpdates(res.buses, false);
        const sampleMedian = merged.find(
          (b) => typeof b.fleetMedianPingIntervalSec === "number"
        )?.fleetMedianPingIntervalSec;
        if (typeof sampleMedian === "number") {
          setFleetMedianPingIntervalSec(sampleMedian);
        }
        setBuses(merged);
        setDataSource("live_tgsrtc");
        setFeedError(false);
        setFeedErrorReason(null);
        setLastClientError(null);
        setIsUpdatingFeed(Boolean(res.stale));
        setLastFetchStatus(
          res.stale
            ? `OK (${res.httpStatus ?? 200}, stale)`
            : `OK (${res.httpStatus ?? 200})`
        );
      } catch (err: unknown) {
        if (cancelled) return;
        const msg =
          err instanceof Error && err.message ? err.message : "Polling error";
        if (busesMapRef.current.size === 0) {
          setDataSource("offline");
          setFeedError(true);
        } else {
          setIsUpdatingFeed(true);
        }
        setFeedErrorReason(msg);
        setLastClientError(msg);
        setLastFetchStatus("Error");
        setLastFetchAt(new Date().toISOString());
      }
    };

    const timer = setInterval(() => {
      void runPoll();
    }, 15000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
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
      if (
        bus.lifecycleState === "trip_ended" ||
        bus.isOutOfService ||
        bus.serviceStatus === "not_in_service" ||
        bus.isParked ||
        bus.serviceStatus === "parked"
      ) {
        continue;
      }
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
    async (
      lat = DEFAULT_HYDERABAD_LAT,
      lng = DEFAULT_HYDERABAD_LON,
      radiusKm = DEFAULT_RADIUS_KM,
      opts?: { includeUnverified?: boolean; bypassDropGuard?: boolean }
    ) => {
      const incUnv = opts?.includeUnverified ?? showUnverifiedRef.current;
      if (busesMapRef.current.size === 0) {
        setLoadingLiveFeed(true);
      } else {
        setIsUpdatingFeed(true);
      }
      try {
        const res = await fetchNearbyBuses(lat, lng, radiusKm, undefined, true, incUnv);
        setLastFetchAt(new Date().toISOString());
        if (res.pipelineCounts) {
          setPipelineCounts(res.pipelineCounts);
        }
        if (res.fromBackend) {
          const merged = mergeFleetUpdates(
            res.buses,
            true,
            Boolean(opts?.bypassDropGuard)
          );
          const sampleMedian = merged.find(
            (b) => typeof b.fleetMedianPingIntervalSec === "number"
          )?.fleetMedianPingIntervalSec;
          if (typeof sampleMedian === "number") {
            setFleetMedianPingIntervalSec(sampleMedian);
          }
          setBuses(merged);
          setDataSource("live_tgsrtc");
          setFeedError(false);
          setFeedErrorReason(null);
          setLastClientError(null);
          setIsUpdatingFeed(Boolean(res.stale));
          setLastFetchStatus(
            res.stale
              ? `OK (${res.httpStatus ?? 200}, stale)`
              : `OK (${res.httpStatus ?? 200})`
          );
        } else {
          const reason = res.errorReason ?? "Unable to reach live transit feed";
          if (busesMapRef.current.size === 0) {
            setDataSource("offline");
            setFeedError(true);
          } else {
            setIsUpdatingFeed(true);
          }
          setFeedErrorReason(reason);
          setLastClientError(reason);
          setLastFetchStatus(
            res.httpStatus ? `HTTP ${res.httpStatus}` : "Failed"
          );
        }
      } catch (err: unknown) {
        const msg =
          err instanceof Error && err.message ? err.message : "Fetch error";
        if (busesMapRef.current.size === 0) {
          setDataSource("offline");
          setFeedError(true);
        } else {
          setIsUpdatingFeed(true);
        }
        setFeedErrorReason(msg);
        setLastClientError(msg);
        setLastFetchStatus("Error");
        setLastFetchAt(new Date().toISOString());
      } finally {
        setLoadingLiveFeed(false);
      }
    },
    [mergeFleetUpdates]
  );

  const setShowUnverified = useCallback(
    (show: boolean) => {
      showUnverifiedRef.current = show;
      setShowUnverifiedState(show);
      void refreshNearbyAt(
        DEFAULT_HYDERABAD_LAT,
        DEFAULT_HYDERABAD_LON,
        DEFAULT_RADIUS_KM,
        { includeUnverified: show, bypassDropGuard: true }
      );
    },
    [refreshNearbyAt]
  );

  const retryLiveFeed = useCallback(async () => {
    await refreshNearbyAt(
      DEFAULT_HYDERABAD_LAT,
      DEFAULT_HYDERABAD_LON,
      DEFAULT_RADIUS_KM
    );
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
      isUpdatingFeed,
      feedError,
      feedErrorReason,
      pipelineCounts,
      fleetMedianPingIntervalSec,
      showOutOfService,
      setShowOutOfService,
      showUnverified,
      setShowUnverified,
      lastFetchStatus,
      lastClientError,
      lastFetchAt,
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
      isUpdatingFeed,
      feedError,
      feedErrorReason,
      pipelineCounts,
      fleetMedianPingIntervalSec,
      showOutOfService,
      showUnverified,
      setShowUnverified,
      lastFetchStatus,
      lastClientError,
      lastFetchAt,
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
