"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  AppSettings,
  BusTelemetry,
  CrowdReport,
  ReportIssueType,
  VoiceLanguage,
} from "@/types/transit";
import {
  INITIAL_BUSES,
  INITIAL_REPORTS,
  advanceBusSimulation,
} from "@/lib/mockTransitData";
import {
  fetchCrowdReports,
  fetchNearbyBuses,
  submitCrowdReport,
  subscribeLiveBuses,
} from "@/lib/api";

interface TransitContextValue {
  buses: BusTelemetry[];
  dataSource: "live_tgsrtc" | "simulator" | "local_mock";
  selectedBusId: string | null;
  setSelectedBusId: (id: string | null) => void;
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
  refreshNearbyAt: (lat: number, lng: number) => Promise<void>;
  ensureBusInList: (bus: BusTelemetry) => void;
}

const DEFAULT_SETTINGS: AppSettings = {
  liveUpdatesEnabled: true,
  voiceAudioReply: true,
  alertThresholdMins: 5,
  defaultLanguage: "EN",
  compactMarkers: false,
};

const TransitContext = createContext<TransitContextValue | null>(null);

export function TransitProvider({ children }: { children: React.ReactNode }) {
  const [buses, setBuses] = useState<BusTelemetry[]>(INITIAL_BUSES);
  const [dataSource, setDataSource] = useState<
    "live_tgsrtc" | "simulator" | "local_mock"
  >("local_mock");
  const [wsConnected, setWsConnected] = useState(false);
  const [selectedBusId, setSelectedBusId] = useState<string | null>(
    INITIAL_BUSES[0]?.id ?? null
  );
  const [favorites, setFavorites] = useState<string[]>(["218", "5A"]);
  const [notifiedBusIds, setNotifiedBusIds] = useState<string[]>([]);
  const [reports, setReports] = useState<CrowdReport[]>(INITIAL_REPORTS);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [voiceLanguage, setVoiceLanguage] = useState<VoiceLanguage>("EN");

  // Initial hydration from FastAPI backend (gracefully keeps mock fallback if offline)
  useEffect(() => {
    let active = true;
    void (async () => {
      const [{ buses: fetched, fromBackend }, fetchedReports] =
        await Promise.all([fetchNearbyBuses(), fetchCrowdReports()]);
      if (!active) return;
      if (fromBackend && fetched.length > 0) {
        setBuses(fetched);
        setSelectedBusId((prev) =>
          fetched.some((b) => b.id === prev) ? prev : fetched[0].id
        );
        setDataSource("live_tgsrtc");
      }
      if (fetchedReports.length > 0) {
        setReports(fetchedReports);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // Subscribe to FastAPI WebSocket live stream when live updates are enabled
  useEffect(() => {
    if (!settings.liveUpdatesEnabled) {
      setWsConnected(false);
      return;
    }

    const unsubscribe = subscribeLiveBuses(
      (liveBuses, source) => {
        setBuses(liveBuses);
        setDataSource(source);
      },
      (connected) => {
        setWsConnected(connected);
      }
    );

    return unsubscribe;
  }, [settings.liveUpdatesEnabled]);

  // Local 3s movement fallback whenever WebSocket backend is offline
  useEffect(() => {
    if (!settings.liveUpdatesEnabled || wsConnected) return;
    const timer = setInterval(() => {
      setBuses((prev) => advanceBusSimulation(prev));
    }, 3000);
    return () => clearInterval(timer);
  }, [settings.liveUpdatesEnabled, wsConnected]);

  const toggleFavorite = useCallback((busId: string) => {
    setFavorites((prev) =>
      prev.includes(busId)
        ? prev.filter((id) => id !== busId)
        : [...prev, busId]
    );
  }, []);

  const toggleNotifyBus = useCallback((busId: string) => {
    let added = false;
    setNotifiedBusIds((prev) => {
      if (prev.includes(busId)) {
        added = false;
        return prev.filter((id) => id !== busId);
      }
      added = true;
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
      buses.find(
        (b) =>
          b.id.toLowerCase() === id.toLowerCase() ||
          b.routeNumber.toLowerCase() === id.toLowerCase()
      ),
    [buses]
  );

  const refreshNearbyAt = useCallback(async (lat: number, lng: number) => {
    const { buses: fetched, fromBackend } = await fetchNearbyBuses(lat, lng, 8);
    if (fromBackend && fetched.length > 0) {
      setBuses(fetched);
      setSelectedBusId(fetched[0].id);
    }
  }, []);

  const ensureBusInList = useCallback((bus: BusTelemetry) => {
    setBuses((prev) =>
      prev.some((b) => b.id === bus.id) ? prev : [bus, ...prev]
    );
    setSelectedBusId(bus.id);
  }, []);

  const value = useMemo<TransitContextValue>(
    () => ({
      buses,
      dataSource,
      selectedBusId,
      setSelectedBusId,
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
    }),
    [
      buses,
      dataSource,
      selectedBusId,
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
    ]
  );

  return (
    <TransitContext.Provider value={value}>{children}</TransitContext.Provider>
  );
}

export function useTransit() {
  const ctx = useContext(TransitContext);
  if (!ctx) {
    throw new Error("useTransit must be used within a TransitProvider");
  }
  return ctx;
}
