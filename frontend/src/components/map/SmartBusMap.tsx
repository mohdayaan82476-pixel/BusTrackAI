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
import { motion } from "framer-motion";
import { AlertCircle, X } from "lucide-react";
import { BusTelemetry, LatLng } from "@/types/transit";
import { HYDERABAD_CENTER } from "@/lib/mockTransitData";
import { TopDownBusIcon } from "./TopDownBusIcon";
import { isUsableGoogleMapsKey } from "./MapsProvider";
import { useSmoothBusPositions } from "@/hooks/useSmoothBusPositions";
import {
  getCachedRoadRouteSync,
  getRoadSnappedRoute,
  snapPointToRoadPath,
} from "@/lib/roadRouting";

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

/**
 * Renders an emerald road-snapped route polyline with dark-emerald contrast casing.
 * Memoized so unselected marker ticks never re-render the polyline.
 */
const RoutePolyline = memo(function RoutePolyline({ path }: { path: LatLng[] }) {
  const map = useMap();
  const mapsLibrary = useMapsLibrary("maps");
  const outerRef = useRef<google.maps.Polyline | null>(null);
  const innerRef = useRef<google.maps.Polyline | null>(null);

  useEffect(() => {
    if (!map || !mapsLibrary) return;

    if (!outerRef.current) {
      outerRef.current = new mapsLibrary.Polyline({
        strokeColor: "#064E3B",
        strokeOpacity: 0.9,
        strokeWeight: 8,
        geodesic: true,
        zIndex: 10,
      });
    }
    if (!innerRef.current) {
      innerRef.current = new mapsLibrary.Polyline({
        strokeColor: "#10B981",
        strokeOpacity: 1.0,
        strokeWeight: 4,
        geodesic: true,
        zIndex: 11,
      });
    }

    if (path.length >= 2) {
      outerRef.current.setPath(path);
      innerRef.current.setPath(path);
      outerRef.current.setMap(map);
      innerRef.current.setMap(map);
    } else {
      outerRef.current.setMap(null);
      innerRef.current.setMap(null);
    }
  }, [map, mapsLibrary, path]);

  useEffect(() => {
    return () => {
      outerRef.current?.setMap(null);
      innerRef.current?.setMap(null);
      outerRef.current = null;
      innerRef.current = null;
    };
  }, []);

  return null;
});

/**
 * Genuine Google Maps real-time traffic layer via google.maps.TrafficLayer.
 * Memoized so marker ticks never re-render the traffic overlay.
 */
const TrafficLayerOverlay = memo(function TrafficLayerOverlay({
  enabled,
}: {
  enabled: boolean;
}) {
  const map = useMap();
  const mapsLibrary = useMapsLibrary("maps");
  const trafficLayerRef = useRef<google.maps.TrafficLayer | null>(null);

  useEffect(() => {
    if (!map || !mapsLibrary) return;

    if (!trafficLayerRef.current) {
      trafficLayerRef.current = new mapsLibrary.TrafficLayer();
    }
    trafficLayerRef.current.setMap(enabled ? map : null);
  }, [map, mapsLibrary, enabled]);

  useEffect(() => {
    return () => {
      trafficLayerRef.current?.setMap(null);
      trafficLayerRef.current = null;
    };
  }, []);

  return null;
});

/** Smoothly pans & zooms Google Map ONLY when recenterNonce increments */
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
    lastNonceRef.current = recenterNonce;
    map.panTo(centerRef.current);
    map.setZoom(zoomRef.current);
  }, [map, recenterNonce]);

  return null;
});

/**
 * Synchronized active route + 20fps smooth bus markers layer.
 * Projects the selected/focused bus directly onto the road-snapped polyline
 * and slices the polyline from the exact vehicle dot forward so the dot and line never drift apart.
 */
const SynchronizedBusAndRouteLayer = memo(function SynchronizedBusAndRouteLayer({
  buses,
  selectedBusId,
  focusBus,
  showPolyline,
  forceEmeraldFocusMarker,
  compactMarkers,
  onSelectBus,
}: {
  buses: BusTelemetry[];
  selectedBusId: string | null;
  focusBus: BusTelemetry | null;
  showPolyline: boolean;
  forceEmeraldFocusMarker: boolean;
  compactMarkers: boolean;
  onSelectBus?: (bus: BusTelemetry) => void;
}) {
  const smoothPositions = useSmoothBusPositions(buses);

  const [roadPath, setRoadPath] = useState<LatLng[]>(() => {
    if (!showPolyline || !focusBus) return [];
    return getCachedRoadRouteSync(focusBus.id) ?? focusBus.routePath;
  });

  const lastRoutedRef = useRef<{
    busId: string;
    origin: LatLng;
    nextStop: string;
  } | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!showPolyline || !focusBus) {
      abortRef.current?.abort();
      lastRoutedRef.current = null;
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

  // Snap the focused/selected bus marker onto the road polyline and start the line at the dot
  const syncedFocus = useMemo(() => {
    if (!showPolyline || !focusBus || roadPath.length < 2) {
      return null;
    }
    if (focusBus.motionState === "arrived") {
      const destStop =
        focusBus.stops.length > 0
          ? focusBus.stops[focusBus.stops.length - 1]
          : null;
      const lockedPoint: LatLng = destStop
        ? { lat: destStop.lat, lng: destStop.lng }
        : roadPath[roadPath.length - 1];
      return {
        snappedPoint: lockedPoint,
        remainingPath: [lockedPoint],
        bearing: focusBus.bearing,
      };
    }
    const smooth = smoothPositions.get(focusBus.id);
    const rawPos: LatLng = {
      lat: smooth?.lat ?? focusBus.lat,
      lng: smooth?.lng ?? focusBus.lng,
    };
    const rawBearing = smooth?.bearing ?? focusBus.bearing;
    return snapPointToRoadPath(rawPos, roadPath, rawBearing, 250);
  }, [showPolyline, focusBus, roadPath, smoothPositions]);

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
              <div className="h-2.5 w-2.5 rounded-full border-2 border-[#121212] bg-[#10B981]" />
            </AdvancedMarker>
          ))}
        </>
      )}

      {buses.map((bus) => {
        const isFocusBus = focusBus?.id === bus.id;
        const isSelected =
          selectedBusId === bus.id || (forceEmeraldFocusMarker && isFocusBus);

        const smooth = smoothPositions.get(bus.id);
        let lat = smooth?.lat ?? bus.lat;
        let lng = smooth?.lng ?? bus.lng;
        let bearing = smooth?.bearing ?? bus.bearing;

        // Lock the selected/focused bus dot directly onto the road polyline start
        if (isFocusBus && syncedFocus) {
          lat = syncedFocus.snappedPoint.lat;
          lng = syncedFocus.snappedPoint.lng;
          bearing = syncedFocus.bearing;
        }

        return (
          <AdvancedMarker
            key={bus.id}
            position={{ lat, lng }}
            anchorPoint={AdvancedMarkerAnchorPoint.CENTER}
            onClick={onSelectBus ? () => onSelectBus(bus) : undefined}
            zIndex={isSelected ? 50 : 10}
          >
            <div style={{ willChange: "transform" }}>
              <TopDownBusIcon
                routeNumber={bus.routeNumber}
                severity={bus.severity}
                bearing={bearing}
                speedKmh={bus.speedKmh}
                motionState={bus.motionState}
                selected={isSelected}
                compact={compactMarkers}
                showLiveMotionBadge={!compactMarkers}
              />
            </div>
          </AdvancedMarker>
        );
      })}
    </>
  );
});

/**
 * Fallback Dark Charcoal Map Preview if NEXT_PUBLIC_GOOGLE_MAPS_API_KEY is missing.
 */
function FallbackDarkHyderabadMap({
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
}: SmartBusMapProps) {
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

  const project = (pt: LatLng) => {
    const xPct =
      ((pt.lng - bounds.minLng) / (bounds.maxLng - bounds.minLng)) * 100;
    const yPct =
      (1 - (pt.lat - bounds.minLat) / (bounds.maxLat - bounds.minLat)) * 100;
    return { xPct, yPct };
  };

  const polylinePoints = useMemo(() => {
    if (!showPolyline || !focusBus) return "";
    return focusBus.routePath
      .map((pt) => {
        const p = project(pt);
        return `${p.xPct.toFixed(2)},${p.yPct.toFixed(2)}`;
      })
      .join(" ");
  }, [showPolyline, focusBus, bounds]);

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#121212] select-none">
      <svg
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        className="absolute inset-0 h-full w-full"
      >
        {[12, 24, 36, 48, 60, 72, 84].map((v) => (
          <g key={v}>
            <line
              x1={v}
              y1={0}
              x2={v}
              y2={100}
              stroke="#1C1C1E"
              strokeWidth="0.35"
            />
            <line
              x1={0}
              y1={v}
              x2={100}
              y2={v}
              stroke="#1C1C1E"
              strokeWidth="0.35"
            />
          </g>
        ))}
        {polylinePoints && (
          <polyline
            points={polylinePoints}
            fill="none"
            stroke="#10B981"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
      </svg>

      {buses.slice(0, 24).map((bus) => {
        const pos = project({ lat: bus.lat, lng: bus.lng });
        const clampedX = Math.max(8, Math.min(92, pos.xPct));
        const clampedY = Math.max(10, Math.min(88, pos.yPct));
        const isSelected =
          selectedBusId === bus.id ||
          (forceEmeraldFocusMarker && focusBus?.id === bus.id);

        return (
          <motion.div
            key={bus.id}
            initial={false}
            animate={{ left: `${clampedX}%`, top: `${clampedY}%` }}
            transition={{ duration: 1.2, ease: "easeInOut" }}
            style={{ willChange: "transform" }}
            className={`absolute -translate-x-1/2 -translate-y-1/2 ${
              isSelected ? "z-50" : "z-10"
            }`}
          >
            <TopDownBusIcon
              routeNumber={bus.routeNumber}
              severity={bus.severity}
              bearing={bus.bearing}
              speedKmh={bus.speedKmh}
              motionState={bus.motionState}
              selected={isSelected}
              compact={compactMarkers}
              showLiveMotionBadge={!compactMarkers}
              onClick={onSelectBus ? () => onSelectBus(bus) : undefined}
            />
          </motion.div>
        );
      })}

      {showMissingKeyBanner && !bannerDismissed && (
        <div className="absolute bottom-3 left-3 right-3 z-20 flex items-center justify-between gap-2 rounded-xl border border-[#2C2C2E] bg-[#1C1C1E]/95 px-3 py-2 text-[11px] text-[#A1A1AA]">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[#F59E0B]" />
            <span>
              Set{" "}
              <code className="text-white">NEXT_PUBLIC_GOOGLE_MAPS_API_KEY</code>{" "}
              in <code>.env.local</code> for Google Maps tiles.
            </span>
          </div>
          <button
            type="button"
            onClick={() => setBannerDismissed(true)}
            className="rounded p-0.5 text-[#A1A1AA] hover:text-white"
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
    maxMarkers = 24,
    showTraffic = true,
  } = props;

  const visibleBuses = useMemo(() => {
    const sliced = buses.slice(0, maxMarkers);
    if (selectedBusId && !sliced.some((b) => b.id === selectedBusId)) {
      const selected = buses.find((b) => b.id === selectedBusId);
      if (selected) return [...sliced.slice(0, maxMarkers - 1), selected];
    }
    return sliced;
  }, [buses, maxMarkers, selectedBusId]);

  if (!isUsableGoogleMapsKey()) {
    return (
      <FallbackDarkHyderabadMap
        {...props}
        center={center}
        zoom={zoom}
        showMissingKeyBanner={showMissingKeyBanner}
      />
    );
  }

  return (
    <GoogleMap
      id={mapInstanceId}
      mapId={GOOGLE_MAP_ID}
      colorScheme={ColorScheme.DARK}
      defaultCenter={center}
      defaultZoom={zoom}
      disableDefaultUI={true}
      gestureHandling={interactive ? "greedy" : "none"}
      scrollwheel={interactive}
      draggable={interactive}
      disableDoubleClickZoom={!interactive}
      clickableIcons={false}
      backgroundColor="#121212"
      className="h-full w-full"
    >
      <MapCameraController
        center={center}
        zoom={zoom}
        recenterNonce={recenterNonce}
      />

      <TrafficLayerOverlay enabled={showTraffic} />

      <SynchronizedBusAndRouteLayer
        buses={visibleBuses}
        selectedBusId={selectedBusId}
        focusBus={focusBus}
        showPolyline={showPolyline}
        forceEmeraldFocusMarker={forceEmeraldFocusMarker}
        compactMarkers={compactMarkers}
        onSelectBus={onSelectBus}
      />
    </GoogleMap>
  );
});
