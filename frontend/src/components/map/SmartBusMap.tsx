"use client";

import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  AdvancedMarker,
  AdvancedMarkerAnchorPoint,
  ColorScheme,
  Map as GoogleMap,
  useMap,
  useMapsLibrary,
} from "@vis.gl/react-google-maps";
import { MarkerClusterer, SuperClusterAlgorithm } from "@googlemaps/markerclusterer";
import { motion } from "framer-motion";
import { AlertCircle, Layers, LocateFixed, Minus, Plus, X } from "lucide-react";
import { BusTelemetry, JourneyOption, LatLng } from "@/types/transit";
import { HYDERABAD_CENTER } from "@/lib/mockTransitData";
import { useMapsConfig } from "./MapsProvider";
import { useTransit } from "@/context/TransitContext";
import { useSmoothBusPositions } from "@/hooks/useSmoothBusPositions";
import {
  getCachedRoadRouteSync,
  getRoadSnappedRoute,
  snapPointToRoadPath,
} from "@/lib/roadRouting";

export const BRAND_COLOR = "#C62828";

/**
 * Muted basemap style definitions (soft grey land, pale blue water, white roads; dark #1a1d21;
 * POIs & transit icons hidden, major roads & area names preserved).
 */
export const MUTED_LIGHT_MAP_STYLES: google.maps.MapTypeStyle[] = [
  { elementType: "geometry", stylers: [{ color: "#eef0f3" }] },
  { elementType: "labels.text.fill", stylers: [{ color: "#4b5563" }] },
  { elementType: "labels.text.stroke", stylers: [{ color: "#ffffff" }, { weight: 3 }] },
  { featureType: "water", elementType: "geometry", stylers: [{ color: "#cfe2f3" }] },
  { featureType: "water", elementType: "labels.text.fill", stylers: [{ color: "#64748b" }] },
  { featureType: "road", elementType: "geometry.fill", stylers: [{ color: "#ffffff" }] },
  { featureType: "road", elementType: "geometry.stroke", stylers: [{ color: "#e2e5ea" }] },
  { featureType: "road.highway", elementType: "geometry.fill", stylers: [{ color: "#ffffff" }] },
  { featureType: "road.highway", elementType: "geometry.stroke", stylers: [{ color: "#d1d5db" }] },
  { featureType: "road.local", elementType: "labels", stylers: [{ visibility: "off" }] },
  { featureType: "poi", stylers: [{ visibility: "off" }] },
  { featureType: "transit", stylers: [{ visibility: "off" }] },
  { featureType: "administrative.land_parcel", stylers: [{ visibility: "off" }] },
  { featureType: "administrative.locality", elementType: "labels", stylers: [{ visibility: "on" }] },
  { featureType: "administrative.neighborhood", elementType: "labels", stylers: [{ visibility: "on" }] },
];

export const MUTED_DARK_MAP_STYLES: google.maps.MapTypeStyle[] = [
  { elementType: "geometry", stylers: [{ color: "#1a1d21" }] },
  { elementType: "labels.text.fill", stylers: [{ color: "#9ca3af" }] },
  { elementType: "labels.text.stroke", stylers: [{ color: "#1a1d21" }, { weight: 3 }] },
  { featureType: "water", elementType: "geometry", stylers: [{ color: "#131820" }] },
  { featureType: "road", elementType: "geometry.fill", stylers: [{ color: "#282c33" }] },
  { featureType: "road", elementType: "geometry.stroke", stylers: [{ color: "#1f2328" }] },
  { featureType: "road.highway", elementType: "geometry.fill", stylers: [{ color: "#323741" }] },
  { featureType: "road.local", elementType: "labels", stylers: [{ visibility: "off" }] },
  { featureType: "poi", stylers: [{ visibility: "off" }] },
  { featureType: "transit", stylers: [{ visibility: "off" }] },
  { featureType: "administrative.land_parcel", stylers: [{ visibility: "off" }] },
  { featureType: "administrative.locality", elementType: "labels", stylers: [{ visibility: "on" }] },
  { featureType: "administrative.neighborhood", elementType: "labels", stylers: [{ visibility: "on" }] },
];

export interface SmartBusMapProps {
  buses: BusTelemetry[];
  selectedBusId?: string | null;
  onSelectBus?: (bus: BusTelemetry) => void;
  focusBus?: BusTelemetry | null;
  showPolyline?: boolean;
  center?: LatLng;
  zoom?: number;
  recenterNonce?: number;
  interactive?: boolean;
  compactMarkers?: boolean;
  forceEmeraldFocusMarker?: boolean;
  showMissingKeyBanner?: boolean;
  mapInstanceId?: string;
  maxMarkers?: number;
  showTraffic?: boolean;
  showControls?: boolean;
  onRecenter?: () => void;
  signalLost?: boolean;
  signalLostAgeLabel?: string;
  activeJourney?: JourneyOption | null;
  mapPickMode?: boolean;
  onPickMapLocation?: (coord: LatLng) => void;
}

const GOOGLE_MAP_ID =
  process.env.NEXT_PUBLIC_GOOGLE_MAPS_MAP_ID?.trim() || "DEMO_MAP_ID";

function haversineMeters(a: LatLng, b: LatLng): number {
  const r = 6_371_000;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const x =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((a.lat * Math.PI) / 180) *
      Math.cos((b.lat * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return 2 * r * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function getRouteBadgeLabel(bus: BusTelemetry): string {
  const clean = (
    bus.routeNumber ||
    bus.vehiclePlate ||
    bus.routeName ||
    bus.id ||
    "BUS"
  ).trim();
  return clean.length > 10 ? clean.slice(0, 10) : clean;
}

function createPinDomElements(
  routeLabel: string,
  bearing: number,
  selected: boolean,
  hasSelection: boolean,
  compact: boolean
): { root: HTMLDivElement; arrow: HTMLSpanElement } {
  const root = document.createElement("div");
  root.setAttribute(
    "aria-label",
    selected ? `Selected Bus ${routeLabel}` : `Bus ${routeLabel}`
  );
  root.style.display = "inline-flex";
  root.style.alignItems = "center";
  root.style.justifyContent = "center";
  root.style.gap = "4px";
  root.style.borderRadius = "999px";
  root.style.backgroundColor = BRAND_COLOR;
  root.style.color = "#FFFFFF";
  root.style.fontFamily = "var(--font-inter), Inter, sans-serif";
  root.style.fontWeight = "700";
  root.style.lineHeight = "1";
  root.style.whiteSpace = "nowrap";
  root.style.cursor = "pointer";
  root.style.userSelect = "none";
  root.style.transition = "transform 160ms ease, opacity 160ms ease";

  if (selected) {
    root.style.height = "32px";
    root.style.padding = "0 12px";
    root.style.fontSize = "13px";
    root.style.border = "2.5px solid #111827";
    root.style.boxShadow = "0 4px 12px rgba(17, 24, 39, 0.34)";
    root.style.opacity = "1";
    root.style.transform = "translateY(50%) scale(1.06)";
  } else {
    root.style.height = compact ? "22px" : "26px";
    root.style.padding = compact ? "0 7px" : "0 9px";
    root.style.fontSize = compact ? "11px" : "12px";
    root.style.border = "1.5px solid #FFFFFF";
    root.style.boxShadow = "0 2px 6px rgba(17, 24, 39, 0.24)";
    root.style.opacity = hasSelection ? "0.7" : "0.7";
    root.style.transform = "translateY(50%)";
  }

  const labelSpan = document.createElement("span");
  labelSpan.textContent = routeLabel;
  labelSpan.style.fontVariantNumeric = "tabular-nums";

  const arrow = document.createElement("span");
  arrow.style.display = "inline-flex";
  arrow.style.alignItems = "center";
  arrow.style.justifyContent = "center";
  arrow.style.transform = `rotate(${Math.round(bearing)}deg)`;
  arrow.style.transition = "transform 280ms linear";
  arrow.style.willChange = "transform";

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", selected ? "11" : "9");
  svg.setAttribute("height", selected ? "11" : "9");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("fill", "none");

  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M6 1L10.5 10.5L6 8.3L1.5 10.5L6 1Z");
  path.setAttribute("fill", "#FFFFFF");
  svg.appendChild(path);
  arrow.appendChild(svg);

  root.appendChild(labelSpan);
  root.appendChild(arrow);

  return { root, arrow };
}

/**
 * Renders the active bus route polyline (4px, TGSRTC brand colour).
 */
const RoutePolyline = memo(function RoutePolyline({
  path,
  color = BRAND_COLOR,
}: {
  path: LatLng[];
  color?: string;
}) {
  const map = useMap();
  const mapsLibrary = useMapsLibrary("maps");
  const lineRef = useRef<google.maps.Polyline | null>(null);

  useEffect(() => {
    if (!map || !mapsLibrary) return;

    if (!lineRef.current) {
      lineRef.current = new mapsLibrary.Polyline({
        strokeColor: color,
        strokeOpacity: 0.96,
        strokeWeight: 4,
        geodesic: true,
        zIndex: 10,
      });
    } else {
      lineRef.current.setOptions({ strokeColor: color });
    }

    if (path.length >= 2) {
      lineRef.current.setPath(path);
      lineRef.current.setMap(map);
    } else {
      lineRef.current.setMap(null);
    }
  }, [map, mapsLibrary, path, color]);

  useEffect(() => {
    return () => {
      lineRef.current?.setMap(null);
      lineRef.current = null;
    };
  }, []);

  return null;
});

/** Syncs imperative camera only when recenterNonce increments (never snapping during manual pan/zoom) */
const MapCameraController = memo(function MapCameraController({
  center,
  zoom,
  recenterNonce,
}: {
  center: LatLng;
  zoom: number;
  recenterNonce: number;
}) {
  const map = useMap();
  const centerRef = useRef(center);
  const zoomRef = useRef(zoom);
  const lastNonceRef = useRef(0);

  centerRef.current = center;
  zoomRef.current = zoom;

  useEffect(() => {
    if (!map || recenterNonce === 0 || recenterNonce === lastNonceRef.current) {
      return;
    }
    const target = centerRef.current;
    if (!target || !Number.isFinite(target.lat) || !Number.isFinite(target.lng)) {
      return;
    }
    lastNonceRef.current = recenterNonce;
    map.panTo(target);
    if (Number.isFinite(zoomRef.current)) {
      map.setZoom(zoomRef.current);
    }
  }, [map, recenterNonce]);

  return null;
});

/** Small white 40px round map buttons: Layers, My Location, and Zoom (+/-) */
const MapUtilityButtons = memo(function MapUtilityButtons({
  onRecenter,
  mapTypeId,
  onToggleMapType,
}: {
  onRecenter?: () => void;
  mapTypeId: "roadmap" | "hybrid";
  onToggleMapType: () => void;
}) {
  const map = useMap();

  const handleMyLocation = () => {
    if (onRecenter) {
      onRecenter();
      return;
    }
    if (!map) return;
    if (typeof navigator !== "undefined" && "geolocation" in navigator) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          map.panTo({ lat: pos.coords.latitude, lng: pos.coords.longitude });
          map.setZoom(13.4);
        },
        () => {
          map.panTo(HYDERABAD_CENTER);
          map.setZoom(12.2);
        },
        { timeout: 3000 }
      );
    } else {
      map.panTo(HYDERABAD_CENTER);
      map.setZoom(12.2);
    }
  };

  const handleZoom = (delta: number) => {
    if (!map) return;
    const curr = map.getZoom() ?? 12.2;
    map.setZoom(Math.max(10, Math.min(18, curr + delta)));
  };

  const btnClass =
    "pointer-events-auto flex h-10 w-10 items-center justify-center rounded-full border border-[#E2E5EA] bg-white text-[#111827] shadow-float transition-colors hover:bg-[#F5F6F8] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#C62828]";

  return (
    <div className="pointer-events-none absolute bottom-4 right-4 z-20 flex flex-col gap-2">
      <button
        type="button"
        onClick={onToggleMapType}
        aria-label="Toggle map layers"
        aria-pressed={mapTypeId === "hybrid"}
        title={mapTypeId === "hybrid" ? "Switch to Street Map" : "Switch to Satellite View"}
        className={`${btnClass} ${
          mapTypeId === "hybrid" ? "ring-2 ring-[#C62828] text-[#C62828]" : ""
        }`}
      >
        <Layers className="h-[18px] w-[18px]" strokeWidth={1.85} />
      </button>

      <button
        type="button"
        onClick={handleMyLocation}
        aria-label="Center on my location"
        title="My location"
        className={btnClass}
      >
        <LocateFixed className="h-[18px] w-[18px]" strokeWidth={1.85} />
      </button>

      <div className="pointer-events-auto flex flex-col gap-1.5">
        <button
          type="button"
          onClick={() => handleZoom(1)}
          aria-label="Zoom in"
          title="Zoom in"
          className={btnClass}
        >
          <Plus className="h-[18px] w-[18px]" strokeWidth={2} />
        </button>
        <button
          type="button"
          onClick={() => handleZoom(-1)}
          aria-label="Zoom out"
          title="Zoom out"
          className={btnClass}
        >
          <Minus className="h-[18px] w-[18px]" strokeWidth={2} />
        </button>
      </div>
    </div>
  );
});

/**
 * Renders:
 * - Selected bus route polyline (4px, brand colour) + stop dots + one-time fitBounds on selection
 * - Unselected buses via Google MarkerClusterer (solid brand circle count) + smooth 20fps updates
 * - Selected bus pin directly on map (larger pill + dark outline, heading arrow inside pill)
 */
const JOURNEY_LEG_COLORS = ["#C62828", "#1D4ED8", "#0F766E"];

/** Draws multi-leg Journey Planner routes in distinct colors + highlights transfer stops */
const JourneyLegsOverlay = memo(function JourneyLegsOverlay({
  journey,
}: {
  journey: JourneyOption | null | undefined;
}) {
  const map = useMap();
  const lastFittedIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!map || !journey) {
      lastFittedIdRef.current = null;
      return;
    }
    if (lastFittedIdRef.current === journey.id) return;
    const pts: LatLng[] = [];
    for (const leg of journey.legs) {
      for (const pt of leg.path) pts.push(pt);
    }
    if (pts.length < 2) return;
    lastFittedIdRef.current = journey.id;
    const bounds = new google.maps.LatLngBounds();
    for (const pt of pts) bounds.extend(pt);
    map.fitBounds(bounds, { top: 88, right: 56, bottom: 160, left: 56 });
  }, [map, journey]);

  if (!journey) return null;

  return (
    <>
      {journey.legs.map((leg, idx) => {
        const legColor = JOURNEY_LEG_COLORS[idx % JOURNEY_LEG_COLORS.length];
        const isLastLeg = idx === journey.legs.length - 1;
        return (
          <React.Fragment key={`${journey.id}-overlay-leg-${leg.legIndex}`}>
            <RoutePolyline path={leg.path} color={legColor} />
            <AdvancedMarker
              position={{ lat: leg.boardLat, lng: leg.boardLng }}
              anchorPoint={AdvancedMarkerAnchorPoint.CENTER}
              title={`Board: ${leg.boardStopName}`}
              zIndex={26}
            >
              <div
                style={{ borderColor: legColor }}
                className="h-3.5 w-3.5 rounded-full border-[3px] bg-white shadow-card"
              />
            </AdvancedMarker>
            {!isLastLeg ? (
              <AdvancedMarker
                position={{ lat: leg.alightLat, lng: leg.alightLng }}
                anchorPoint={AdvancedMarkerAnchorPoint.CENTER}
                title={`Transfer at ${leg.alightStopName}`}
                zIndex={28}
              >
                <div className="flex h-4 w-4 items-center justify-center rounded-full border-[3px] border-[#111827] bg-white shadow-float">
                  <span className="h-1.5 w-1.5 rounded-full bg-[#C62828]" />
                </div>
              </AdvancedMarker>
            ) : (
              <AdvancedMarker
                position={{ lat: leg.alightLat, lng: leg.alightLng }}
                anchorPoint={AdvancedMarkerAnchorPoint.CENTER}
                title={`Destination: ${leg.alightStopName}`}
                zIndex={26}
              >
                <div
                  style={{ borderColor: legColor }}
                  className="h-3.5 w-3.5 rounded-full border-[3px] bg-white shadow-card"
                />
              </AdvancedMarker>
            )}
          </React.Fragment>
        );
      })}
    </>
  );
});

const SynchronizedBusAndRouteLayer = memo(function SynchronizedBusAndRouteLayer({
  buses,
  selectedBusId,
  focusBus,
  showPolyline,
  forceEmeraldFocusMarker,
  compactMarkers,
  signalLost = false,
  signalLostAgeLabel,
  onSelectBus,
}: {
  buses: BusTelemetry[];
  selectedBusId: string | null;
  focusBus: BusTelemetry | null;
  showPolyline: boolean;
  forceEmeraldFocusMarker: boolean;
  compactMarkers: boolean;
  signalLost?: boolean;
  signalLostAgeLabel?: string;
  onSelectBus?: (bus: BusTelemetry) => void;
}) {
  const map = useMap();
  const markerLib = useMapsLibrary("marker");
  const smoothPositions = useSmoothBusPositions(buses);

  const onSelectBusRef = useRef(onSelectBus);
  onSelectBusRef.current = onSelectBus;

  const [roadPath, setRoadPath] = useState<LatLng[]>(() => {
    if (!showPolyline || !focusBus) return [];
    return getCachedRoadRouteSync(focusBus.id) ?? focusBus.routePath;
  });

  const lastRoutedRef = useRef<{
    busId: string;
    origin: LatLng;
    nextStop: string;
  } | null>(null);
  const lastFittedBusIdRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  // Fetch road-snapped polyline only on selected bus change or >200m displacement
  useEffect(() => {
    if (!showPolyline || !focusBus) {
      abortRef.current?.abort();
      lastRoutedRef.current = null;
      lastFittedBusIdRef.current = null;
      setRoadPath([]);
      return;
    }

    const prev = lastRoutedRef.current;
    const sameBus = prev?.busId === focusBus.id;
    const sameStop = prev?.nextStop === focusBus.nextStop;
    const movedMeters = prev
      ? haversineMeters(prev.origin, { lat: focusBus.lat, lng: focusBus.lng })
      : Infinity;

    if (
      sameBus &&
      sameStop &&
      movedMeters <= 200 &&
      getCachedRoadRouteSync(focusBus.id)
    ) {
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const immediate = getCachedRoadRouteSync(focusBus.id);
    if (!sameBus) {
      setRoadPath(immediate ?? focusBus.routePath);
    }

    const reqOrigin = { lat: focusBus.lat, lng: focusBus.lng };
    const reqBusId = focusBus.id;
    const reqNextStop = focusBus.nextStop;

    void getRoadSnappedRoute(focusBus, controller.signal).then((path) => {
      if (!controller.signal.aborted && path.length >= 2) {
        if (getCachedRoadRouteSync(reqBusId)) {
          lastRoutedRef.current = {
            busId: reqBusId,
            origin: reqOrigin,
            nextStop: reqNextStop,
          };
        }
        setRoadPath(path);
      }
    });
  }, [showPolyline, focusBus]);

  // Fit map bounds ONCE whenever a new bus is selected and route geometry is available
  useEffect(() => {
    if (!map || !showPolyline || !focusBus) return;
    if (lastFittedBusIdRef.current === focusBus.id) return;

    const pointsToFit: LatLng[] = [];
    if (Number.isFinite(focusBus.lat) && Number.isFinite(focusBus.lng)) {
      pointsToFit.push({ lat: focusBus.lat, lng: focusBus.lng });
    }
    for (const pt of roadPath) {
      if (Number.isFinite(pt.lat) && Number.isFinite(pt.lng)) {
        pointsToFit.push(pt);
      }
    }
    for (const st of focusBus.stops) {
      if (Number.isFinite(st.lat) && Number.isFinite(st.lng)) {
        pointsToFit.push({ lat: st.lat, lng: st.lng });
      }
    }

    if (pointsToFit.length < 2) return;
    lastFittedBusIdRef.current = focusBus.id;

    const bounds = new google.maps.LatLngBounds();
    for (const pt of pointsToFit) {
      bounds.extend(pt);
    }
    map.fitBounds(bounds, { top: 88, right: 56, bottom: 180, left: 56 });
  }, [map, showPolyline, focusBus, roadPath]);

  const syncedFocus = useMemo(() => {
    if (!showPolyline || !focusBus || roadPath.length < 2) {
      return null;
    }
    const smooth = smoothPositions.get(focusBus.id);
    const destStop =
      focusBus.stops.length > 0
        ? focusBus.stops[focusBus.stops.length - 1]
        : null;
    const arrivedByDist =
      destStop !== null &&
      haversineMeters({ lat: focusBus.lat, lng: focusBus.lng }, destStop) <= 40 &&
      focusBus.speedKmh <= 5;
    if (
      focusBus.motionState === "arrived" ||
      smooth?.motionState === "arrived" ||
      arrivedByDist
    ) {
      const lockedPoint: LatLng = destStop
        ? { lat: destStop.lat, lng: destStop.lng }
        : roadPath[roadPath.length - 1];
      return {
        snappedPoint: lockedPoint,
        remainingPath: [lockedPoint],
        bearing: focusBus.bearing,
      };
    }
    const rawPos: LatLng = {
      lat: smooth?.lat ?? focusBus.lat,
      lng: smooth?.lng ?? focusBus.lng,
    };
    const rawBearing = smooth?.bearing ?? focusBus.bearing;
    return snapPointToRoadPath(rawPos, roadPath, rawBearing, 250);
  }, [showPolyline, focusBus, roadPath, smoothPositions]);

  // Separate active selected bus from clustered unselected buses
  const effectiveSelectedId =
    selectedBusId ?? (forceEmeraldFocusMarker && focusBus ? focusBus.id : null);

  const unselectedBuses = useMemo(
    () => buses.filter((b) => b.id !== effectiveSelectedId),
    [buses, effectiveSelectedId]
  );

  const selectedBusObj = useMemo(() => {
    if (!effectiveSelectedId) return null;
    return (
      buses.find((b) => b.id === effectiveSelectedId) ??
      (focusBus && focusBus.id === effectiveSelectedId ? focusBus : null)
    );
  }, [buses, effectiveSelectedId, focusBus]);

  // Imperative MarkerClusterer + AdvancedMarkerElement management for unselected buses
  const clustererRef = useRef<MarkerClusterer | null>(null);
  const markerMapRef = useRef<
    Map<
      string,
      {
        marker: google.maps.marker.AdvancedMarkerElement;
        arrow: HTMLSpanElement;
        root: HTMLDivElement;
        bus: BusTelemetry;
      }
    >
  >(new Map());

  useEffect(() => {
    if (!map || !markerLib) return;

    const clusterer = new MarkerClusterer({
      map,
      algorithm: new SuperClusterAlgorithm({ radius: 55, maxZoom: 15 }),
      renderer: {
        render: ({ count, position }) => {
          const el = document.createElement("div");
          el.textContent = String(count);
          el.title = `${count} buses nearby — click to zoom`;
          el.style.display = "flex";
          el.style.alignItems = "center";
          el.style.justifyContent = "center";
          el.style.width = "36px";
          el.style.height = "36px";
          el.style.borderRadius = "9999px";
          el.style.backgroundColor = BRAND_COLOR;
          el.style.border = "2px solid #FFFFFF";
          el.style.color = "#FFFFFF";
          el.style.fontFamily = "var(--font-inter), Inter, sans-serif";
          el.style.fontSize = "13px";
          el.style.fontWeight = "700";
          el.style.fontVariantNumeric = "tabular-nums";
          el.style.boxShadow = "0 2px 8px rgba(17, 24, 39, 0.28)";
          el.style.cursor = "pointer";
          el.style.transform = "translateY(50%)";

          return new markerLib.AdvancedMarkerElement({
            position,
            content: el,
            zIndex: 18,
          });
        },
      },
    });

    clustererRef.current = clusterer;
    const markersMap = markerMapRef.current;

    return () => {
      clusterer.clearMarkers();
      clusterer.setMap(null);
      clustererRef.current = null;
      for (const entry of markersMap.values()) {
        entry.marker.map = null;
      }
      markersMap.clear();
    };
  }, [map, markerLib]);

  // Reconcile clusterer markers only when the unselected bus fleet changes (not on 50ms animation ticks)
  const fleetMembershipKey = useMemo(
    () =>
      unselectedBuses
        .map((b) => `${b.id}:${getRouteBadgeLabel(b)}`)
        .join("|") + `::comp=${compactMarkers ? 1 : 0}`,
    [unselectedBuses, compactMarkers]
  );

  const unselectedBusesRef = useRef(unselectedBuses);
  unselectedBusesRef.current = unselectedBuses;

  useEffect(() => {
    const clusterer = clustererRef.current;
    if (!map || !markerLib || !clusterer) return;

    const currentBuses = unselectedBusesRef.current;
    const nextIds = new Set(currentBuses.map((b) => b.id));
    const store = markerMapRef.current;

    let changed = false;

    for (const [id, entry] of store.entries()) {
      if (!nextIds.has(id)) {
        entry.marker.map = null;
        store.delete(id);
        changed = true;
      }
    }

    for (const bus of currentBuses) {
      const existing = store.get(bus.id);
      if (existing) {
        existing.bus = bus;
        continue;
      }
      const routeLabel = getRouteBadgeLabel(bus);
      const { root, arrow } = createPinDomElements(
        routeLabel,
        bus.bearing,
        false,
        true,
        compactMarkers
      );
      const marker = new markerLib.AdvancedMarkerElement({
        position: { lat: bus.lat, lng: bus.lng },
        content: root,
        zIndex: 10,
      });
      marker.addEventListener("gmp-click", () => {
        const latest = store.get(bus.id)?.bus ?? bus;
        onSelectBusRef.current?.(latest);
      });
      store.set(bus.id, { marker, arrow, root, bus });
      changed = true;
    }

    if (changed) {
      clusterer.clearMarkers();
      clusterer.addMarkers(Array.from(store.values()).map((e) => e.marker));
    }
  }, [map, markerLib, fleetMembershipKey, compactMarkers]);

  // Update positions & headings smoothly at 20fps in place without recreating clusterer
  useEffect(() => {
    const store = markerMapRef.current;
    for (const bus of unselectedBuses) {
      const entry = store.get(bus.id);
      if (!entry) continue;
      entry.bus = bus;
      const smooth = smoothPositions.get(bus.id);
      const lat = smooth?.lat ?? bus.lat;
      const lng = smooth?.lng ?? bus.lng;
      const bearing = smooth?.bearing ?? bus.bearing;
      entry.marker.position = { lat, lng };
      entry.arrow.style.transform = `rotate(${Math.round(bearing)}deg)`;
      entry.root.style.opacity = "0.7";
    }
  }, [unselectedBuses, smoothPositions]);

  // Selected bus position & bearing
  const selectedRender = useMemo(() => {
    if (!selectedBusObj) return null;
    const isFocus = focusBus?.id === selectedBusObj.id;
    const smooth = smoothPositions.get(selectedBusObj.id);
    let lat = smooth?.lat ?? selectedBusObj.lat;
    let lng = smooth?.lng ?? selectedBusObj.lng;
    let bearing = smooth?.bearing ?? selectedBusObj.bearing;

    if (isFocus && syncedFocus) {
      lat = syncedFocus.snappedPoint.lat;
      lng = syncedFocus.snappedPoint.lng;
      bearing = syncedFocus.bearing;
    }

    return { bus: selectedBusObj, lat, lng, bearing };
  }, [selectedBusObj, focusBus?.id, smoothPositions, syncedFocus]);

  return (
    <>
      {showPolyline && focusBus && syncedFocus && (
        <>
          <RoutePolyline path={syncedFocus.remainingPath} />
          {focusBus.stops.map((stop) => (
            <AdvancedMarker
              key={stop.id}
              position={{ lat: stop.lat, lng: stop.lng }}
              anchorPoint={AdvancedMarkerAnchorPoint.CENTER}
              title={stop.name}
            >
              <div className="h-2.5 w-2.5 rounded-full border-2 border-white bg-[#C62828] shadow-card" />
            </AdvancedMarker>
          ))}
        </>
      )}

      {selectedRender && (
        <AdvancedMarker
          key={`sel-${selectedRender.bus.id}`}
          position={{ lat: selectedRender.lat, lng: selectedRender.lng }}
          anchorPoint={AdvancedMarkerAnchorPoint.CENTER}
          onClick={
            onSelectBus ? () => onSelectBus(selectedRender.bus) : undefined
          }
          zIndex={30}
        >
          <div className="relative flex flex-col items-center">
            {signalLost ? (
              <div
                aria-label={`Signal lost ${getRouteBadgeLabel(selectedRender.bus)}`}
                className="inline-flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border-2 border-dashed border-[#D97706] bg-white/95 px-3 text-[12px] font-bold leading-none text-[#111827] opacity-85 shadow-float tabular-nums"
              >
                <span>{getRouteBadgeLabel(selectedRender.bus)}</span>
                <span className="text-[11px] font-semibold text-[#B45309]">
                  Last seen {signalLostAgeLabel ?? ""}
                </span>
              </div>
            ) : (
              <div
                aria-label={`Selected Bus ${getRouteBadgeLabel(selectedRender.bus)}`}
                style={{ backgroundColor: BRAND_COLOR }}
                className="inline-flex h-8 scale-[1.06] items-center justify-center gap-1.5 whitespace-nowrap rounded-full border-[2.5px] border-[#111827] px-3 text-[13px] font-bold leading-none text-white shadow-float tabular-nums"
              >
                <span>{getRouteBadgeLabel(selectedRender.bus)}</span>
                <span
                  style={{
                    transform: `rotate(${Math.round(selectedRender.bearing)}deg)`,
                    transition: "transform 280ms linear",
                    willChange: "transform",
                  }}
                  className="inline-flex items-center justify-center"
                >
                  <svg width="11" height="11" viewBox="0 0 12 12" fill="none">
                    <path d="M6 1L10.5 10.5L6 8.3L1.5 10.5L6 1Z" fill="#FFFFFF" />
                  </svg>
                </span>
              </div>
            )}
          </div>
        </AdvancedMarker>
      )}
    </>
  );
});

/**
 * Fallback Grid Preview when no Google Maps key is set (matching muted light / #1a1d21 dark palette).
 */
function FallbackHyderabadMap({
  buses,
  selectedBusId,
  onSelectBus,
  focusBus,
  showPolyline,
  center,
  zoom,
  compactMarkers,
  forceEmeraldFocusMarker,
  showMissingKeyBanner,
  interactive = true,
  showControls = true,
  onRecenter,
}: SmartBusMapProps) {
  const { theme } = useTransit();
  const { keyRejected } = useMapsConfig();
  const isDark = theme === "dark";
  const [bannerDismissed, setBannerDismissed] = useState(false);

  const bounds = useMemo(() => {
    const c = center ?? HYDERABAD_CENTER;
    const z = zoom ?? 12.2;
    const spanLat = 0.16 / Math.pow(2, z - 12);
    const spanLng = 0.19 / Math.pow(2, z - 12);
    return {
      minLat: c.lat - spanLat / 2,
      maxLat: c.lat + spanLat / 2,
      minLng: c.lng - spanLng / 2,
      maxLng: c.lng + spanLng / 2,
    };
  }, [center, zoom]);

  const polylinePoints = useMemo(() => {
    if (!showPolyline || !focusBus) return "";
    return focusBus.routePath
      .map((pt) => {
        const xPct =
          ((pt.lng - bounds.minLng) / (bounds.maxLng - bounds.minLng)) * 100;
        const yPct =
          (1 - (pt.lat - bounds.minLat) / (bounds.maxLat - bounds.minLat)) *
          100;
        return `${xPct.toFixed(2)},${yPct.toFixed(2)}`;
      })
      .join(" ");
  }, [showPolyline, focusBus, bounds]);

  return (
    <div
      style={{ backgroundColor: isDark ? "#1a1d21" : "#eef0f3" }}
      className="relative z-0 isolate h-full w-full overflow-hidden select-none"
    >
      <svg
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        className="absolute inset-0 h-full w-full"
      >
        <path
          d="M0,78 Q35,72 62,80 T100,74 L100,84 L0,86 Z"
          fill={isDark ? "#131820" : "#cfe2f3"}
        />
        {[15, 32, 50, 68, 85].map((v) => (
          <g key={v}>
            <line
              x1={v}
              y1={0}
              x2={v}
              y2={100}
              stroke={isDark ? "#282c33" : "#ffffff"}
              strokeWidth="0.7"
            />
            <line
              x1={0}
              y1={v}
              x2={100}
              y2={v}
              stroke={isDark ? "#282c33" : "#ffffff"}
              strokeWidth="0.7"
            />
          </g>
        ))}
        {polylinePoints && (
          <polyline
            points={polylinePoints}
            fill="none"
            stroke={BRAND_COLOR}
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
      </svg>

      {buses.slice(0, 24).map((bus) => {
        const xPct =
          ((bus.lng - bounds.minLng) / (bounds.maxLng - bounds.minLng)) * 100;
        const yPct =
          (1 - (bus.lat - bounds.minLat) / (bounds.maxLat - bounds.minLat)) * 100;
        const clampedX = Math.max(8, Math.min(92, xPct));
        const clampedY = Math.max(10, Math.min(88, yPct));
        const isSelected =
          selectedBusId === bus.id ||
          (forceEmeraldFocusMarker && focusBus?.id === bus.id);

        return (
          <motion.button
            key={bus.id}
            type="button"
            initial={false}
            animate={{ left: `${clampedX}%`, top: `${clampedY}%` }}
            transition={{ duration: 1.2, ease: "easeInOut" }}
            onClick={onSelectBus ? () => onSelectBus(bus) : undefined}
            style={{
              backgroundColor: BRAND_COLOR,
              opacity: isSelected ? 1 : 0.7,
            }}
            className={`absolute -translate-x-1/2 -translate-y-1/2 inline-flex items-center gap-1 whitespace-nowrap rounded-full font-bold text-white shadow-float tabular-nums ${
              isSelected
                ? "z-20 h-8 border-[2.5px] border-[#111827] px-3 text-[13px]"
                : compactMarkers
                  ? "z-10 h-6 border border-white px-2 text-[11px]"
                  : "z-10 h-[26px] border border-white px-2.5 text-[12px]"
            }`}
          >
            <span>{getRouteBadgeLabel(bus)}</span>
            <span
              style={{ transform: `rotate(${Math.round(bus.bearing)}deg)` }}
              className="inline-flex"
            >
              <svg width="9" height="9" viewBox="0 0 12 12" fill="none">
                <path d="M6 1L10.5 10.5L6 8.3L1.5 10.5L6 1Z" fill="#FFFFFF" />
              </svg>
            </span>
          </motion.button>
        );
      })}

      {interactive && showControls && (
        <div className="pointer-events-none absolute bottom-4 right-4 z-20 flex flex-col gap-2">
          <button
            type="button"
            onClick={onRecenter}
            aria-label="Center on my location"
            className="pointer-events-auto flex h-10 w-10 items-center justify-center rounded-full border border-[#E2E5EA] bg-white text-[#111827] shadow-float hover:bg-[#F5F6F8]"
          >
            <LocateFixed className="h-[18px] w-[18px]" strokeWidth={1.85} />
          </button>
        </div>
      )}

      {showMissingKeyBanner && !bannerDismissed && (
        <div className="absolute bottom-3 left-3 right-16 z-20 flex items-center justify-between gap-2 rounded-card border border-line bg-surface px-3 py-2 text-[11px] text-muted shadow-float">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-delay" />
            <span>
              {keyRejected ? (
                "Google Maps rejected the configured API key. Showing fallback corridor grid."
              ) : (
                <>
                  Set <code className="text-ink">VITE_GOOGLE_MAPS_API_KEY</code>{" "}
                  or{" "}
                  <code className="text-ink">NEXT_PUBLIC_GOOGLE_MAPS_API_KEY</code>{" "}
                  for live Google Maps tiles.
                </>
              )}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setBannerDismissed(true)}
            className="rounded p-0.5 text-muted hover:text-ink"
            aria-label="Dismiss map notice"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}

export const SmartBusMap = memo(function SmartBusMap(props: SmartBusMapProps) {
  const {
    buses,
    selectedBusId = null,
    onSelectBus,
    focusBus = null,
    showPolyline = false,
    center = HYDERABAD_CENTER,
    zoom = 12.2,
    recenterNonce = 0,
    interactive = true,
    compactMarkers = false,
    forceEmeraldFocusMarker = false,
    showMissingKeyBanner = true,
    mapInstanceId = "smartbus-main-map",
    maxMarkers = 45,
    showControls = true,
    onRecenter,
    signalLost = false,
    signalLostAgeLabel,
    activeJourney = null,
    mapPickMode = false,
    onPickMapLocation,
  } = props;

  const { theme } = useTransit();
  const { hasUsableKey, configLoaded, mapId: contextMapId } = useMapsConfig();
  const resolvedMapId = contextMapId || GOOGLE_MAP_ID;
  const safeCenter: LatLng =
    center && Number.isFinite(center.lat) && Number.isFinite(center.lng)
      ? center
      : HYDERABAD_CENTER;
  const safeZoom = Number.isFinite(zoom) ? zoom : 12.2;
  const isDark = theme === "dark";
  const [mapTypeId, setMapTypeId] = useState<"roadmap" | "hybrid">("roadmap");

  const visibleBuses = useMemo(() => {
    const valid = buses.filter(
      (b) => Number.isFinite(b.lat) && Number.isFinite(b.lng)
    );
    const sliced = valid.slice(0, maxMarkers);
    if (selectedBusId && !sliced.some((b) => b.id === selectedBusId)) {
      const selected = valid.find((b) => b.id === selectedBusId);
      if (selected) return [...sliced.slice(0, maxMarkers - 1), selected];
    }
    return sliced;
  }, [buses, maxMarkers, selectedBusId]);

  if (!hasUsableKey) {
    return (
      <FallbackHyderabadMap
        {...props}
        buses={visibleBuses}
        center={safeCenter}
        zoom={safeZoom}
        showMissingKeyBanner={showMissingKeyBanner && configLoaded}
      />
    );
  }

  return (
    <div className="relative z-0 isolate h-full w-full overflow-hidden bg-subtle">
      <GoogleMap
        id={mapInstanceId}
        mapId={resolvedMapId}
        mapTypeId={mapTypeId}
        colorScheme={isDark ? ColorScheme.DARK : ColorScheme.LIGHT}
        defaultCenter={safeCenter}
        defaultZoom={safeZoom}
        internalUsageAttributionIds={["gmp_mcp_codeassist_v1_aistudio"]}
        disableDefaultUI={true}
        gestureHandling={interactive ? "greedy" : "none"}
        scrollwheel={interactive}
        draggable={interactive}
        disableDoubleClickZoom={!interactive}
        clickableIcons={false}
        backgroundColor={isDark ? "#1a1d21" : "#eef0f3"}
        className="h-full w-full"
        onClick={(e) => {
          if (mapPickMode && onPickMapLocation && e.detail.latLng) {
            onPickMapLocation(e.detail.latLng);
          }
        }}
      >
        <MapCameraController
          center={safeCenter}
          zoom={safeZoom}
          recenterNonce={recenterNonce}
        />

        <JourneyLegsOverlay journey={activeJourney} />

        <SynchronizedBusAndRouteLayer
          buses={visibleBuses}
          selectedBusId={selectedBusId}
          focusBus={focusBus}
          showPolyline={showPolyline}
          forceEmeraldFocusMarker={forceEmeraldFocusMarker}
          compactMarkers={compactMarkers}
          signalLost={signalLost}
          signalLostAgeLabel={signalLostAgeLabel}
          onSelectBus={onSelectBus}
        />

        {interactive && showControls && (
          <MapUtilityButtons
            onRecenter={onRecenter}
            mapTypeId={mapTypeId}
            onToggleMapType={() =>
              setMapTypeId((prev) => (prev === "roadmap" ? "hybrid" : "roadmap"))
            }
          />
        )}
      </GoogleMap>
    </div>
  );
});
