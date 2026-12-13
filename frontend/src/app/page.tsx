"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Bus,
  CalendarClock,
  CornerUpRight,
  Expand,
  Loader2,
  MapPin,
  Mic,
  Plane,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { useTransit } from "@/context/TransitContext";
import { HYDERABAD_CENTER } from "@/lib/mockTransitData";
import { matchesTransitQuery, searchTransit } from "@/lib/api";
import {
  classifyTransitCategory,
  formatRouteTitle,
  formatStopName,
} from "@/lib/formatTransit";
import { isUnverifiedVehicleCategory } from "@/lib/transitPlausibility";
import {
  busMatchesRouteKey,
  setLivePollingActiveView,
} from "@/lib/livePolling";
import {
  BusTelemetry,
  JourneyOption,
  LatLng,
  SearchSuggestionsResponse,
  ServiceFilterChip,
  StopSuggestion,
} from "@/types/transit";
import { SmartBusMap } from "@/components/map/SmartBusMap";
import { BusCard, BusCardSkeleton } from "@/components/home/BusCard";
import { NearbyBusesSheet } from "@/components/home/NearbyBusesSheet";
import { FeedCheckedFooter } from "@/components/home/FeedCheckedFooter";
import { ScheduledFallbackCard } from "@/components/home/ScheduledFallbackCard";
import { ServiceFilterChips } from "@/components/home/ServiceFilterChips";
import { BottomNav, HomeTab } from "@/components/nav/BottomNav";
import { SmartBusLogo } from "@/components/nav/SmartBusLogo";
import { InlineBusDetailView } from "@/components/bus/InlineBusDetailView";
import {
  FavoritesTabView,
  RoutesTabView,
  SettingsTabView,
} from "@/components/home/TabViews";
import { ReportIssueModal } from "@/components/modals/ReportIssueModal";
import { NotificationsDrawer } from "@/components/modals/NotificationsDrawer";
import { TripPlannerPanel } from "@/components/planner/TripPlannerPanel";
import { VoiceAssistantOverlay } from "@/components/voice/VoiceAssistantOverlay";

export default function HomePage() {
  const {
    buses,
    activeFilter,
    setActiveFilter,
    isNightServiceIST,
    loadingLiveFeed,
    feedError,
    feedErrorReason,
    retryLiveFeed,
    selectedBusId,
    setSelectedBusId,
    pinnedBus,
    pinBus,
    clearPinnedBus,
    setListScrollFrozen,
    resortBusList,
    setVoiceOpen,
    refreshNearbyAt,
    showOutOfService,
    setShowOutOfService,
    showUnverified,
    setShowUnverified,
    pipelineCounts,
    isUpdatingFeed,
    lastFetchAtMs,
    setActiveRouteKey,
  } = useTransit();
  const prefersReducedMotion = useReducedMotion();

  const busesRef = useRef(buses);
  busesRef.current = buses;

  const [activeTab, setActiveTab] = useState<HomeTab>("map");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [searching, setSearching] = useState(false);
  const [suggestions, setSuggestions] = useState<SearchSuggestionsResponse>({
    buses: [],
    stops: [],
    liveBuses: [],
    scheduledRoutes: [],
    serviceStatus: "live",
  });
  const [offlineSearchState, setOfflineSearchState] = useState<{
    query: string;
    response: SearchSuggestionsResponse;
  } | null>(null);

  // Selected Bus or Scheduled Route Detail Panel state (preserves list scroll position on Back)
  const [detailMode, setDetailMode] = useState<"live" | "scheduled" | null>(null);
  const [detailRouteId, setDetailRouteId] = useState<string | null>(null);
  const [scheduledMapBus, setScheduledMapBus] = useState<BusTelemetry | null>(null);

  // Keep shared poller + Data status -> Live polling panel synced with the open view
  useEffect(() => {
    if (detailMode === "live" && selectedBusId) {
      setActiveRouteKey(null);
      const b = busesRef.current.find((item) => item.id === selectedBusId);
      const label = b?.routeNumber
        ? `Route ${b.routeNumber} · Bus ${selectedBusId}`
        : `Bus ${selectedBusId}`;
      setLivePollingActiveView({
        activeView: "live_bus",
        activeTargetLabel: label,
        activeBusId: selectedBusId,
        activeRouteKey: b?.routeNumber || null,
      });
    } else if (detailMode === "scheduled" && detailRouteId) {
      setActiveRouteKey(detailRouteId);
      setLivePollingActiveView({
        activeView: "route",
        activeTargetLabel: `Route ${detailRouteId}`,
        activeBusId: null,
        activeRouteKey: detailRouteId,
      });
    } else {
      setActiveRouteKey(null);
      setLivePollingActiveView({
        activeView: "nearby",
        activeTargetLabel: "Nearby Hyderabad",
        activeBusId: null,
        activeRouteKey: null,
      });
    }
  }, [detailMode, selectedBusId, detailRouteId, setActiveRouteKey]);

  // Journey Planner overlay + map pick state
  const [plannerOpen, setPlannerOpen] = useState(false);
  const [plannerDestStop, setPlannerDestStop] = useState<StopSuggestion | null>(
    null
  );
  const [activeJourney, setActiveJourney] = useState<JourneyOption | null>(null);
  const [mapPickMode, setMapPickMode] = useState(false);
  const [pickedMapCoord, setPickedMapCoord] = useState<LatLng | null>(null);

  const searchBoxRef = useRef<HTMLDivElement | null>(null);
  const desktopListRef = useRef<HTMLDivElement | null>(null);
  const savedDesktopScrollRef = useRef<number>(0);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [mapCenter, setMapCenter] = useState(HYDERABAD_CENTER);
  const [mapZoom, setMapZoom] = useState(12.2);
  const [recenterNonce, setRecenterNonce] = useState(0);
  const [reportOpen, setReportOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [menuToast, setMenuToast] = useState<string | null>(null);

  // Debounced city-wide search across live TGSRTC buses + real GTFS stops + IST schedules
  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) {
      setSuggestions({
        buses: [],
        stops: [],
        liveBuses: [],
        scheduledRoutes: [],
        serviceStatus: "live",
      });
      setSearching(false);
      return;
    }

    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void searchTransit(q, busesRef.current).then((res) => {
        if (!cancelled) {
          setSuggestions(res);
          setSearching(false);
        }
      });
    }, 180);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchQuery]);

  // Restore desktop list scroll position when closing inline Bus Detail view
  useEffect(() => {
    if (detailMode === null && desktopListRef.current && savedDesktopScrollRef.current > 0) {
      const top = savedDesktopScrollRef.current;
      requestAnimationFrame(() => {
        if (desktopListRef.current) desktopListRef.current.scrollTop = top;
      });
    }
  }, [detailMode]);

  useEffect(() => {
    return () => {
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    };
  }, []);

  const handleDesktopListScroll = () => {
    if (desktopListRef.current) {
      savedDesktopScrollRef.current = desktopListRef.current.scrollTop;
    }
    setListScrollFrozen(true);
    if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = setTimeout(() => {
      setListScrollFrozen(false);
    }, 800);
  };

  // Open live bus detail cleanly inside panel/sheet + pan/zoom map
  const handleSelectBus = useCallback(
    (bus: BusTelemetry) => {
      if (desktopListRef.current && detailMode === null) {
        savedDesktopScrollRef.current = desktopListRef.current.scrollTop;
      }
      if (pinnedBus && pinnedBus.id !== bus.id) {
        clearPinnedBus();
      }
      setScheduledMapBus(null);
      setActiveJourney(null);
      setSelectedBusId(bus.id);
      setDetailMode("live");
      setDetailRouteId(null);
      setSearchFocused(false);
      setPlannerOpen(false);
      setActiveTab("map");
      setMapCenter({ lat: bus.lat, lng: bus.lng });
      setMapZoom(13.6);
      setRecenterNonce((n) => n + 1);
    },
    [pinnedBus, clearPinnedBus, setSelectedBusId, detailMode]
  );

  const handleSelectLiveSearchBus = (bus: BusTelemetry) => {
    pinBus(bus);
    setOfflineSearchState(null);
    setSearchFocused(false);
    setSearchQuery("");
    setScheduledMapBus(null);
    setActiveJourney(null);
    setDetailMode("live");
    setDetailRouteId(null);
    setPlannerOpen(false);
    setActiveTab("map");
    setMapCenter({ lat: bus.lat, lng: bus.lng });
    setMapZoom(13.6);
    setRecenterNonce((n) => n + 1);
  };

  const handleOpenScheduledRoute = useCallback((routeIdOrNumber: string) => {
    if (desktopListRef.current && detailMode === null) {
      savedDesktopScrollRef.current = desktopListRef.current.scrollTop;
    }
    setSearchFocused(false);
    setPlannerOpen(false);
    setActiveJourney(null);
    setDetailMode("scheduled");
    setDetailRouteId(routeIdOrNumber);
    setActiveTab("map");
  }, [detailMode]);

  // BUG 3 #11 & #12: Picking a GTFS stop suggestion sets it as Destination & opens Journey Planner
  const handlePickDestinationStop = (stop: StopSuggestion) => {
    setPlannerDestStop(stop);
    setPlannerOpen(true);
    setSearchFocused(false);
    setSearchQuery("");
    setDetailMode(null);
    setScheduledMapBus(null);
    setMapCenter({ lat: stop.lat, lng: stop.lng });
    setMapZoom(13.2);
    setRecenterNonce((n) => n + 1);
  };

  const handleCloseDetail = () => {
    setDetailMode(null);
    setDetailRouteId(null);
    setScheduledMapBus(null);
    setSelectedBusId(null);
    if (pinnedBus) clearPinnedBus();
  };

  const handleResetToNearby = () => {
    setSearchQuery("");
    setSearchFocused(false);
    setOfflineSearchState(null);
    clearPinnedBus();
    setDetailMode(null);
    setScheduledMapBus(null);
    setActiveJourney(null);
    resortBusList();
    setMapCenter(HYDERABAD_CENTER);
    setMapZoom(12.2);
    setRecenterNonce((n) => n + 1);
  };

  const handleExpandSearchArea = async () => {
    await refreshNearbyAt(HYDERABAD_CENTER.lat, HYDERABAD_CENTER.lng, 60);
    setMapCenter(HYDERABAD_CENTER);
    setMapZoom(11.0);
    setRecenterNonce((n) => n + 1);
  };

  const handleViewMorningSchedule = async () => {
    setSearching(true);
    const res = await searchTransit("Ameerpet", busesRef.current);
    setSearching(false);
    setOfflineSearchState({
      query: "Next Scheduled Morning Buses",
      response: res,
    });
    setSearchFocused(false);
  };

  const isBusOutOfService = useCallback(
    (b: BusTelemetry) =>
      b.verificationCategory === "out_of_service" ||
      Boolean(b.isOutOfService || b.serviceStatus === "not_in_service"),
    []
  );

  const isBusUnverifiedOrParked = useCallback(
    (b: BusTelemetry) =>
      isUnverifiedVehicleCategory(b.verificationCategory) ||
      b.verificationCategory === "parked" ||
      Boolean(b.isParked || b.serviceStatus === "parked"),
    []
  );

  const isBusVerifiedScheduled = useCallback(
    (b: BusTelemetry) => {
      if (b.verificationCategory) {
        return b.verificationCategory === "scheduled_in_service";
      }
      return !isBusOutOfService(b) && !isBusUnverifiedOrParked(b);
    },
    [isBusOutOfService, isBusUnverifiedOrParked]
  );

  const outOfServiceCount = useMemo(() => {
    if (typeof pipelineCounts?.outOfService === "number") {
      return pipelineCounts.outOfService;
    }
    const ids = new Set<string>();
    for (const b of buses) {
      if (isBusOutOfService(b)) ids.add(b.id);
    }
    return ids.size;
  }, [buses, pipelineCounts?.outOfService, isBusOutOfService]);

  const unverifiedCount = useMemo(() => {
    if (
      typeof pipelineCounts?.unverified === "number" ||
      typeof pipelineCounts?.movingGpsOnly === "number" ||
      typeof pipelineCounts?.unknownIdentity === "number"
    ) {
      return (
        (pipelineCounts?.movingGpsOnly ?? 0) +
        (pipelineCounts?.unknownIdentity ?? 0) +
        (pipelineCounts?.unverified ?? 0)
      );
    }
    return buses.filter((b) =>
      isUnverifiedVehicleCategory(b.verificationCategory)
    ).length;
  }, [
    buses,
    pipelineCounts?.movingGpsOnly,
    pipelineCounts?.unknownIdentity,
    pipelineCounts?.unverified,
  ]);

  const visibleBuses = useMemo(
    () =>
      buses.filter((b) => {
        if (isBusOutOfService(b)) return showOutOfService;
        if (isBusUnverifiedOrParked(b)) return showUnverified;
        return true;
      }),
    [buses, showOutOfService, showUnverified, isBusOutOfService, isBusUnverifiedOrParked]
  );

  // City / Airport / Intercity tab counts strictly use ONLY verified Scheduled buses
  const verifiedScheduledBuses = useMemo(
    () => buses.filter((b) => isBusVerifiedScheduled(b)),
    [buses, isBusVerifiedScheduled]
  );

  const pushpakPool = useMemo(
    () => visibleBuses.filter((b) => classifyTransitCategory(b) === "pushpak"),
    [visibleBuses]
  );

  const cityBuses = useMemo(
    () => visibleBuses.filter((b) => classifyTransitCategory(b) === "city"),
    [visibleBuses]
  );

  const intercityBuses = useMemo(
    () => visibleBuses.filter((b) => classifyTransitCategory(b) === "intercity"),
    [visibleBuses]
  );

  const filterCounts = useMemo(() => {
    let city = 0;
    let pushpak = 0;
    let intercity = 0;
    for (const b of verifiedScheduledBuses) {
      const cat = classifyTransitCategory(b);
      if (cat === "pushpak") pushpak++;
      else if (cat === "intercity") intercity++;
      else city++;
    }
    return { city, pushpak, intercity };
  }, [verifiedScheduledBuses]);

  const handleSelectFilter = useCallback(
    (nextFilter: ServiceFilterChip) => {
      setActiveFilter(nextFilter);
      setOfflineSearchState(null);
      setDetailMode(null);
      resortBusList();
      if (nextFilter === "pushpak" && pushpakPool.length > 0) {
        const firstPushpak = pushpakPool[0];
        setMapCenter({ lat: firstPushpak.lat, lng: firstPushpak.lng });
        setMapZoom(11.8);
        setRecenterNonce((n) => n + 1);
      } else if (nextFilter === "city" && cityBuses.length > 0) {
        setMapCenter(HYDERABAD_CENTER);
        setMapZoom(12.2);
        setRecenterNonce((n) => n + 1);
      }
    },
    [cityBuses.length, pushpakPool, setActiveFilter, resortBusList]
  );

  const filteredBuses = useMemo(() => {
    const basePool =
      activeFilter === "pushpak"
        ? pushpakPool
        : activeFilter === "intercity"
          ? intercityBuses
          : cityBuses;

    const q = searchQuery.trim();
    const matched = q
      ? basePool.filter(
          (b) =>
            matchesTransitQuery(b.routeNumber, q) ||
            matchesTransitQuery(b.routeName, q) ||
            matchesTransitQuery(b.origin, q) ||
            matchesTransitQuery(b.destination, q) ||
            matchesTransitQuery(b.nextStop, q) ||
            b.stops.some((s) => matchesTransitQuery(s.name, q))
        )
      : basePool;
    if (pinnedBus && !matched.some((b) => b.id === pinnedBus.id)) {
      return [pinnedBus, ...matched];
    }
    return matched;
  }, [
    activeFilter,
    cityBuses,
    intercityBuses,
    pushpakPool,
    searchQuery,
    pinnedBus,
  ]);

  // Live buses matching the currently open route view (from shared live fleet)
  const routeLiveBuses = useMemo(() => {
    if (detailMode !== "scheduled" || !detailRouteId) return [];
    const keys = [detailRouteId, scheduledMapBus?.routeNumber]
      .filter((k): k is string => Boolean(k && k.trim()))
      .map((k) => k.trim());
    if (keys.length === 0) return [];
    return buses.filter((b) => {
      if (isUnverifiedVehicleCategory(b.verificationCategory) && !showUnverified) {
        return false;
      }
      return keys.some((k) => busMatchesRouteKey(b, k));
    });
  }, [detailMode, detailRouteId, scheduledMapBus?.routeNumber, buses, showUnverified]);

  const mapBuses = useMemo(() => {
    if (detailMode === "scheduled" && routeLiveBuses.length > 0) {
      return routeLiveBuses;
    }
    return filteredBuses;
  }, [detailMode, routeLiveBuses, filteredBuses]);

  const selectedBus = useMemo(() => {
    if (detailMode === "scheduled") {
      if (routeLiveBuses.length > 0) {
        const lead = routeLiveBuses[0];
        if (
          lead.routePath.length < 2 &&
          scheduledMapBus &&
          scheduledMapBus.routePath.length >= 2
        ) {
          return { ...lead, routePath: scheduledMapBus.routePath };
        }
        return lead;
      }
      if (scheduledMapBus) return scheduledMapBus;
    }
    return (
      filteredBuses.find((b) => b.id === selectedBusId) ??
      buses.find((b) => b.id === selectedBusId) ??
      pinnedBus ??
      null
    );
  }, [
    detailMode,
    routeLiveBuses,
    scheduledMapBus,
    filteredBuses,
    buses,
    selectedBusId,
    pinnedBus,
  ]);

  const [debouncedFilteredCount, setDebouncedFilteredCount] = useState(
    filteredBuses.length
  );
  useEffect(() => {
    if (debouncedFilteredCount === 0 && filteredBuses.length > 0) {
      setDebouncedFilteredCount(filteredBuses.length);
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedFilteredCount(filteredBuses.length);
    }, 300);
    return () => clearTimeout(timer);
  }, [filteredBuses.length, debouncedFilteredCount]);

  const handleRecenterGPS = useCallback(() => {
    if (typeof navigator !== "undefined" && "geolocation" in navigator) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          setMapCenter({
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
          });
          setMapZoom(13.2);
          setRecenterNonce((n) => n + 1);
          setMenuToast("Centered on your location");
          setTimeout(() => setMenuToast(null), 2200);
        },
        () => {
          setMapCenter(HYDERABAD_CENTER);
          setMapZoom(12.2);
          setRecenterNonce((n) => n + 1);
          setMenuToast("Centered on Hyderabad");
          setTimeout(() => setMenuToast(null), 2200);
        },
        { timeout: 3000 }
      );
    } else {
      setMapCenter(HYDERABAD_CENTER);
      setMapZoom(12.2);
      setRecenterNonce((n) => n + 1);
    }
  }, []);

  const liveMatches = suggestions.liveBuses ?? suggestions.buses;
  const schedRoutes = suggestions.scheduledRoutes ?? [];
  const showFullSearchResults = searchFocused && Boolean(searchQuery.trim());

  const renderFullHeightSearchBody = () => {
    if (searching) {
      return (
        <div className="flex items-center gap-2 p-4 text-[13px] text-muted">
          <Loader2 className="h-4 w-4 animate-spin text-brand" />
          <span>Searching GTFS stops and buses...</span>
        </div>
      );
    }

    return (
      <div className="space-y-4">
        {/* Real GTFS Stops (pick destination -> triggers Journey Planner) */}
        {suggestions.stops.length > 0 && (
          <div className="space-y-1">
            <p className="px-1 text-[11px] font-semibold uppercase tracking-wide text-muted">
              Hyderabad Stops (Set Destination)
            </p>
            {suggestions.stops.map((stop) => (
              <button
                key={`sug-stop-${stop.id}`}
                type="button"
                onClick={() => handlePickDestinationStop(stop)}
                className="flex min-h-[52px] w-full items-start justify-between gap-2 rounded-card border border-line bg-canvas px-3 py-2.5 text-left transition-colors hover:bg-subtle focus:outline-none focus-visible:ring-2 focus-visible:ring-brand"
              >
                <div className="flex min-w-0 items-start gap-2.5">
                  <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
                  <div className="min-w-0">
                    <p className="truncate text-[14px] font-semibold text-ink">
                      {formatStopName(stop.name)}
                    </p>
                    <p className="truncate text-[12px] text-muted">
                      {stop.area ? formatStopName(stop.area) : "Hyderabad"}
                    </p>
                  </div>
                </div>
                {stop.routes && stop.routes.length > 0 && (
                  <div className="flex shrink-0 flex-wrap justify-end gap-1 max-w-[130px]">
                    {stop.routes.slice(0, 3).map((r) => (
                      <span
                        key={`${stop.id}-${r}`}
                        className="rounded-chip bg-surface border border-line px-1.5 py-0.5 text-[11px] font-semibold text-ink tabular-nums"
                      >
                        {r}
                      </span>
                    ))}
                  </div>
                )}
              </button>
            ))}
          </div>
        )}

        {/* Live Matching Buses */}
        {liveMatches.length > 0 && (
          <div className="space-y-1.5">
            <p className="px-1 text-[11px] font-semibold uppercase tracking-wide text-muted">
              Live Buses
            </p>
            {liveMatches.map((bus) => {
              const { title } = formatRouteTitle(
                bus.routeName,
                bus.origin,
                bus.destination
              );
              const busUnverified = isUnverifiedVehicleCategory(
                bus.verificationCategory
              );
              const badgeText =
                bus.displayedName ||
                bus.routeNumber ||
                (bus.id ? `ID ${bus.id}` : "ID");
              return (
                <button
                  key={`sug-bus-${bus.id}`}
                  type="button"
                  onClick={() => handleSelectLiveSearchBus(bus)}
                  className="flex min-h-[52px] w-full items-center gap-3 rounded-card border border-line bg-canvas px-3 py-2.5 text-left transition-colors hover:bg-subtle active:bg-brand-tint focus:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                >
                  <span
                    className={`inline-flex min-h-8 min-w-[56px] max-w-[136px] shrink-0 items-center justify-center rounded-chip px-2 py-1 text-center font-bold leading-[1.15] tabular-nums ${
                      badgeText.length > 8 ? "text-[11px]" : "text-[13px]"
                    } ${
                      busUnverified || bus.isOutOfService || bus.isParked
                        ? "border border-line bg-subtle text-muted"
                        : "bg-brand text-white"
                    }`}
                  >
                    <span className="break-words whitespace-normal">{badgeText}</span>
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[14px] font-semibold text-ink">
                      {title}
                    </p>
                    <p className="truncate text-[12px] text-muted tabular-nums">
                      {bus.isOutOfService || bus.serviceStatus === "not_in_service"
                        ? "Out of service"
                        : busUnverified
                          ? "Unverified · schedule unavailable"
                          : bus.nextStop?.trim()
                            ? `Next: ${formatStopName(bus.nextStop)} · ${
                                bus.etaMinutes === null ? "—" : `${bus.etaMinutes} min`
                              }`
                            : bus.isParked || bus.serviceStatus === "parked"
                              ? "Parked / not moving · —"
                              : bus.etaMinutes === null
                                ? "Scheduled in service · —"
                                : `${bus.etaMinutes} min`}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {/* Clickable Scheduled Routes */}
        {schedRoutes.length > 0 && (
          <div className="space-y-1.5">
            <p className="px-1 text-[11px] font-semibold uppercase tracking-wide text-muted">
              Scheduled Routes
            </p>
            {schedRoutes.map((sr) => {
              const { title } = formatRouteTitle(
                sr.routeName,
                sr.origin,
                sr.destination
              );
              return (
                <button
                  key={`sug-sched-${sr.routeNumber}-${sr.stopName ?? ""}`}
                  type="button"
                  onClick={() =>
                    handleOpenScheduledRoute(sr.routeId || sr.routeNumber)
                  }
                  className="flex min-h-[52px] w-full items-center gap-3 rounded-card border border-line bg-canvas px-3 py-2.5 text-left transition-colors hover:bg-subtle focus:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                >
                  <span className="inline-flex min-h-8 min-w-[56px] max-w-[136px] shrink-0 items-center justify-center gap-1 rounded-chip border border-line bg-surface px-2 py-1 text-center text-[12px] font-bold leading-[1.15] text-ink tabular-nums">
                    <Bus className="h-3 w-3 shrink-0 text-brand" />
                    <span className="break-words whitespace-normal">
                      {sr.routeNumber}
                    </span>
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13px] font-semibold text-ink">
                      {title}
                    </p>
                    <p className="truncate text-[12px] text-muted tabular-nums">
                      Scheduled · {sr.nextBusLabel}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {suggestions.stops.length === 0 &&
          liveMatches.length === 0 &&
          schedRoutes.length === 0 && (
            <ScheduledFallbackCard
              queryLabel={searchQuery.trim()}
              serviceStatus={suggestions.serviceStatus}
              statusMessage={suggestions.statusMessage}
              nextBusLabel={suggestions.nextBusLabel}
              scheduledRoutes={schedRoutes}
              onSelectScheduledRoute={handleOpenScheduledRoute}
              onBackToNearby={handleResetToNearby}
            />
          )}
      </div>
    );
  };

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-canvas">
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
        {/* Desktop Slim Vertical Left Icon Rail */}
        <BottomNav
          variant="desktop-rail"
          activeTab={activeTab}
          onChangeTab={(tab) => {
            setActiveTab(tab);
            setSearchFocused(false);
          }}
        />

        {/* Desktop 380px Left Panel */}
        <aside className="hidden md:flex md:w-[380px] md:shrink-0 md:flex-col md:border-r md:border-line md:bg-surface md:min-h-0 md:overflow-hidden">
          {/* Minimal Header: Logo mark + name ONLY */}
          <div className="flex shrink-0 items-center gap-2.5 border-b border-line px-4 py-3.5">
            <SmartBusLogo size="md" />
            <h1 className="text-[18px] font-bold tracking-tight text-ink">
              SmartBus
            </h1>
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {activeTab === "map" && (
              <>
                {showFullSearchResults ? (
                  <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto p-4">
                    <div className="mb-3 flex items-center justify-between">
                      <span className="text-[12px] font-semibold text-muted">
                        Results for &ldquo;{searchQuery.trim()}&rdquo;
                      </span>
                      <button
                        type="button"
                        onClick={() => setSearchFocused(false)}
                        className="text-[12px] font-semibold text-brand hover:underline"
                      >
                        Close
                      </button>
                    </div>
                    {renderFullHeightSearchBody()}
                  </div>
                ) : plannerOpen ? (
                  <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto p-3.5">
                    <TripPlannerPanel
                      initialDestination={plannerDestStop}
                      activeJourneyId={activeJourney?.id ?? null}
                      onSelectJourney={(j) => setActiveJourney(j)}
                      onSelectBusId={(bid) => {
                        setSelectedBusId(bid);
                        setDetailMode("live");
                        setPlannerOpen(false);
                      }}
                      onSelectScheduledRoute={(rid) =>
                        handleOpenScheduledRoute(rid)
                      }
                      onRequestMapPick={() => {
                        setMapPickMode(true);
                        setMenuToast("Tap map to choose boarding point");
                      }}
                      pickedMapCoord={pickedMapCoord}
                      onClose={() => {
                        setPlannerOpen(false);
                        setActiveJourney(null);
                      }}
                    />
                  </div>
                ) : detailMode ? (
                  <InlineBusDetailView
                    mode={detailMode}
                    busId={selectedBusId ?? undefined}
                    routeIdOrNumber={detailRouteId ?? undefined}
                    onBack={handleCloseDetail}
                    onSelectBus={handleSelectBus}
                    onRoutePathReady={(schedBus) => {
                      setScheduledMapBus(schedBus);
                      setMapCenter({ lat: schedBus.lat, lng: schedBus.lng });
                      setMapZoom(12.6);
                      setRecenterNonce((n) => n + 1);
                    }}
                  />
                ) : (
                  <>
                    <div className="shrink-0 border-b border-line px-4 py-2.5">
                      <ServiceFilterChips
                        activeFilter={activeFilter}
                        onSelectFilter={handleSelectFilter}
                        counts={filterCounts}
                      />
                    </div>

                    <div
                      ref={desktopListRef}
                      onScroll={handleDesktopListScroll}
                      className="thin-scrollbar min-h-0 flex-1 space-y-2 overflow-y-auto p-4"
                    >
                      {offlineSearchState && (
                        <ScheduledFallbackCard
                          queryLabel={offlineSearchState.query}
                          serviceStatus={offlineSearchState.response.serviceStatus}
                          statusMessage={offlineSearchState.response.statusMessage}
                          nextBusLabel={offlineSearchState.response.nextBusLabel}
                          scheduledRoutes={offlineSearchState.response.scheduledRoutes}
                          onSelectScheduledRoute={handleOpenScheduledRoute}
                          onBackToNearby={handleResetToNearby}
                        />
                      )}

                      <div className="flex items-center justify-between gap-2 px-0.5 pb-0.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <h2 className="truncate text-[13px] font-semibold text-muted tabular-nums">
                            {debouncedFilteredCount}{" "}
                            {debouncedFilteredCount === 1 ? "bus" : "buses"} nearby
                          </h2>
                          {isUpdatingFeed && (
                            <span className="inline-flex shrink-0 items-center rounded-pill border border-line bg-subtle px-2 py-0.5 text-[10px] font-medium text-muted">
                              Updating...
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={resortBusList}
                          title="Sort by ETA"
                          className="inline-flex min-h-[32px] items-center gap-1 rounded-chip px-2 text-[12px] font-semibold text-muted hover:bg-subtle hover:text-ink"
                        >
                          <RefreshCw className="h-3 w-3" />
                          <span>Refresh</span>
                        </button>
                      </div>

                      {(unverifiedCount > 0 || showUnverified) && (
                        <label className="flex cursor-pointer items-center justify-between gap-2 rounded-card border border-line bg-canvas px-3 py-1.5 text-[12px] text-muted transition-colors hover:text-ink">
                          <span className="truncate font-medium">
                            Show unverified vehicles
                            {unverifiedCount > 0 ? (
                              <span className="ml-1 tabular-nums text-[11px] opacity-80">
                                ({unverifiedCount})
                              </span>
                            ) : null}
                          </span>
                          <input
                            type="checkbox"
                            checked={showUnverified}
                            onChange={(e) => setShowUnverified(e.target.checked)}
                            className="h-3.5 w-3.5 rounded border-line accent-brand"
                          />
                        </label>
                      )}

                      {(outOfServiceCount > 0 || showOutOfService) && (
                        <label className="flex cursor-pointer items-center justify-between gap-2 rounded-card border border-line bg-canvas px-3 py-1.5 text-[12px] text-muted transition-colors hover:text-ink">
                          <span className="truncate font-medium">
                            Show out of service
                            {outOfServiceCount > 0 ? (
                              <span className="ml-1 tabular-nums text-[11px] opacity-80">
                                ({outOfServiceCount})
                              </span>
                            ) : null}
                          </span>
                          <input
                            type="checkbox"
                            checked={showOutOfService}
                            onChange={(e) => setShowOutOfService(e.target.checked)}
                            className="h-3.5 w-3.5 rounded border-line accent-brand"
                          />
                        </label>
                      )}

                      {loadingLiveFeed && filteredBuses.length === 0 ? (
                        <div className="space-y-2">
                          <BusCardSkeleton />
                          <BusCardSkeleton />
                          <BusCardSkeleton />
                          <BusCardSkeleton />
                        </div>
                      ) : feedError && filteredBuses.length === 0 ? (
                        <div className="rounded-card border border-line bg-canvas p-5 text-center">
                          <AlertCircle className="mx-auto mb-2 h-6 w-6 text-heavy" />
                          <p className="text-[14px] font-semibold text-ink">
                            Unable to reach live transit feed
                          </p>
                          <p className="mt-1 text-[12px] text-muted">
                            {feedErrorReason || "Check your connection and retry loading live TGSRTC buses."}
                          </p>
                          <button
                            type="button"
                            onClick={() => void retryLiveFeed()}
                            className="mt-3 inline-flex min-h-[44px] items-center justify-center gap-2 rounded-card bg-brand px-4 py-2 text-[13px] font-semibold text-white hover:bg-brand-hover"
                          >
                            <RefreshCw className="h-4 w-4" />
                            <span>Retry</span>
                          </button>
                        </div>
                      ) : filteredBuses.length === 0 && !offlineSearchState ? (
                        <div className="rounded-card border border-line bg-canvas p-5 text-center">
                          <p className="text-[14px] font-semibold text-ink">
                            No verified live buses right now
                          </p>
                          <p className="mt-1 text-[12px] text-muted">
                            Only verified Scheduled in service buses are shown by default.
                          </p>
                          <div className="mt-3 flex flex-col gap-2">
                            {!showUnverified && unverifiedCount > 0 && (
                              <button
                                type="button"
                                onClick={() => setShowUnverified(true)}
                                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-card border border-line bg-surface px-3 py-2 text-[13px] font-semibold text-ink shadow-card hover:bg-subtle"
                              >
                                <span>
                                  Show unverified vehicles ({unverifiedCount})
                                </span>
                              </button>
                            )}
                            {!showOutOfService && outOfServiceCount > 0 && (
                              <button
                                type="button"
                                onClick={() => setShowOutOfService(true)}
                                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-card border border-line bg-surface px-3 py-2 text-[13px] font-semibold text-ink shadow-card hover:bg-subtle"
                              >
                                <span>
                                  Show out of service ({outOfServiceCount})
                                </span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleExpandSearchArea()}
                              className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-card border border-line bg-surface px-3 py-2 text-[13px] font-semibold text-ink shadow-card hover:bg-subtle"
                            >
                              <Expand className="h-4 w-4 text-brand" />
                              <span>Widen Search (60 km)</span>
                            </button>
                            {activeFilter !== "pushpak" && isNightServiceIST && (
                              <button
                                type="button"
                                onClick={() => handleSelectFilter("pushpak")}
                                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-card border border-line bg-surface px-3 py-2 text-[13px] font-semibold text-ink shadow-card hover:bg-subtle"
                              >
                                <Plane className="h-4 w-4 text-brand" />
                                <span>24/7 Airport Buses</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleViewMorningSchedule()}
                              className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-card bg-brand px-3 py-2 text-[13px] font-semibold text-white hover:bg-brand-hover"
                            >
                              <CalendarClock className="h-4 w-4" />
                              <span>Morning Schedule</span>
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="space-y-2">
                          {filteredBuses.map((bus) => (
                            <motion.div
                              key={`desk-${bus.id}`}
                              layout="position"
                              initial={prefersReducedMotion ? false : { opacity: 0 }}
                              animate={{ opacity: 1 }}
                              transition={{
                                duration: prefersReducedMotion ? 0 : 0.24,
                                ease: "easeOut",
                              }}
                            >
                              <BusCard
                                bus={bus}
                                selected={selectedBusId === bus.id}
                                lastFetchAtMs={lastFetchAtMs}
                                feedError={feedError}
                                onClick={() => handleSelectBus(bus)}
                              />
                            </motion.div>
                          ))}
                        </div>
                      )}
                    </div>
                    <FeedCheckedFooter
                      lastFetchAtMs={lastFetchAtMs}
                      isUpdatingFeed={isUpdatingFeed}
                    />
                  </>
                )}
              </>
            )}

            {activeTab === "routes" && <RoutesTabView />}
            {activeTab === "favorites" && <FavoritesTabView />}
            {activeTab === "settings" && (
              <SettingsTabView
                onOpenNotifications={() => setNotifOpen(true)}
                onOpenReport={() => setReportOpen(true)}
              />
            )}
          </div>
        </aside>

        {/* Mobile-only Tab Content when not on Map tab */}
        {activeTab !== "map" && (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:hidden">
            {activeTab === "routes" && <RoutesTabView />}
            {activeTab === "favorites" && <FavoritesTabView />}
            {activeTab === "settings" && (
              <SettingsTabView
                onOpenNotifications={() => setNotifOpen(true)}
                onOpenReport={() => setReportOpen(true)}
              />
            )}
          </div>
        )}

        {/* Map Canvas */}
        <div
          className={
            activeTab === "map"
              ? "relative flex min-h-0 flex-1 flex-col overflow-hidden"
              : "hidden min-h-0 flex-1 flex-col overflow-hidden md:flex"
          }
        >
          <div className="relative z-0 isolate min-h-0 flex-1 overflow-hidden bg-subtle">
            <SmartBusMap
              buses={mapBuses}
              selectedBusId={
                detailMode === "scheduled" && routeLiveBuses.length > 0
                  ? routeLiveBuses[0].id
                  : selectedBusId
              }
              focusBus={selectedBus}
              showPolyline={true}
              activeJourney={activeJourney}
              mapPickMode={mapPickMode}
              onPickMapLocation={(coord) => {
                setPickedMapCoord(coord);
                setMapPickMode(false);
                setMenuToast(null);
              }}
              onSelectBus={handleSelectBus}
              onRecenter={handleRecenterGPS}
              center={mapCenter}
              zoom={mapZoom}
              recenterNonce={recenterNonce}
              compactMarkers={false}
              showMissingKeyBanner={true}
              showControls={true}
              mapInstanceId="smartbus-home-map"
            />

            {/* Floating Search Bar Over Map (full width on mobile, 360px on desktop; 48px high, 12px radius, shadow-md) */}
            <div className="pointer-events-none absolute left-4 right-4 top-4 z-30 md:right-auto md:w-[360px]">
              <div
                data-search-container="true"
                ref={searchBoxRef}
                className="relative"
              >
                <div className="pointer-events-auto flex h-12 items-center gap-1.5 rounded-card border border-line bg-surface px-3 shadow-float focus-within:border-brand">
                  <Search className="h-4 w-4 shrink-0 text-muted" />
                  <input
                    type="text"
                    value={searchQuery}
                    onFocus={() => setSearchFocused(true)}
                    onChange={(e) => {
                      const nextVal = e.target.value;
                      setSearchQuery(nextVal);
                      setSearchFocused(true);
                      setOfflineSearchState(null);
                      setSearching(Boolean(nextVal.trim()));
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        setSearchFocused(false);
                      }
                    }}
                    placeholder="Search stop or bus route"
                    aria-label="Search stops or bus routes"
                    className="min-w-0 flex-1 bg-transparent text-[14px] text-ink placeholder:text-muted focus:outline-none"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearchQuery("");
                        setSearching(false);
                        setSearchFocused(false);
                      }}
                      aria-label="Clear search"
                      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-subtle hover:text-ink"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setVoiceOpen(true)}
                    aria-label="Voice search"
                    title="Voice search"
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-subtle hover:text-ink"
                  >
                    <Mic className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setPlannerOpen((prev) => !prev);
                      setSearchFocused(false);
                    }}
                    aria-expanded={plannerOpen}
                    aria-label="Directions A to B"
                    title="Directions"
                    className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg transition-colors ${
                      plannerOpen
                        ? "bg-brand text-white"
                        : "bg-subtle text-ink hover:bg-brand-tint hover:text-brand"
                    }`}
                  >
                    <CornerUpRight className="h-4 w-4" />
                  </button>
                </div>
              </div>
            </div>

            {/* Mobile Full-Height Search & Planner Overlays (never nested tiny box, clean z-40 layer) */}
            {showFullSearchResults && (
              <div className="pointer-events-auto absolute inset-x-0 bottom-0 top-[76px] z-40 overflow-y-auto border-t border-line bg-surface p-4 md:hidden">
                <div className="mb-3 flex items-center justify-between">
                  <span className="text-[12px] font-semibold text-muted">
                    Results for &ldquo;{searchQuery.trim()}&rdquo;
                  </span>
                  <button
                    type="button"
                    onClick={() => setSearchFocused(false)}
                    className="text-[12px] font-semibold text-brand"
                  >
                    Close
                  </button>
                </div>
                {renderFullHeightSearchBody()}
              </div>
            )}

            {plannerOpen && (
              <div className="pointer-events-auto absolute inset-x-3 bottom-3 top-[76px] z-40 overflow-y-auto md:hidden">
                <TripPlannerPanel
                  initialDestination={plannerDestStop}
                  activeJourneyId={activeJourney?.id ?? null}
                  onSelectJourney={(j) => setActiveJourney(j)}
                  onSelectBusId={(bid) => {
                    setSelectedBusId(bid);
                    setDetailMode("live");
                    setPlannerOpen(false);
                  }}
                  onSelectScheduledRoute={(rid) =>
                    handleOpenScheduledRoute(rid)
                  }
                  onRequestMapPick={() => {
                    setMapPickMode(true);
                    setPlannerOpen(false);
                    setMenuToast("Tap map to choose boarding point");
                  }}
                  pickedMapCoord={pickedMapCoord}
                  onClose={() => {
                    setPlannerOpen(false);
                    setActiveJourney(null);
                  }}
                />
              </div>
            )}

            {/* Map Pick Mode Banner */}
            {mapPickMode && (
              <div className="pointer-events-auto absolute bottom-6 left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 rounded-pill border border-brand bg-surface px-4 py-2 text-[12px] font-semibold text-ink shadow-float">
                <span>Tap on map to pick boarding location</span>
                <button
                  type="button"
                  onClick={() => setMapPickMode(false)}
                  className="text-brand hover:underline"
                >
                  Cancel
                </button>
              </div>
            )}

            {/* Subtle Toast */}
            <AnimatePresence>
              {menuToast && !mapPickMode && (
                <motion.div
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 8 }}
                  className="pointer-events-none absolute left-1/2 top-20 z-30 -translate-x-1/2 rounded-pill border border-line bg-surface px-3.5 py-1.5 text-[12px] font-medium text-ink shadow-float md:top-4"
                >
                  {menuToast}
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {/* Mobile-Only Draggable Nearby Buses / Detail Bottom Sheet */}
          <div className="md:hidden">
            <NearbyBusesSheet
              buses={filteredBuses}
              selectedBusId={selectedBusId}
              onSelectBus={handleSelectBus}
              activeFilter={activeFilter}
              onSelectFilter={handleSelectFilter}
              filterCounts={filterCounts}
              isNightServiceIST={isNightServiceIST}
              loadingLiveFeed={loadingLiveFeed}
              feedError={feedError}
              feedErrorReason={feedErrorReason}
              onRetry={() => void retryLiveFeed()}
              onExpandArea={() => void handleExpandSearchArea()}
              onViewMorningSchedule={() => void handleViewMorningSchedule()}
              detailMode={detailMode}
              detailBusId={selectedBusId}
              detailRouteId={detailRouteId}
              onCloseDetail={handleCloseDetail}
              onRoutePathReady={(schedBus) => {
                setScheduledMapBus(schedBus);
                setMapCenter({ lat: schedBus.lat, lng: schedBus.lng });
                setMapZoom(12.6);
                setRecenterNonce((n) => n + 1);
              }}
              onScrollFreezeChange={setListScrollFrozen}
              showOutOfService={showOutOfService}
              onToggleOutOfService={setShowOutOfService}
              outOfServiceCount={outOfServiceCount}
              showUnverified={showUnverified}
              onToggleUnverified={setShowUnverified}
              unverifiedCount={unverifiedCount}
              isUpdatingFeed={isUpdatingFeed}
              lastFetchAtMs={lastFetchAtMs}
            />
          </div>
        </div>
      </div>

      {/* Mobile-Only Fixed Bottom Navigation Bar */}
      <div className="md:hidden">
        <BottomNav
          variant="mobile"
          activeTab={activeTab}
          onChangeTab={(tab) => {
            setActiveTab(tab);
            setSearchFocused(false);
          }}
        />
      </div>

      {/* Overlays & Modals */}
      <VoiceAssistantOverlay />
      <ReportIssueModal
        open={reportOpen}
        onClose={() => setReportOpen(false)}
        defaultBusId={selectedBusId}
      />
      <NotificationsDrawer
        open={notifOpen}
        onClose={() => setNotifOpen(false)}
      />
    </div>
  );
}
