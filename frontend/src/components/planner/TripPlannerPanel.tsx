"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  ArrowUpDown,
  Bus,
  Clock,
  Crosshair,
  Footprints,
  Loader2,
  MapPin,
  Navigation,
  X,
} from "lucide-react";
import { useTransit } from "@/context/TransitContext";
import {
  fetchBusDetailsWithOutcome,
  fetchNearbyStops,
  planAtoBTrip,
  searchPlannerStops,
} from "@/lib/api";
import { formatStopName } from "@/lib/formatTransit";
import {
  JourneyLeg,
  JourneyOption,
  StopSuggestion,
  TripPlanResponse,
} from "@/types/transit";

interface TripPlannerPanelProps {
  compact?: boolean;
  initialDestination?: StopSuggestion | null;
  activeJourneyId?: string | null;
  onSelectJourney?: (journey: JourneyOption | null) => void;
  onSelectBusId?: (busId: string) => void;
  onSelectScheduledRoute?: (routeIdOrNumber: string) => void;
  onRequestMapPick?: () => void;
  pickedMapCoord?: { lat: number; lng: number } | null;
  onClose?: () => void;
}

const LEG_COLORS = ["#C62828", "#1D4ED8", "#0F766E"];

export function TripPlannerPanel({
  compact = false,
  initialDestination = null,
  activeJourneyId = null,
  onSelectJourney,
  onSelectBusId,
  onSelectScheduledRoute,
  onRequestMapPick,
  pickedMapCoord = null,
  onClose,
}: TripPlannerPanelProps) {
  const { buses, pinBus, setSelectedBusId } = useTransit();
  const busesRef = useRef(buses);
  busesRef.current = buses;
  const panelRef = useRef<HTMLDivElement | null>(null);

  const [fromQuery, setFromQuery] = useState("Current location");
  const [fromCoords, setFromCoords] = useState<{ lat: number; lng: number } | null>(
    null
  );
  const [nearbyStops500m, setNearbyStops500m] = useState<StopSuggestion[]>([]);
  const [geoDenied, setGeoDenied] = useState(false);

  const [toQuery, setToQuery] = useState(initialDestination?.name ?? "");
  const [activeField, setActiveField] = useState<"from" | "to" | null>(null);
  const [stopSuggestions, setStopSuggestions] = useState<StopSuggestion[]>([]);
  const [stopsLoading, setStopsLoading] = useState(false);
  const [planData, setPlanData] = useState<TripPlanResponse | null>(null);
  const [loading, setLoading] = useState(false);

  const runPlan = useCallback(
    async (originText: string, destText: string, coords?: { lat: number; lng: number } | null) => {
      const o = originText.trim();
      const d = destText.trim();
      if (!o || !d) return;
      setLoading(true);
      const res = await planAtoBTrip(
        o,
        d,
        busesRef.current,
        coords?.lat,
        coords?.lng
      );
      setPlanData(res);
      setLoading(false);
      if (onSelectJourney) {
        onSelectJourney(res.journeys?.[0] ?? null);
      }
    },
    [onSelectJourney]
  );

  // Sync destination whenever user clicks a stop suggestion from global search
  useEffect(() => {
    if (!initialDestination) return;
    setToQuery(initialDestination.name);
    if (fromQuery.trim()) {
      void runPlan(fromQuery, initialDestination.name, fromCoords);
    }
  }, [initialDestination, fromQuery, fromCoords, runPlan]);

  // Acquire browser location for "Current location" nearest GTFS stops within 500m
  useEffect(() => {
    if (typeof navigator === "undefined" || !("geolocation" in navigator)) {
      setGeoDenied(true);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const coords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        setFromCoords(coords);
        setGeoDenied(false);
        void fetchNearbyStops(coords.lat, coords.lng, 500, 6).then((stops) => {
          setNearbyStops500m(stops);
        });
      },
      () => {
        setGeoDenied(true);
      },
      { timeout: 3500 }
    );
  }, []);

  // Handle "Choose on map" return coordinate
  useEffect(() => {
    if (!pickedMapCoord) return;
    setFromCoords(pickedMapCoord);
    setGeoDenied(false);
    void fetchNearbyStops(pickedMapCoord.lat, pickedMapCoord.lng, 750, 5).then(
      (stops) => {
        setNearbyStops500m(stops);
        const label = stops[0]?.name ?? "Map pin location";
        setFromQuery(label);
        if (toQuery.trim()) {
          void runPlan(label, toQuery, pickedMapCoord);
        }
      }
    );
  }, [pickedMapCoord, toQuery, runPlan]);

  // Dismiss stop autocomplete on outside click
  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        setActiveField(null);
      }
    };
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, []);

  // Fetch real GTFS stop suggestions
  useEffect(() => {
    if (!activeField) {
      setStopSuggestions([]);
      setStopsLoading(false);
      return;
    }
    const raw = (activeField === "from" ? fromQuery : toQuery).trim();
    const q = raw.toLowerCase() === "current location" ? "" : raw;
    if (activeField === "from" && !q) {
      setStopSuggestions(nearbyStops500m);
      setStopsLoading(false);
      return;
    }
    if (q.length < 2) {
      setStopSuggestions([]);
      setStopsLoading(false);
      return;
    }

    let cancelled = false;
    setStopsLoading(true);
    const timer = setTimeout(() => {
      void searchPlannerStops(q, busesRef.current)
        .then((stops) => {
          if (!cancelled) setStopSuggestions(stops);
        })
        .finally(() => {
          if (!cancelled) setStopsLoading(false);
        });
    }, 150);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeField, fromQuery, toQuery, nearbyStops500m]);

  const handleSwap = () => {
    const nextFrom = toQuery || "";
    const nextTo = fromQuery === "Current location" ? nearbyStops500m[0]?.name ?? "" : fromQuery;
    setFromQuery(nextFrom);
    setToQuery(nextTo);
    setActiveField(null);
    if (nextFrom.trim() && nextTo.trim()) {
      void runPlan(nextFrom, nextTo, null);
    }
  };

  const handleSelectStop = (stop: StopSuggestion) => {
    const isFrom = activeField === "from";
    const nextFrom = isFrom ? stop.name : fromQuery;
    const nextTo = isFrom ? toQuery : stop.name;
    if (isFrom) {
      setFromCoords({ lat: stop.lat, lng: stop.lng });
      setGeoDenied(false);
    }
    setFromQuery(nextFrom);
    setToQuery(nextTo);
    setActiveField(null);
    setStopSuggestions([]);
    if (nextFrom.trim() && nextTo.trim()) {
      void runPlan(
        nextFrom,
        nextTo,
        isFrom ? { lat: stop.lat, lng: stop.lng } : fromCoords
      );
    }
  };

  const handleLegBusClick = async (leg: JourneyLeg) => {
    if (leg.busId) {
      const existing = buses.find((b) => b.id === leg.busId);
      if (existing) {
        pinBus(existing);
        setSelectedBusId(existing.id);
      } else {
        const res = await fetchBusDetailsWithOutcome(leg.busId);
        if (res.kind === "telemetry") {
          pinBus(res.bus);
          setSelectedBusId(res.bus.id);
        }
      }
      onSelectBusId?.(leg.busId);
      return;
    }
    onSelectScheduledRoute?.(leg.routeId || leg.routeNumber);
  };

  const journeys: JourneyOption[] = planData?.journeys ?? [];
  const suggestedStops = planData?.suggestedStops ?? [];

  return (
    <div
      ref={panelRef}
      className={`rounded-card border border-line bg-surface shadow-float ${
        compact ? "p-3" : "p-3.5"
      }`}
    >
      {/* Header */}
      <div className="mb-2.5 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Navigation className="h-4 w-4 text-brand" />
          <h3 className="text-[14px] font-bold text-ink">Journey Planner</h3>
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close planner"
            className="-mr-1.5 flex h-11 w-11 items-center justify-center rounded-lg text-muted hover:bg-subtle hover:text-ink"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Inputs Form */}
      <div className="relative space-y-2">
        <div className="flex items-stretch gap-2">
          <div className="min-w-0 flex-1 space-y-2">
            <div className="relative flex min-h-[44px] items-center rounded-card border border-line bg-canvas px-3 focus-within:border-brand">
              <span className="mr-2.5 h-2.5 w-2.5 shrink-0 rounded-full bg-live" />
              <input
                type="text"
                value={fromQuery}
                onFocus={() => setActiveField("from")}
                onChange={(e) => {
                  setFromQuery(e.target.value);
                  setActiveField("from");
                  if (e.target.value.toLowerCase() !== "current location") {
                    setFromCoords(null);
                  }
                }}
                placeholder="Boarding stop or area"
                aria-label="From boarding stop"
                className="min-w-0 flex-1 bg-transparent text-[13px] text-ink placeholder:text-muted focus:outline-none"
              />
              {onRequestMapPick && (
                <button
                  type="button"
                  onClick={onRequestMapPick}
                  title="Choose boarding point on map"
                  aria-label="Choose on map"
                  className="ml-1 -my-1 -mr-1.5 inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-1 rounded-chip border border-line bg-surface px-2.5 text-[11px] font-semibold text-ink hover:bg-subtle"
                >
                  <Crosshair className="h-3.5 w-3.5 text-brand" />
                  <span className="hidden sm:inline">Map</span>
                </button>
              )}
            </div>

            <div className="relative flex min-h-[44px] items-center rounded-card border border-line bg-canvas px-3 focus-within:border-brand">
              <span className="mr-2.5 h-2.5 w-2.5 shrink-0 rounded-full bg-brand" />
              <input
                type="text"
                value={toQuery}
                onFocus={() => setActiveField("to")}
                onChange={(e) => {
                  setToQuery(e.target.value);
                  setActiveField("to");
                }}
                placeholder="Destination stop (e.g. Nadergul)"
                aria-label="Destination stop"
                className="min-w-0 flex-1 bg-transparent text-[13px] text-ink placeholder:text-muted focus:outline-none"
              />
            </div>
          </div>

          <button
            type="button"
            onClick={handleSwap}
            aria-label="Swap boarding and destination stops"
            className="flex w-11 shrink-0 items-center justify-center rounded-card border border-line bg-canvas text-muted hover:bg-subtle hover:text-ink"
          >
            <ArrowUpDown className="h-4 w-4" />
          </button>
        </div>

        {/* Autocomplete Dropdown (real GTFS stops with area + serving routes) */}
        {activeField && (
          <div className="absolute left-0 right-0 top-full z-50 mt-1.5 max-h-64 overflow-y-auto rounded-card border border-line bg-surface p-1.5 shadow-float">
            {activeField === "from" && geoDenied && !fromQuery.trim() && (
              <p className="px-2.5 py-2 text-[12px] text-delay">
                Location permission denied — type a boarding stop or choose on map.
              </p>
            )}
            {stopsLoading ? (
              <div className="flex items-center gap-2 px-3 py-2.5 text-[12px] text-muted">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-brand" />
                <span>Finding GTFS stops...</span>
              </div>
            ) : stopSuggestions.length === 0 ? (
              <p className="px-3 py-2 text-[12px] text-muted">
                Type 2+ letters to search real Hyderabad stops
              </p>
            ) : (
              stopSuggestions.map((st) => (
                <button
                  key={`${st.id}-${st.name}`}
                  type="button"
                  onClick={() => handleSelectStop(st)}
                  className="flex min-h-[44px] w-full items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-subtle"
                >
                  <div className="flex min-w-0 items-start gap-2">
                    <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0 text-brand" />
                    <div className="min-w-0">
                      <p className="truncate text-[13px] font-semibold text-ink">
                        {formatStopName(st.name)}
                      </p>
                      <p className="truncate text-[11px] text-muted">
                        {st.area ? formatStopName(st.area) : "Hyderabad"}
                        {typeof st.distanceKm === "number"
                          ? ` • ${Math.round(st.distanceKm * 1000)}m`
                          : ""}
                      </p>
                    </div>
                  </div>
                  {st.routes && st.routes.length > 0 && (
                    <span className="shrink-0 text-[11px] font-medium text-muted tabular-nums">
                      {st.routes.slice(0, 3).join(", ")}
                    </span>
                  )}
                </button>
              ))
            )}
          </div>
        )}
      </div>

      {/* Geo Denied Warning if "Current location" is selected without GPS */}
      {fromQuery.toLowerCase() === "current location" && geoDenied && !fromCoords && (
        <div className="mt-2 rounded-lg border border-delay/40 bg-subtle px-3 py-2 text-[12px] text-delay">
          Location access denied — please enter a boarding stop or click{" "}
          <span className="font-semibold">Map</span> to pick where you&apos;ll board.
        </div>
      )}

      {/* Search Submit */}
      <button
        type="button"
        onClick={() => void runPlan(fromQuery, toQuery, fromCoords)}
        disabled={loading || !fromQuery.trim() || !toQuery.trim()}
        className="mt-2.5 flex min-h-[44px] w-full items-center justify-center gap-2 rounded-card bg-brand px-4 py-2 text-[13px] font-semibold text-white transition-colors hover:bg-brand-hover disabled:opacity-50"
      >
        {loading ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <ArrowRight className="h-4 w-4" />
        )}
        <span>{loading ? "Finding routes..." : "Plan Journey"}</span>
      </button>

      {/* Results */}
      {planData && !loading && (
        <div className="mt-3 space-y-2.5">
          {journeys.length > 0 ? (
            journeys.map((journey) => {
              const isSelected = activeJourneyId === journey.id;
              return (
                <div
                  key={journey.id}
                  className={`rounded-card border p-3 transition-colors ${
                    isSelected
                      ? "border-brand bg-brand-tint"
                      : "border-line bg-canvas"
                  }`}
                >
                  {/* Top Summary Header */}
                  <button
                    type="button"
                    onClick={() => onSelectJourney?.(journey)}
                    className="flex min-h-[40px] w-full items-center justify-between gap-2 text-left"
                  >
                    <div>
                      <p className="text-[15px] font-bold text-ink tabular-nums">
                        {journey.totalMins} min
                        <span className="ml-2 text-[13px] font-semibold text-muted">
                          •{" "}
                          {journey.transfers === 0
                            ? "Direct"
                            : journey.transfers === 1
                              ? "1 change"
                              : `${journey.transfers} changes`}
                        </span>
                      </p>
                      <p className="text-[11px] text-muted tabular-nums">
                        Wait {journey.waitMins}m • Ride {journey.rideMins}m
                        {journey.transferWaitMins > 0
                          ? ` • Transfer ~${journey.transferWaitMins}m`
                          : ""}
                        {journey.walkMins > 0 ? ` • Walk ${journey.walkMins}m` : ""}
                      </p>
                    </div>
                    <span className="rounded-pill border border-line bg-surface px-2.5 py-1 text-[11px] font-semibold text-brand">
                      {isSelected ? "On map" : "Show route"}
                    </span>
                  </button>

                  {/* Vertical Timeline of Legs */}
                  <div className="mt-2.5 space-y-2 border-t border-line pt-2.5">
                    {journey.legs.map((leg, idx) => {
                      const legColor = LEG_COLORS[idx % LEG_COLORS.length];
                      const nextLeg = journey.legs[idx + 1];
                      return (
                        <div key={`${journey.id}-leg-${leg.legIndex}`} className="space-y-1.5">
                          <div className="flex items-start gap-2.5">
                            <span
                              style={{ backgroundColor: legColor }}
                              className="mt-1 h-2.5 w-2.5 shrink-0 rounded-full"
                            />
                            <div className="min-w-0 flex-1 text-[12px] leading-snug text-ink">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-semibold">
                                  Leg {leg.legIndex}: Board at{" "}
                                  {formatStopName(leg.boardStopName)}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => void handleLegBusClick(leg)}
                                  className="inline-flex min-h-[28px] max-w-full items-center gap-1 rounded-chip px-2 py-1 text-left text-[11px] font-bold leading-tight text-white shadow-card hover:opacity-90 tabular-nums"
                                  style={{ backgroundColor: legColor }}
                                >
                                  <Bus className="h-3 w-3 shrink-0" />
                                  <span className="break-words whitespace-normal">
                                    Bus {leg.routeNumber}
                                  </span>
                                </button>
                                <span
                                  className={`rounded-pill border px-1.5 py-0.5 text-[10px] font-semibold ${
                                    leg.source === "live"
                                      ? "border-live/35 bg-surface text-live"
                                      : "border-line bg-surface text-muted"
                                  }`}
                                >
                                  {leg.source === "live" ? "Live" : "Scheduled"}
                                </span>
                              </div>
                              <p className="mt-0.5 text-[12px] text-muted tabular-nums">
                                Ride {leg.stopCount}{" "}
                                {leg.stopCount === 1 ? "stop" : "stops"} to{" "}
                                <span className="font-medium text-ink">
                                  {formatStopName(leg.alightStopName)}
                                </span>{" "}
                                (arr {leg.arriveTimeIST})
                              </p>
                            </div>
                          </div>

                          {nextLeg && (
                            <div className="ml-5 flex items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[11px] font-medium text-muted tabular-nums">
                              {nextLeg.walkBeforeMins > 0 ? (
                                <Footprints className="h-3.5 w-3.5 shrink-0 text-delay" />
                              ) : (
                                <Clock className="h-3.5 w-3.5 shrink-0 text-brand" />
                              )}
                              <span>
                                Change at{" "}
                                <span className="font-semibold text-ink">
                                  {formatStopName(leg.alightStopName)}
                                </span>{" "}
                                {nextLeg.walkBeforeMins > 0
                                  ? `(walk ${nextLeg.walkBeforeMins}m · wait ~${Math.max(3, journey.transferWaitMins)}m · dep ${nextLeg.boardTimeIST})`
                                  : `(wait ~${Math.max(3, journey.transferWaitMins)} min · dep ${nextLeg.boardTimeIST})`}
                              </span>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })
          ) : (
            <div className="rounded-card border border-line bg-canvas p-3.5">
              <p className="text-[13px] font-semibold text-ink">
                No routes found between these stops
              </p>
              <p className="mt-1 text-[12px] text-muted">
                {suggestedStops.length > 0
                  ? "Try boarding from one of these nearest connected GTFS stops:"
                  : "Try selecting a different boarding stop or picking a nearby main road stop on the map."}
              </p>
              {suggestedStops.length > 0 && (
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {suggestedStops.map((st) => (
                    <button
                      key={`sug-alt-${st.id}`}
                      type="button"
                      onClick={() => {
                        setFromQuery(st.name);
                        setFromCoords({ lat: st.lat, lng: st.lng });
                        void runPlan(st.name, toQuery, {
                          lat: st.lat,
                          lng: st.lng,
                        });
                      }}
                      className="min-h-[36px] rounded-pill border border-line bg-surface px-3 py-1 text-[12px] font-semibold text-ink hover:bg-subtle"
                    >
                      {formatStopName(st.name)}
                      {typeof st.distanceKm === "number"
                        ? ` (${Math.round(st.distanceKm * 1000)}m)`
                        : ""}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
