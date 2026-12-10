"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  BarChart3,
  Bell,
  Bus,
  Layers,
  LocateFixed,
  MapPin,
  Menu,
  Mic,
  Search,
  X,
} from "lucide-react";
import { AnimatePresence, motion } from "framer-motion";
import { useTransit } from "@/context/TransitContext";
import { HYDERABAD_CENTER } from "@/lib/mockTransitData";
import { searchTransit } from "@/lib/api";
import {
  BusTelemetry,
  SearchSuggestionsResponse,
  StopSuggestion,
} from "@/types/transit";
import { SmartBusMap } from "@/components/map/SmartBusMap";
import { NearbyBusesSheet } from "@/components/home/NearbyBusesSheet";
import { BottomNav, HomeTab } from "@/components/nav/BottomNav";
import {
  FavoritesTabView,
  RoutesTabView,
  SettingsTabView,
} from "@/components/home/TabViews";
import { ReportIssueModal } from "@/components/modals/ReportIssueModal";
import { NotificationsDrawer } from "@/components/modals/NotificationsDrawer";
import { VoiceAssistantOverlay } from "@/components/voice/VoiceAssistantOverlay";

const POPULAR_STOPS: StopSuggestion[] = [
  { id: "pop-ameerpet", name: "Ameerpet", lat: 17.4375, lng: 78.4483 },
  { id: "pop-secbad", name: "Secunderabad", lat: 17.4399, lng: 78.5011 },
  { id: "pop-gachibowli", name: "Gachibowli", lat: 17.4401, lng: 78.3489 },
  { id: "pop-kphb", name: "KPHB Colony", lat: 17.4948, lng: 78.3821 },
  { id: "pop-charminar", name: "Charminar", lat: 17.3616, lng: 78.4747 },
  { id: "pop-mehdipatnam", name: "Mehdipatnam", lat: 17.3958, lng: 78.4312 },
];

export default function HomePage() {
  const router = useRouter();
  const {
    buses,
    selectedBusId,
    setSelectedBusId,
    setVoiceOpen,
    settings,
    reports,
    notifiedBusIds,
    refreshNearbyAt,
    ensureBusInList,
  } = useTransit();

  const [activeTab, setActiveTab] = useState<HomeTab>("map");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [searching, setSearching] = useState(false);
  const [suggestions, setSuggestions] = useState<SearchSuggestionsResponse>({
    buses: [],
    stops: [],
  });
  const searchBoxRef = useRef<HTMLDivElement | null>(null);
  const [mapCenter, setMapCenter] = useState(HYDERABAD_CENTER);
  const [mapZoom, setMapZoom] = useState(12.2);
  const [recenterNonce, setRecenterNonce] = useState(0);
  const [showTraffic, setShowTraffic] = useState(true);
  const [reportOpen, setReportOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [menuToast, setMenuToast] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  // Debounced live search suggestions from FastAPI /api/v1/search (with local fallback)
  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) {
      setSuggestions({ buses: [], stops: [] });
      setSearching(false);
      return;
    }

    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void searchTransit(q, buses).then((res) => {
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
  }, [searchQuery, buses]);

  // Close suggestions dropdown on outside click
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (
        searchBoxRef.current &&
        !searchBoxRef.current.contains(e.target as Node)
      ) {
        setSearchFocused(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const handleSelectBusSuggestion = (bus: BusTelemetry) => {
    ensureBusInList(bus);
    setMapCenter({ lat: bus.lat, lng: bus.lng });
    setMapZoom(13.4);
    setRecenterNonce((n) => n + 1);
    setSearchQuery("");
    setSearchFocused(false);
    setMenuToast(`Tracking Route ${bus.routeNumber}`);
    setTimeout(() => setMenuToast(null), 2200);
  };

  const handleSelectStopSuggestion = async (stop: StopSuggestion) => {
    setMapCenter({ lat: stop.lat, lng: stop.lng });
    setMapZoom(13.2);
    setRecenterNonce((n) => n + 1);
    setSearchQuery("");
    setSearchFocused(false);
    setMenuToast(`Showing buses near ${stop.name}`);
    setTimeout(() => setMenuToast(null), 2400);
    await refreshNearbyAt(stop.lat, stop.lng);
  };

  const filteredBuses = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return buses;
    return buses.filter(
      (b) =>
        b.routeNumber.toLowerCase().includes(q) ||
        b.routeName.toLowerCase().includes(q) ||
        b.origin.toLowerCase().includes(q) ||
        b.destination.toLowerCase().includes(q) ||
        b.nextStop.toLowerCase().includes(q) ||
        b.stops.some((s) => s.name.toLowerCase().includes(q))
    );
  }, [buses, searchQuery]);

  const handleSelectBus = useCallback(
    (bus: BusTelemetry) => setSelectedBusId(bus.id),
    [setSelectedBusId]
  );

  const selectedBus = useMemo(
    () =>
      filteredBuses.find((b) => b.id === selectedBusId) ??
      filteredBuses[0] ??
      null,
    [filteredBuses, selectedBusId]
  );

  const handleRecenterGPS = () => {
    if (typeof navigator !== "undefined" && "geolocation" in navigator) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          setMapCenter({
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
          });
          setMapZoom(13.2);
          setRecenterNonce((n) => n + 1);
          setMenuToast("Centered on your GPS location");
          setTimeout(() => setMenuToast(null), 2200);
        },
        () => {
          setMapCenter(HYDERABAD_CENTER);
          setMapZoom(12.2);
          setRecenterNonce((n) => n + 1);
          setMenuToast("Centered on Hyderabad Metro Corridor");
          setTimeout(() => setMenuToast(null), 2200);
        },
        { timeout: 3000 }
      );
    } else {
      setMapCenter(HYDERABAD_CENTER);
      setMapZoom(12.2);
      setRecenterNonce((n) => n + 1);
    }
  };

  const hasUnreadBell = reports.length > 0 || notifiedBusIds.length > 0;

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-[#121212]">
      {/* Top Bar */}
      <header className="z-30 flex shrink-0 items-center justify-between border-b border-[#2C2C2E] bg-[#121212] px-4 py-3">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setMenuOpen((prev) => !prev)}
            aria-label="Open corridor menu"
            className="flex h-9 w-9 items-center justify-center rounded-lg text-white hover:bg-[#1C1C1E]"
          >
            <Menu className="h-5 w-5" />
          </button>
          <span className="text-[17px] font-bold tracking-tight text-white">
            SmartBus AI
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => router.push("/analytics")}
            aria-label="Open Transit Analytics"
            title="Transit Analytics"
            className="flex h-9 w-9 items-center justify-center rounded-lg text-[#10B981] hover:bg-[#1C1C1E]"
          >
            <BarChart3 className="h-5 w-5" />
          </button>

          <button
            type="button"
            onClick={() => setNotifOpen(true)}
            aria-label="Open live notifications"
            className="relative flex h-9 w-9 items-center justify-center rounded-lg text-white hover:bg-[#1C1C1E]"
          >
            <Bell className="h-5 w-5" />
            {hasUnreadBell && (
              <span className="absolute right-2 top-2 h-2 w-2 rounded-full bg-[#10B981]" />
            )}
          </button>
        </div>
      </header>

      {/* Quick Corridor Menu Dropdown */}
      <AnimatePresence>
        {menuOpen && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            className="absolute left-4 top-14 z-40 w-60 rounded-xl border border-[#2C2C2E] bg-[#1C1C1E] p-2 shadow-xl"
          >
            <p className="px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wider text-[#A1A1AA]">
              Hyderabad Corridors
            </p>
            {[
              { label: "All Active Buses", query: "" },
              { label: "IT Corridor (218 / 10H)", query: "Gachibowli" },
              { label: "KPHB / JNTU (5A)", query: "KPHB" },
              { label: "Old City (45)", query: "Charminar" },
            ].map((item) => (
              <button
                key={item.label}
                type="button"
                onClick={() => {
                  setSearchQuery(item.query);
                  setActiveTab("map");
                  setMenuOpen(false);
                }}
                className="w-full rounded-lg px-2.5 py-2 text-left text-xs font-medium text-white hover:bg-[#2C2C2E]"
              >
                {item.label}
              </button>
            ))}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Main Content Area */}
      {activeTab === "map" && (
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Interactive Dark-Mode Google Map */}
          <div className="relative min-h-0 flex-1 overflow-hidden bg-[#121212]">
            <SmartBusMap
              buses={filteredBuses}
              selectedBusId={selectedBusId}
              focusBus={selectedBus}
              showPolyline={true}
              showTraffic={showTraffic}
              onSelectBus={handleSelectBus}
              center={mapCenter}
              zoom={mapZoom}
              recenterNonce={recenterNonce}
              compactMarkers={settings.compactMarkers}
              showMissingKeyBanner={true}
              mapInstanceId="smartbus-home-map"
            />

            {/* Floating "Where to?" Search Bar with Mic Trigger & Live Suggestions */}
            <div
              ref={searchBoxRef}
              className="pointer-events-none absolute left-3.5 right-3.5 top-3.5 z-30"
            >
              <div className="pointer-events-auto flex items-center gap-2.5 rounded-xl border border-[#2C2C2E] bg-[#1C1C1E] px-3.5 py-2.5 shadow-lg">
                <Search className="h-4 w-4 shrink-0 text-[#A1A1AA]" />
                <input
                  type="text"
                  value={searchQuery}
                  onFocus={() => setSearchFocused(true)}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setSearchFocused(true);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setSearchFocused(false);
                  }}
                  placeholder="Where to? (e.g. Ameerpet, 158H/F)"
                  aria-label="Where to?"
                  className="w-full bg-transparent text-sm text-white placeholder:text-[#A1A1AA] focus:outline-none"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery("");
                      setSuggestions({ buses: [], stops: [] });
                    }}
                    aria-label="Clear search"
                    className="rounded-md p-1 text-[#A1A1AA] hover:text-white"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setVoiceOpen(true)}
                  aria-label="Open Voice Assistant"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[#10B981] transition-colors hover:bg-[#2C2C2E]"
                >
                  <Mic className="h-5 w-5" />
                </button>
              </div>

              {/* Autocomplete Suggestions Dropdown */}
              <AnimatePresence>
                {searchFocused && (
                  <motion.div
                    initial={{ opacity: 0, y: -4 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -4 }}
                    transition={{ duration: 0.14 }}
                    className="pointer-events-auto mt-2 max-h-72 overflow-y-auto rounded-xl border border-[#2C2C2E] bg-[#1C1C1E] p-2 shadow-2xl"
                  >
                    {!searchQuery.trim() ? (
                      <div>
                        <p className="px-2 py-1 text-[10px] font-semibold tracking-wider text-[#A1A1AA] uppercase">
                          Popular Hyderabad Hubs
                        </p>
                        <div className="mt-1 flex flex-wrap gap-1.5 px-1 pb-1">
                          {POPULAR_STOPS.map((stop) => (
                            <button
                              key={stop.id}
                              type="button"
                              onClick={() => void handleSelectStopSuggestion(stop)}
                              className="inline-flex items-center gap-1 rounded-lg border border-[#2C2C2E] bg-[#121212] px-2.5 py-1.5 text-xs font-medium text-white hover:border-[#10B981]"
                            >
                              <MapPin className="h-3 w-3 text-[#10B981]" />
                              <span>{stop.name}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : searching &&
                      suggestions.buses.length === 0 &&
                      suggestions.stops.length === 0 ? (
                      <p className="px-3 py-3 text-xs text-[#A1A1AA]">
                        Searching Hyderabad routes &amp; stops...
                      </p>
                    ) : suggestions.buses.length === 0 &&
                      suggestions.stops.length === 0 ? (
                      <p className="px-3 py-3 text-xs text-[#A1A1AA]">
                        No matching routes or stops for &ldquo;{searchQuery}&rdquo;
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {suggestions.buses.length > 0 && (
                          <div>
                            <p className="px-2 py-1 text-[10px] font-semibold tracking-wider text-[#A1A1AA] uppercase">
                              Live Buses
                            </p>
                            {suggestions.buses.map((bus) => (
                              <button
                                key={`sug-bus-${bus.id}`}
                                type="button"
                                onClick={() => handleSelectBusSuggestion(bus)}
                                className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-2 text-left hover:bg-[#2C2C2E]"
                              >
                                <div className="flex min-w-0 items-center gap-2.5">
                                  <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[#10B981] px-2 py-0.5 text-[11px] font-bold text-[#09090B]">
                                    <Bus className="h-3 w-3" />
                                    {bus.routeNumber}
                                  </span>
                                  <div className="min-w-0">
                                    <p className="truncate text-xs font-semibold text-white">
                                      {bus.routeName}
                                    </p>
                                    <p className="truncate text-[11px] text-[#A1A1AA]">
                                      Next: {bus.nextStop}
                                    </p>
                                  </div>
                                </div>
                                <span className="shrink-0 text-xs font-bold text-[#10B981]">
                                  {bus.etaMinutes}m
                                </span>
                              </button>
                            ))}
                          </div>
                        )}

                        {suggestions.stops.length > 0 && (
                          <div>
                            <p className="px-2 py-1 text-[10px] font-semibold tracking-wider text-[#A1A1AA] uppercase">
                              Hyderabad Stops
                            </p>
                            {suggestions.stops.map((stop) => (
                              <button
                                key={`sug-stop-${stop.id}`}
                                type="button"
                                onClick={() => void handleSelectStopSuggestion(stop)}
                                className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left hover:bg-[#2C2C2E]"
                              >
                                <MapPin className="h-4 w-4 shrink-0 text-[#10B981]" />
                                <span className="truncate text-xs font-medium text-white">
                                  {stop.name}
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            {/* Right-Edge Floating Circular Buttons: Live Traffic, Recenter GPS & Report Issue */}
            <div className="pointer-events-none absolute bottom-5 right-3.5 z-20 flex flex-col gap-2.5">
              <button
                type="button"
                onClick={() => setShowTraffic((prev) => !prev)}
                aria-label="Toggle live traffic layer"
                aria-pressed={showTraffic}
                title={showTraffic ? "Live Traffic: ON" : "Live Traffic: OFF"}
                className={`pointer-events-auto flex h-11 w-11 items-center justify-center rounded-full border bg-zinc-950/90 backdrop-blur-md shadow-lg transition-all hover:bg-zinc-900 active:scale-95 ${
                  showTraffic
                    ? "border-emerald-500/60 text-emerald-400 ring-1 ring-emerald-500/30"
                    : "border-white/15 text-zinc-400"
                }`}
              >
                <Layers className="h-5 w-5" />
              </button>

              <button
                type="button"
                onClick={handleRecenterGPS}
                aria-label="Recenter GPS"
                title="Recenter GPS"
                className="pointer-events-auto flex h-11 w-11 items-center justify-center rounded-full border border-[#2C2C2E] bg-[#1C1C1E] text-white shadow-lg transition-transform hover:bg-[#2C2C2E] active:scale-95"
              >
                <LocateFixed className="h-5 w-5" />
              </button>

              <button
                type="button"
                onClick={() => setReportOpen(true)}
                aria-label="Report Issue"
                title="Report Issue"
                className="pointer-events-auto flex h-11 w-11 items-center justify-center rounded-full border border-[#2C2C2E] bg-[#1C1C1E] text-[#F59E0B] shadow-lg transition-transform hover:bg-[#2C2C2E] active:scale-95"
              >
                <AlertTriangle className="h-5 w-5" />
              </button>
            </div>

            {/* Subtle GPS Toast */}
            <AnimatePresence>
              {menuToast && (
                <motion.div
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 8 }}
                  className="pointer-events-none absolute left-1/2 top-[72px] z-30 -translate-x-1/2 rounded-full border border-[#2C2C2E] bg-[#1C1C1E] px-3.5 py-1.5 text-xs font-medium text-white shadow-lg"
                >
                  {menuToast}
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {/* Draggable Nearby Buses Bottom Sheet */}
          <NearbyBusesSheet
            buses={filteredBuses}
            selectedBusId={selectedBusId}
            onSelectBus={(bus) => setSelectedBusId(bus.id)}
          />
        </div>
      )}

      {activeTab === "routes" && <RoutesTabView />}
      {activeTab === "favorites" && <FavoritesTabView />}
      {activeTab === "settings" && <SettingsTabView />}

      {/* Fixed 4-Tab Bottom Navigation Bar */}
      <BottomNav activeTab={activeTab} onChangeTab={setActiveTab} />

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
