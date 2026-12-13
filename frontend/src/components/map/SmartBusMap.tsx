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
import {
  buildPolylineMetrics,
  extractRouteTrailSubpath,
  ingestBusTelemetry,
  snapPointToRoadPath,
  stepSmoothMotionEntry,
  type SmoothMotionEntry,
} from "@/lib/smoothMotionEngine";
import { formatStopName } from "@/lib/formatTransit";
import {
  computeBusLiveAgeSec,
  formatTickingAge,
  recordMapDrawnPing,
} from "@/lib/liveLatency";
import { useSharedNow1s } from "@/lib/liveClock";

export const BRAND_COLOR = "#C62828";
export const UNVERIFIED_MARKER_COLOR = "#64748B";

function isBusUnverifiedMarker(bus: BusTelemetry): boolean {
  const cat = bus.verificationCategory;
  if (
    cat === "moving_gps_only" ||
    cat === "unknown_identity" ||
    cat === "unverified" ||
    cat === "parked" ||
    cat === "out_of_service"
  ) {
    return true;
  }
  return Boolean(
    bus.isOutOfService ||
      bus.isParked ||
      bus.serviceStatus === "parked" ||
      bus.serviceStatus === "not_in_service"
  );
}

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
    bus.displayedName ||
    bus.routeNumber ||
    bus.vehiclePlate ||
    (bus.id ? `ID ${bus.id}` : "ID")
  ).trim();
  return clean.length > 12 ? clean.slice(0, 12) : clean;
}

interface PinDomRefs {
  wrapper: HTMLDivElement;
  root: HTMLDivElement;
  arrow: HTMLSpanElement;
  coastRing: HTMLDivElement;
  estimatedTag: HTMLSpanElement;
}

function createPinDomElements(
  routeLabel: string,
  bearing: number,
  selected: boolean,
  hasSelection: boolean,
  compact: boolean,
  isUnverified: boolean
): PinDomRefs {
  const markerBg = isUnverified ? UNVERIFIED_MARKER_COLOR : BRAND_COLOR;
  const wrapper = document.createElement("div");
  wrapper.className = "bus-marker-fade";
  wrapper.style.position = "relative";
  wrapper.style.display = "inline-flex";
  wrapper.style.flexDirection = "column";
  wrapper.style.alignItems = "center";
  wrapper.style.justifyContent = "center";
  wrapper.style.transform = "translateY(50%)";
  wrapper.style.opacity = "0";
  wrapper.style.pointerEvents = "auto";

  // Faint dashed coasting ring (shown ONLY while coasting between pings)
  const coastRing = document.createElement("div");
  coastRing.style.position = "absolute";
  coastRing.style.inset = "-5px";
  coastRing.style.borderRadius = "999px";
  coastRing.style.border = isUnverified
    ? "1.5px dashed rgba(100, 116, 139, 0.55)"
    : "1.5px dashed rgba(198, 40, 40, 0.55)";
  coastRing.style.backgroundColor = isUnverified
    ? "rgba(100, 116, 139, 0.06)"
    : "rgba(198, 40, 40, 0.06)";
  coastRing.style.pointerEvents = "none";
  coastRing.style.display = "none";
  wrapper.appendChild(coastRing);

  const root = document.createElement("div");
  root.setAttribute(
    "aria-label",
    selected
      ? `Selected ${isUnverified ? "Unverified vehicle" : "Bus"} ${routeLabel}`
      : `${isUnverified ? "Unverified vehicle" : "Bus"} ${routeLabel}`
  );
  root.setAttribute("data-unverified", isUnverified ? "true" : "false");
  root.style.position = "relative";
  root.style.display = "inline-flex";
  root.style.alignItems = "center";
  root.style.justifyContent = "center";
  root.style.gap = "4px";
  root.style.borderRadius = "999px";
  root.style.backgroundColor = markerBg;
  root.style.color = "#FFFFFF";
  root.style.fontFamily = "var(--font-inter), Inter, sans-serif";
  root.style.fontWeight = "700";
  root.style.lineHeight = "1";
  root.style.whiteSpace = "nowrap";
  root.style.cursor = "pointer";
  root.style.userSelect = "none";
  root.style.transition = "transform 200ms ease, opacity 200ms ease";

  if (selected) {
    root.style.height = "32px";
    root.style.padding = "0 12px";
    root.style.fontSize = "13px";
    root.style.border = "2.5px solid #111827";
    root.style.boxShadow = "0 4px 12px rgba(17, 24, 39, 0.34)";
    root.style.opacity = "1";
  } else {
    root.style.height = compact ? "22px" : "26px";
    root.style.padding = compact ? "0 7px" : "0 9px";
    root.style.fontSize = compact ? "11px" : "12px";
    root.style.border = "1.5px solid #FFFFFF";
    root.style.boxShadow = "0 2px 6px rgba(17, 24, 39, 0.24)";
    root.style.opacity = hasSelection ? "0.78" : "0.88";
  }

  const labelSpan = document.createElement("span");
  labelSpan.textContent = routeLabel;
  labelSpan.style.fontVariantNumeric = "tabular-nums";

  const arrow = document.createElement("span");
  arrow.style.display = "inline-flex";
  arrow.style.alignItems = "center";
  arrow.style.justifyContent = "center";
  arrow.style.transform = `rotate(${Math.round(bearing)}deg)`;
  arrow.style.transition = "transform 220ms linear";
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
  wrapper.appendChild(root);

  // Small "Estimated" tag visible ONLY while coasting
  const estimatedTag = document.createElement("span");
  estimatedTag.textContent = "Estimated";
  estimatedTag.style.marginTop = "2px";
  estimatedTag.style.padding = "1px 5px";
  estimatedTag.style.borderRadius = "999px";
  estimatedTag.style.backgroundColor = "rgba(17, 24, 39, 0.78)";
  estimatedTag.style.color = "#F9FAFB";
  estimatedTag.style.fontFamily = "var(--font-inter), Inter, sans-serif";
  estimatedTag.style.fontSize = "9px";
  estimatedTag.style.fontWeight = "600";
  estimatedTag.style.lineHeight = "1.2";
  estimatedTag.style.whiteSpace = "nowrap";
  estimatedTag.style.pointerEvents = "none";
  estimatedTag.style.display = "none";
  wrapper.appendChild(estimatedTag);

  return { wrapper, root, arrow, coastRing, estimatedTag };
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
    try {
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
    } catch {
      // Ignore transient Google Maps polyline errors
    }
  }, [map, mapsLibrary, path, color]);

  useEffect(() => {
    return () => {
      try {
        lineRef.current?.setMap(null);
      } catch {
        // Ignore cleanup errors
      }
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
  maxMarkers = 400,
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
  maxMarkers?: number;
  signalLost?: boolean;
  signalLostAgeLabel?: string;
  onSelectBus?: (bus: BusTelemetry) => void;
}) {
  const map = useMap();
  const markerLib = useMapsLibrary("marker");
  const mapsLib = useMapsLibrary("maps");
  const now1sMs = useSharedNow1s();

  const onSelectBusRef = useRef(onSelectBus);
  onSelectBusRef.current = onSelectBus;

  // Always use the bus's validated direction-aware GTFS shape (never connect stops with straight lines)
  const roadPath = useMemo<LatLng[]>(() => {
    if (!showPolyline || !focusBus) return [];
    if (focusBus.projectionSuppressed || focusBus.directionStatus === "suppressed") {
      return [];
    }
    return focusBus.routePath && focusBus.routePath.length >= 2
      ? focusBus.routePath
      : [];
  }, [showPolyline, focusBus]);

  const lastFittedBusIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!showPolyline || !focusBus) {
      lastFittedBusIdRef.current = null;
    }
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

  // Separate active selected bus from clustered unselected buses
  const effectiveSelectedId =
    selectedBusId ?? (forceEmeraldFocusMarker && focusBus ? focusBus.id : null);
  const effectiveSelectedIdRef = useRef<string | null>(effectiveSelectedId);
  effectiveSelectedIdRef.current = effectiveSelectedId;

  // Track viewport bounds so only in-view buses (up to maxMarkers) + selected bus are rendered, animated & trailed
  const viewportBoundsRef = useRef<{
    south: number;
    west: number;
    north: number;
    east: number;
  } | null>(null);
  const [viewportVersion, setViewportVersion] = useState(0);

  const unselectedBuses = useMemo(() => {
    void viewportVersion;
    const bounds = viewportBoundsRef.current;
    const cap = Math.max(1, effectiveSelectedId ? maxMarkers - 1 : maxMarkers);
    const out: BusTelemetry[] = [];
    for (const b of buses) {
      if (b.id === effectiveSelectedId) continue;
      if (bounds) {
        if (
          b.lat < bounds.south ||
          b.lat > bounds.north ||
          b.lng < bounds.west ||
          b.lng > bounds.east
        ) {
          continue;
        }
      }
      out.push(b);
      if (out.length >= cap) break;
    }
    return out;
  }, [buses, effectiveSelectedId, maxMarkers, viewportVersion]);

  const selectedBusObj = useMemo(() => {
    if (!effectiveSelectedId) return null;
    return (
      buses.find((b) => b.id === effectiveSelectedId) ??
      (focusBus && focusBus.id === effectiveSelectedId ? focusBus : null)
    );
  }, [buses, effectiveSelectedId, focusBus]);

  // Single imperative smooth-motion state store (shared across all markers + selected bus)
  const motionStoreRef = useRef<Map<string, SmoothMotionEntry>>(new Map());
  const roadPathRef = useRef<LatLng[]>(roadPath);
  roadPathRef.current = roadPath;

  useEffect(() => {
    if (!map) return;
    const syncBounds = () => {
      const b = map.getBounds();
      if (!b) return;
      const sw = b.getSouthWest();
      const ne = b.getNorthEast();
      const latPad = Math.max(0.005, (ne.lat() - sw.lat()) * 0.12);
      const lngPad = Math.max(0.005, (ne.lng() - sw.lng()) * 0.12);
      viewportBoundsRef.current = {
        south: sw.lat() - latPad,
        west: sw.lng() - lngPad,
        north: ne.lat() + latPad,
        east: ne.lng() + lngPad,
      };
    };
    syncBounds();
    const idleListener = map.addListener("idle", () => {
      syncBounds();
      setViewportVersion((v) => v + 1);
    });
    const boundsListener = map.addListener("bounds_changed", syncBounds);
    return () => {
      idleListener.remove();
      boundsListener.remove();
    };
  }, [map]);

  // Keep a ref to wake the RAF glide/coast loop whenever fresh live telemetry arrives
  const ensureRafRunningRef = useRef<(() => void) | null>(null);

  // Ingest incoming telemetry snapshots into smoothMotionEngine (never snaps on normal pings)
  useEffect(() => {
    const nowPerf = performance.now();
    const nowWall = Date.now();
    const store = motionStoreRef.current;
    const markersMap = markerMapRef.current;
    const activeIds = new Set<string>();

    const allBuses =
      selectedBusObj && !buses.some((b) => b.id === selectedBusObj.id)
        ? [...buses, selectedBusObj]
        : buses;

    for (const bus of allBuses) {
      activeIds.add(bus.id);
      const existing = store.get(bus.id);
      const overridePath =
        focusBus && focusBus.id === bus.id && roadPath.length >= 2
          ? roadPath
          : null;
      const nextEntry = ingestBusTelemetry({
        existing,
        bus,
        nowPerfMs: nowPerf,
        nowWallMs: nowWall,
        overrideRoutePath: overridePath,
      });
      store.set(bus.id, nextEntry);

      // Keep imperative marker's bus payload fresh even when fleetMembershipKey didn't change
      const existingMarker = markersMap.get(bus.id);
      if (existingMarker) {
        existingMarker.bus = bus;
      }
    }

    for (const id of Array.from(store.keys())) {
      if (!activeIds.has(id)) {
        store.delete(id);
      }
    }

    // Wake the RAF loop if it was previously paused inside a hidden/iframe transition
    ensureRafRunningRef.current?.();
  }, [buses, selectedBusObj, focusBus, roadPath]);

  // Imperative MarkerClusterer + AdvancedMarkerElement management for unselected buses
  const clustererRef = useRef<MarkerClusterer | null>(null);
  const markerMapRef = useRef<
    Map<
      string,
      {
        marker: google.maps.marker.AdvancedMarkerElement;
        dom: PinDomRefs;
        bus: BusTelemetry;
        lastDrawnPingTsMs: number;
      }
    >
  >(new Map());
  const fadeOutTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map()
  );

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
    const fadeTimers = fadeOutTimersRef.current;

    return () => {
      for (const t of fadeTimers.values()) clearTimeout(t);
      fadeTimers.clear();
      clusterer.clearMarkers();
      clusterer.setMap(null);
      clustererRef.current = null;
      for (const entry of markersMap.values()) {
        entry.marker.map = null;
      }
      markersMap.clear();
    };
  }, [map, markerLib]);

  // Reconcile unselected markers in place with <240ms fade-in / fade-out
  const fleetMembershipKey = useMemo(
    () =>
      unselectedBuses
        .map(
          (b) =>
            `${b.id}:${getRouteBadgeLabel(b)}:${isBusUnverifiedMarker(b) ? "u" : "v"}`
        )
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
    const motionStore = motionStoreRef.current;
    const fadeTimers = fadeOutTimersRef.current;

    const newlyAddedMarkers: google.maps.marker.AdvancedMarkerElement[] = [];
    const toFadeRemove: string[] = [];

    for (const [id, entry] of store.entries()) {
      if (!nextIds.has(id)) {
        if (!fadeTimers.has(id)) {
          entry.dom.wrapper.style.opacity = "0";
          toFadeRemove.push(id);
        }
      } else if (fadeTimers.has(id)) {
        clearTimeout(fadeTimers.get(id)!);
        fadeTimers.delete(id);
        entry.dom.wrapper.style.opacity = "1";
      }
    }

    for (const id of toFadeRemove) {
      const timer = setTimeout(() => {
        fadeTimers.delete(id);
        const entry = store.get(id);
        if (!entry) return;
        try {
          if (clustererRef.current === clusterer) {
            clusterer.removeMarker(entry.marker);
          }
          entry.marker.map = null;
        } catch {
          // Ignore detached Google Maps marker cleanup errors
        }
        store.delete(id);
      }, 220);
      fadeTimers.set(id, timer);
    }

    for (const bus of currentBuses) {
      const busIsUnverified = isBusUnverifiedMarker(bus);
      const existing = store.get(bus.id);
      if (existing) {
        existing.bus = bus;
        existing.dom.root.style.backgroundColor = busIsUnverified
          ? UNVERIFIED_MARKER_COLOR
          : BRAND_COLOR;
        existing.dom.root.setAttribute(
          "data-unverified",
          busIsUnverified ? "true" : "false"
        );
        continue;
      }
      const routeLabel = getRouteBadgeLabel(bus);
      const motion = motionStore.get(bus.id);
      const initLat = motion?.currentLat ?? bus.lat;
      const initLng = motion?.currentLng ?? bus.lng;
      if (!Number.isFinite(initLat) || !Number.isFinite(initLng)) {
        continue;
      }
      const initBearing = Number.isFinite(motion?.bearing)
        ? motion!.bearing
        : Number.isFinite(bus.bearing)
          ? bus.bearing
          : 0;
      const dom = createPinDomElements(
        routeLabel,
        initBearing,
        false,
        Boolean(effectiveSelectedIdRef.current),
        compactMarkers,
        busIsUnverified
      );
      try {
        const marker = new markerLib.AdvancedMarkerElement({
          position: { lat: initLat, lng: initLng },
          content: dom.wrapper,
          zIndex: 10,
        });
        marker.addEventListener("gmp-click", () => {
          const latest = store.get(bus.id)?.bus ?? bus;
          onSelectBusRef.current?.(latest);
        });
        store.set(bus.id, {
          marker,
          dom,
          bus,
          lastDrawnPingTsMs: 0,
        });
        newlyAddedMarkers.push(marker);

        // Fade marker in smoothly on next animation frame (< 300ms)
        requestAnimationFrame(() => {
          dom.wrapper.style.opacity = "1";
        });
      } catch {
        // Ignore transient Maps SDK initialization errors
      }
    }

    if (newlyAddedMarkers.length > 0) {
      try {
        clusterer.addMarkers(newlyAddedMarkers);
      } catch {
        // Ignore transient clusterer update errors
      }
    }
  }, [map, markerLib, fleetMembershipKey, compactMarkers]);

  // Imperative Selected Bus Marker (updated directly in the single shared 60fps RAF loop!)
  const selectedMarkerRef = useRef<{
    busId: string;
    marker: google.maps.marker.AdvancedMarkerElement;
    wrapper: HTMLDivElement;
    coastRing: HTMLDivElement;
    estimatedTag: HTMLSpanElement;
    arrow: HTMLSpanElement | null;
    ageBadge: HTMLSpanElement | null;
    lastDrawnPingTsMs: number;
  } | null>(null);

  const selectedBusIdKey = selectedBusObj?.id ?? null;
  const selectedRouteLabel = selectedBusObj
    ? getRouteBadgeLabel(selectedBusObj)
    : "";
  const selectedIsUnverified = Boolean(
    selectedBusObj && isBusUnverifiedMarker(selectedBusObj)
  );
  const selectedIsSignalLost = Boolean(
    !selectedIsUnverified &&
      (signalLost || selectedBusObj?.serviceStatus === "signal_lost")
  );

  // Create / recreate selected marker ONLY when selected bus ID, verification status, or signalLost mode changes
  useEffect(() => {
    if (!map || !markerLib || !selectedBusObj || !selectedBusIdKey) {
      if (selectedMarkerRef.current) {
        selectedMarkerRef.current.marker.map = null;
        selectedMarkerRef.current = null;
      }
      return;
    }

    if (selectedMarkerRef.current) {
      selectedMarkerRef.current.marker.map = null;
      selectedMarkerRef.current = null;
    }

    const motion = motionStoreRef.current.get(selectedBusObj.id);
    const initLat = motion?.currentLat ?? selectedBusObj.lat;
    const initLng = motion?.currentLng ?? selectedBusObj.lng;
    const initBearing = motion?.bearing ?? selectedBusObj.bearing;

    const wrapper = document.createElement("div");
    wrapper.className = "bus-marker-fade";
    wrapper.style.position = "relative";
    wrapper.style.display = "inline-flex";
    wrapper.style.flexDirection = "column";
    wrapper.style.alignItems = "center";
    wrapper.style.transform = "translateY(50%)";
    wrapper.style.opacity = "0";
    wrapper.style.cursor = "pointer";

    const coastRing = document.createElement("div");
    coastRing.style.position = "absolute";
    coastRing.style.top = "-6px";
    coastRing.style.left = "-6px";
    coastRing.style.right = "-6px";
    coastRing.style.height = "44px";
    coastRing.style.borderRadius = "999px";
    coastRing.style.border = selectedIsUnverified
      ? "2px dashed rgba(100, 116, 139, 0.65)"
      : "2px dashed rgba(198, 40, 40, 0.65)";
    coastRing.style.backgroundColor = selectedIsUnverified
      ? "rgba(100, 116, 139, 0.08)"
      : "rgba(198, 40, 40, 0.08)";
    coastRing.style.pointerEvents = "none";
    coastRing.style.display = "none";
    wrapper.appendChild(coastRing);

    let arrow: HTMLSpanElement | null = null;
    let ageBadge: HTMLSpanElement | null = null;

    if (selectedIsSignalLost) {
      const pill = document.createElement("div");
      pill.style.position = "relative";
      pill.style.display = "inline-flex";
      pill.style.alignItems = "center";
      pill.style.gap = "6px";
      pill.style.height = "32px";
      pill.style.padding = "0 12px";
      pill.style.borderRadius = "999px";
      pill.style.border = "2px dashed #D97706";
      pill.style.backgroundColor = "rgba(255, 255, 255, 0.96)";
      pill.style.color = "#111827";
      pill.style.fontFamily = "var(--font-inter), Inter, sans-serif";
      pill.style.fontSize = "12px";
      pill.style.fontWeight = "700";
      pill.style.whiteSpace = "nowrap";
      pill.style.boxShadow = "0 4px 12px rgba(17, 24, 39, 0.2)";

      const lbl = document.createElement("span");
      lbl.textContent = selectedRouteLabel;
      pill.appendChild(lbl);

      ageBadge = document.createElement("span");
      ageBadge.style.fontSize = "11px";
      ageBadge.style.fontWeight = "600";
      ageBadge.style.color = "#B45309";
      ageBadge.style.fontVariantNumeric = "tabular-nums";
      ageBadge.textContent = signalLostAgeLabel
        ? `Last seen ${signalLostAgeLabel}`
        : "Signal lost";
      pill.appendChild(ageBadge);
      wrapper.appendChild(pill);
    } else {
      const pill = document.createElement("div");
      pill.setAttribute("data-unverified", selectedIsUnverified ? "true" : "false");
      pill.style.position = "relative";
      pill.style.display = "inline-flex";
      pill.style.alignItems = "center";
      pill.style.gap = "6px";
      pill.style.height = "32px";
      pill.style.padding = "0 12px";
      pill.style.borderRadius = "999px";
      pill.style.backgroundColor = selectedIsUnverified
        ? UNVERIFIED_MARKER_COLOR
        : BRAND_COLOR;
      pill.style.border = "2.5px solid #111827";
      pill.style.color = "#FFFFFF";
      pill.style.fontFamily = "var(--font-inter), Inter, sans-serif";
      pill.style.fontSize = "13px";
      pill.style.fontWeight = "700";
      pill.style.whiteSpace = "nowrap";
      pill.style.boxShadow = "0 4px 12px rgba(17, 24, 39, 0.34)";

      const lbl = document.createElement("span");
      lbl.textContent = selectedRouteLabel;
      pill.appendChild(lbl);

      arrow = document.createElement("span");
      arrow.style.display = "inline-flex";
      arrow.style.alignItems = "center";
      arrow.style.justifyContent = "center";
      arrow.style.transform = `rotate(${Math.round(initBearing)}deg)`;
      arrow.style.transition = "transform 220ms linear";
      arrow.style.willChange = "transform";
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("width", "11");
      svg.setAttribute("height", "11");
      svg.setAttribute("viewBox", "0 0 12 12");
      svg.setAttribute("fill", "none");
      const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
      p.setAttribute("d", "M6 1L10.5 10.5L6 8.3L1.5 10.5L6 1Z");
      p.setAttribute("fill", "#FFFFFF");
      svg.appendChild(p);
      arrow.appendChild(svg);
      pill.appendChild(arrow);

      wrapper.appendChild(pill);

      // Subtle ticking "Updated Xs ago" pill under selected bus
      ageBadge = document.createElement("span");
      ageBadge.style.marginTop = "3px";
      ageBadge.style.padding = "1px 6px";
      ageBadge.style.borderRadius = "999px";
      ageBadge.style.backgroundColor = "rgba(17, 24, 39, 0.82)";
      ageBadge.style.color = "#FFFFFF";
      ageBadge.style.fontFamily = "var(--font-inter), Inter, sans-serif";
      ageBadge.style.fontSize = "10px";
      ageBadge.style.fontWeight = "600";
      ageBadge.style.fontVariantNumeric = "tabular-nums";
      ageBadge.style.whiteSpace = "nowrap";
      ageBadge.style.pointerEvents = "none";
      wrapper.appendChild(ageBadge);
    }

    const estimatedTag = document.createElement("span");
    estimatedTag.textContent = "Estimated";
    estimatedTag.style.marginTop = "2px";
    estimatedTag.style.padding = "1px 6px";
    estimatedTag.style.borderRadius = "999px";
    estimatedTag.style.backgroundColor = "rgba(180, 83, 9, 0.9)";
    estimatedTag.style.color = "#FFFFFF";
    estimatedTag.style.fontFamily = "var(--font-inter), Inter, sans-serif";
    estimatedTag.style.fontSize = "9px";
    estimatedTag.style.fontWeight = "700";
    estimatedTag.style.whiteSpace = "nowrap";
    estimatedTag.style.pointerEvents = "none";
    estimatedTag.style.display = "none";
    wrapper.appendChild(estimatedTag);

    const marker = new markerLib.AdvancedMarkerElement({
      map,
      position: { lat: initLat, lng: initLng },
      content: wrapper,
      zIndex: 35,
    });
    marker.addEventListener("gmp-click", () => {
      onSelectBusRef.current?.(selectedBusObj);
    });

    selectedMarkerRef.current = {
      busId: selectedBusObj.id,
      marker,
      wrapper,
      coastRing,
      estimatedTag,
      arrow,
      ageBadge,
      lastDrawnPingTsMs: 0,
    };

    requestAnimationFrame(() => {
      wrapper.style.opacity = "1";
    });

    return () => {
      marker.map = null;
      if (selectedMarkerRef.current?.marker === marker) {
        selectedMarkerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    map,
    markerLib,
    selectedBusIdKey,
    selectedRouteLabel,
    selectedIsUnverified,
    selectedIsSignalLost,
  ]);

  // Update the selected marker's ticking "Updated Xs ago" (+ optional nearest stop <= 300m) label once per second
  useEffect(() => {
    const sel = selectedMarkerRef.current;
    if (!sel || !selectedBusObj || !sel.ageBadge) return;
    const ageSec = computeBusLiveAgeSec(selectedBusObj, now1sMs);
    const nearStop =
      selectedBusObj.nearestStopName &&
      typeof selectedBusObj.nearestStopDistanceM === "number" &&
      selectedBusObj.nearestStopDistanceM <= 300
        ? formatStopName(selectedBusObj.nearestStopName)
        : null;
    if (selectedIsSignalLost) {
      const base =
        ageSec !== null
          ? `Last seen ${formatTickingAge(ageSec)}`
          : signalLostAgeLabel
            ? `Last seen ${signalLostAgeLabel}`
            : "Signal lost";
      sel.ageBadge.textContent = nearStop ? `${base} · near ${nearStop}` : base;
    } else {
      const base =
        ageSec !== null ? `Updated ${formatTickingAge(ageSec)}` : "Live";
      sel.ageBadge.textContent = nearStop
        ? `${base} · Last seen near ${nearStop}`
        : base;
    }
  }, [now1sMs, selectedBusObj, selectedIsSignalLost, signalLostAgeLabel]);

  // ONE shared requestAnimationFrame loop (capped at 60 FPS, viewport-only + selected bus)
  useEffect(() => {
    let rafId = 0;
    let running = false;
    let lastFramePerf = 0;
    const MIN_FRAME_INTERVAL_MS = 1000 / 60; // Cap at 60 FPS

    const isInViewport = (lat: number, lng: number): boolean => {
      const vb = viewportBoundsRef.current;
      if (!vb) return true;
      return (
        lat >= vb.south && lat <= vb.north && lng >= vb.west && lng <= vb.east
      );
    };

    const tick = (nowPerf: number) => {
      if (typeof document !== "undefined" && document.hidden) {
        running = false;
        return;
      }
      rafId = requestAnimationFrame(tick);

      if (nowPerf - lastFramePerf < MIN_FRAME_INTERVAL_MS) {
        return;
      }
      lastFramePerf = nowPerf;

      const nowWall = Date.now();
      const motionStore = motionStoreRef.current;
      const unselectedMarkers = markerMapRef.current;

      // 1. Animate unselected markers ONLY when inside current viewport
      for (const [id, entry] of unselectedMarkers.entries()) {
        const motion = motionStore.get(id);
        if (!motion) continue;
        if (
          !isInViewport(motion.currentLat, motion.currentLng) &&
          !isInViewport(motion.targetLat, motion.targetLng)
        ) {
          continue;
        }
        try {
          const frame = stepSmoothMotionEntry(motion, nowPerf, nowWall);
          if (Number.isFinite(frame.lat) && Number.isFinite(frame.lng)) {
            entry.marker.position = { lat: frame.lat, lng: frame.lng };
          }
          if (Number.isFinite(frame.bearing)) {
            entry.dom.arrow.style.transform = `rotate(${Math.round(frame.bearing)}deg)`;
          }
          const showCoast = frame.isCoasting && !isBusUnverifiedMarker(entry.bus);
          entry.dom.coastRing.style.display = showCoast ? "block" : "none";
          entry.dom.estimatedTag.style.display = showCoast
            ? "inline-block"
            : "none";

          if (frame.pingTsMs > 0 && entry.lastDrawnPingTsMs !== frame.pingTsMs) {
            entry.lastDrawnPingTsMs = frame.pingTsMs;
            recordMapDrawnPing(id, frame.pingTsMs, nowWall);
          }
        } catch {
          // Ignore detached marker errors during map transitions
        }
      }

      // 2. Always animate the selected bus smoothly in place
      const sel = selectedMarkerRef.current;
      if (sel) {
        const motion = motionStore.get(sel.busId);
        if (motion) {
          try {
            const frame = stepSmoothMotionEntry(motion, nowPerf, nowWall);
            if (Number.isFinite(frame.lat) && Number.isFinite(frame.lng)) {
              sel.marker.position = { lat: frame.lat, lng: frame.lng };
            }
            if (sel.arrow && Number.isFinite(frame.bearing)) {
              sel.arrow.style.transform = `rotate(${Math.round(frame.bearing)}deg)`;
            }
            const showSelCoast = frame.isCoasting && motion.coastAllowed;
            sel.coastRing.style.display = showSelCoast ? "block" : "none";
            sel.estimatedTag.style.display = showSelCoast
              ? "inline-block"
              : "none";

            if (frame.pingTsMs > 0 && sel.lastDrawnPingTsMs !== frame.pingTsMs) {
              sel.lastDrawnPingTsMs = frame.pingTsMs;
              recordMapDrawnPing(sel.busId, frame.pingTsMs, nowWall);
            }
          } catch {
            // Ignore detached selected marker errors during map transitions
          }
        }
      }
    };

    const startLoop = (force = false) => {
      if (running) return;
      if (!force && typeof document !== "undefined" && document.hidden) return;
      running = true;
      rafId = requestAnimationFrame(tick);
    };

    ensureRafRunningRef.current = () => {
      startLoop(false);
    };

    const handleVisibility = () => {
      if (document.hidden) {
        if (rafId) cancelAnimationFrame(rafId);
        running = false;
      } else {
        startLoop(true);
      }
    };

    const handleResumeInteraction = () => {
      if (!running) {
        startLoop(true);
      }
    };

    startLoop(true);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibility);
      document.addEventListener("pointerdown", handleResumeInteraction, {
        passive: true,
      });
      document.addEventListener("keydown", handleResumeInteraction, {
        passive: true,
      });
    }
    if (typeof window !== "undefined") {
      window.addEventListener("focus", handleResumeInteraction);
    }
    return () => {
      ensureRafRunningRef.current = null;
      running = false;
      if (rafId) cancelAnimationFrame(rafId);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibility);
        document.removeEventListener("pointerdown", handleResumeInteraction);
        document.removeEventListener("keydown", handleResumeInteraction);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", handleResumeInteraction);
      }
    };
  }, []);

  // Ping Trails (last 5-10 real pings) for selected bus + buses in view:
  // - Matched buses with a GTFS route shape: grey, dashed polyline along the route shape, strictly UNDER the route line (zIndex 4 < 10). Never straight lines between pings.
  // - Unmatched / unverified buses (or no valid route shape): grey dots only, zero connecting polylines.
  const trailsMapRef = useRef<
    Map<string, Array<google.maps.Polyline | google.maps.Circle>>
  >(new Map());

  useEffect(() => {
    if (!map || !mapsLib) return;
    const trailsMap = trailsMapRef.current;

    const clearAllTrails = () => {
      for (const overlays of trailsMap.values()) {
        for (const ov of overlays) {
          try {
            ov.setMap(null);
          } catch {
            // Ignore cleanup errors
          }
        }
      }
      trailsMap.clear();
    };

    clearAllTrails();

    const vb = viewportBoundsRef.current;
    const motionStore = motionStoreRef.current;
    const MAX_TRAIL_BUSES = 20;
    let trailCount = 0;

    const candidates: BusTelemetry[] = [];
    if (selectedBusObj) candidates.push(selectedBusObj);
    for (const b of unselectedBuses) {
      if (trailCount >= MAX_TRAIL_BUSES) break;
      if (
        vb &&
        (b.lat < vb.south || b.lat > vb.north || b.lng < vb.west || b.lng > vb.east)
      ) {
        continue;
      }
      candidates.push(b);
      trailCount++;
    }

    const TRAIL_GREY = "#6B7280";

    for (const bus of candidates) {
      const motion = motionStore.get(bus.id);
      const rawPts =
        motion && motion.trailPoints.length >= 2
          ? motion.trailPoints.slice(-10)
          : (bus.diagnostics?.lastPings ?? [])
              .slice(-10)
              .map((p) => ({ tsMs: p.tsUnix * 1000, lat: p.lat, lng: p.lng }));

      if (rawPts.length === 0) continue;

      // Filter consecutive points that actually moved (> 8m) so parked noise doesn't stack dots
      const distinct: LatLng[] = [{ lat: rawPts[0].lat, lng: rawPts[0].lng }];
      for (let i = 1; i < rawPts.length; i++) {
        const pt = { lat: rawPts[i].lat, lng: rawPts[i].lng };
        if (haversineMeters(distinct[distinct.length - 1], pt) >= 8) {
          distinct.push(pt);
        }
      }

      const isSelected = bus.id === effectiveSelectedId;
      const candidateRoutePath =
        focusBus && focusBus.id === bus.id && roadPath.length >= 2
          ? roadPath
          : bus.routePath;
      const isSuppressed = Boolean(
        bus.projectionSuppressed || bus.directionStatus === "suppressed"
      );
      const canProjectTrailOntoShape =
        !isSuppressed &&
        bus.verificationCategory !== "unknown_identity" &&
        candidateRoutePath &&
        candidateRoutePath.length >= 2;
      const overlays: Array<google.maps.Polyline | google.maps.Circle> = [];

      if (canProjectTrailOntoShape && distinct.length >= 2) {
        const routeMetrics =
          motion?.routeMetrics ?? buildPolylineMetrics(candidateRoutePath);

        const shapeSubpath = extractRouteTrailSubpath(distinct, routeMetrics);
        if (shapeSubpath && shapeSubpath.length >= 2) {
          try {
            const dashedLine = new mapsLib.Polyline({
              map,
              path: shapeSubpath,
              strokeColor: TRAIL_GREY,
              strokeOpacity: 0,
              strokeWeight: isSelected ? 3 : 2.5,
              geodesic: true,
              clickable: false,
              zIndex: 4, // Strictly under RoutePolyline (zIndex 10)
              icons: [
                {
                  icon: {
                    path: "M 0,-1 0,1",
                    strokeColor: TRAIL_GREY,
                    strokeOpacity: isSelected ? 0.78 : 0.52,
                    strokeWeight: isSelected ? 2.5 : 2,
                    scale: 2.5,
                  },
                  offset: "0",
                  repeat: "12px",
                },
              ],
            });
            overlays.push(dashedLine);
          } catch {
            // Ignore transient polyline creation errors
          }
        }
      }

      // Unmatched / unverified buses (or matched buses whose pings don't align with a shape):
      // Render fading grey dots ONLY — never straight connecting chords!
      if (overlays.length === 0 && distinct.length >= 2) {
        const total = distinct.length;
        for (let i = 0; i < total; i++) {
          const pt = distinct[i];
          if (!Number.isFinite(pt.lat) || !Number.isFinite(pt.lng)) continue;
          const progress = (i + 1) / total;
          const fillOpacity = isSelected
            ? 0.22 + progress * 0.56
            : 0.16 + progress * 0.42;
          try {
            const dot = new mapsLib.Circle({
              map,
              center: pt,
              radius: isSelected ? 16 : 12,
              fillColor: TRAIL_GREY,
              fillOpacity: Number(fillOpacity.toFixed(2)),
              strokeOpacity: 0,
              clickable: false,
              zIndex: 4,
            });
            overlays.push(dot);
          } catch {
            // Ignore transient circle creation errors
          }
        }
      }

      if (overlays.length > 0) {
        trailsMap.set(bus.id, overlays);
      }
    }

    return clearAllTrails;
  }, [
    map,
    mapsLib,
    buses,
    selectedBusObj,
    unselectedBuses,
    effectiveSelectedId,
    focusBus,
    roadPath,
    viewportVersion,
  ]);

  const syncedFocus = useMemo(() => {
    if (!showPolyline || !focusBus || roadPath.length < 2) {
      return null;
    }
    // Never draw a route polyline for unmatched or unverified vehicles
    if (
      isBusUnverifiedMarker(focusBus) ||
      focusBus.tripMatchMethod === "unmatched"
    ) {
      return null;
    }
    const motion = motionStoreRef.current.get(focusBus.id);
    const rawPos: LatLng = {
      lat: motion?.currentLat ?? focusBus.lat,
      lng: motion?.currentLng ?? focusBus.lng,
    };
    const rawBearing = motion?.bearing ?? focusBus.bearing;
    return snapPointToRoadPath(rawPos, roadPath, rawBearing, 250);
  }, [showPolyline, focusBus, roadPath]);

  return (
    <>
      {showPolyline && focusBus && syncedFocus && (
        <>
          <RoutePolyline path={syncedFocus.remainingPath} color={BRAND_COLOR} />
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
        const busIsUnverified = isBusUnverifiedMarker(bus);

        return (
          <motion.button
            key={bus.id}
            type="button"
            initial={false}
            animate={{ left: `${clampedX}%`, top: `${clampedY}%` }}
            transition={{ duration: 1.2, ease: "easeInOut" }}
            onClick={onSelectBus ? () => onSelectBus(bus) : undefined}
            data-unverified={busIsUnverified ? "true" : "false"}
            style={{
              backgroundColor: busIsUnverified
                ? UNVERIFIED_MARKER_COLOR
                : BRAND_COLOR,
              opacity: isSelected ? 1 : 0.78,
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
    maxMarkers = 400,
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

  const validBuses = useMemo(
    () => buses.filter((b) => Number.isFinite(b.lat) && Number.isFinite(b.lng)),
    [buses]
  );

  const fallbackBuses = useMemo(() => {
    const sliced = validBuses.slice(0, maxMarkers);
    if (selectedBusId && !sliced.some((b) => b.id === selectedBusId)) {
      const selected = validBuses.find((b) => b.id === selectedBusId);
      if (selected) return [...sliced.slice(0, maxMarkers - 1), selected];
    }
    return sliced;
  }, [validBuses, maxMarkers, selectedBusId]);

  if (!hasUsableKey) {
    return (
      <FallbackHyderabadMap
        {...props}
        buses={fallbackBuses}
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
          buses={validBuses}
          selectedBusId={selectedBusId}
          focusBus={focusBus}
          showPolyline={showPolyline}
          forceEmeraldFocusMarker={forceEmeraldFocusMarker}
          compactMarkers={compactMarkers}
          maxMarkers={maxMarkers}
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
