import {
  AnalyticsOverview,
  BusStop,
  BusStopsTimelineResponse,
  BusStopTimelineItem,
  BusTelemetry,
  CrowdReport,
  JourneyLeg,
  JourneyOption,
  LatLng,
  ReportIssueType,
  RouteScheduleResponse,
  ScheduledRouteInfo,
  SearchSuggestionsResponse,
  ServiceType,
  StopSuggestion,
  TransferConnection,
  TripPlanBusResult,
  TripPlanResponse,
  VoiceQueryRequest,
  VoiceQueryResponse,
} from "@/types/transit";
import {
  computeEtaMinutes,
  formatIstSecondsTo12h,
  formatUnixToIst12h,
  getIstSecondsOfDay,
  haversineKm,
  normalizeText,
} from "@/lib/server/etaEngine";
import {
  type CanonicalStopEntry,
  getDirectionCandidatesForRoute,
  getGtfsStaticIfReady,
  getRouteDirectionDepartures,
  GtfsRoute,
  GtfsStaticData,
  GtfsStop,
  inferDirectionFromPings,
  resolveShapeAndStopsById,
  resolveTripShapeAndStops,
  type RouteDirectionData,
  waitForGtfsStatic,
} from "@/lib/server/gtfsStatic";
import {
  getLiveTransitSnapshot,
  getRecentlySeenBus,
  LiveFeedSnapshot,
} from "@/lib/server/gtfsRealtime";
import {
  MAX_TRANSFER_WALK_METERS,
  TRANSFER_BUFFER_SECONDS,
  WALK_SPEED_METERS_PER_MIN,
} from "@/lib/planner";
import {
  findNextStopIndexOnShape,
  formatIstSecondsTo12h as formatGtfsIst12h,
  matchStaticTrip,
  MIN_LIVE_THRESHOLD_SEC,
  MOVING_MIN_SPEED_KMH,
  NOT_IN_SERVICE_NOTE,
  PARKED_NOTE,
} from "@/lib/transitPlausibility";
import {
  buildPolylineMetrics,
  extractRouteTrailSubpath,
  type PolylineMetrics,
} from "@/lib/smoothMotionEngine";

// Global store for crowd reports
const REPORTS_GLOBAL_KEY = "__SMARTBUS_REPORTS_V1__";

function getReportsStore(): CrowdReport[] {
  const g = globalThis as unknown as Record<string, CrowdReport[] | undefined>;
  if (!g[REPORTS_GLOBAL_KEY]) {
    g[REPORTS_GLOBAL_KEY] = [];
  }
  return g[REPORTS_GLOBAL_KEY]!;
}

function matchesQuery(target: string, rawQuery: string): boolean {
  const q = normalizeText(rawQuery);
  if (!q) return false;
  const t = normalizeText(target);
  if (t.includes(q)) return true;
  const compactQ = q.replace(/\s+/g, "");
  if (compactQ.length >= 3 && t.replace(/\s+/g, "").includes(compactQ)) {
    return true;
  }
  return false;
}

function compareNullableEta(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

export interface NearbyFilterCounts {
  rawFeed: number;
  afterHyderabad: number;
  scheduledInService: number;
  movingGpsOnly: number;
  parked: number;
  unknownIdentity: number;
  unverified: number;
  outOfService: number;
  hysteresisRetained: number;
  afterRadius: number;
  afterServiceType: number;
  finalResponse: number;
}

export type NearbyBusSummary = Omit<BusTelemetry, "routePath" | "stops">;

/**
 * Strips heavy per-bus fields (`routePath`, `stops`, `diagnostics.rawFeedEntity`)
 * from `/api/v1/buses/nearby` responses and caps ping history to the last 5 pings.
 * Full geometry, stops, and raw feed entity are loaded on demand via `/api/v1/buses/[id]`.
 */
export function toNearbyBusSummary(bus: BusTelemetry): NearbyBusSummary {
  const {
    routePath,
    stops: _omitStops,
    diagnostics,
    pingTimestampsSec,
    ...rest
  } = bus;
  void _omitStops;

  const hasShape =
    typeof bus.hasShape === "boolean"
      ? bus.hasShape
      : Array.isArray(routePath) && routePath.length >= 2 && bus.shapeId !== null;

  let slimDiagnostics: BusTelemetry["diagnostics"] | undefined;
  if (diagnostics) {
    const { rawFeedEntity: _omitRaw, lastPings, ...diagRest } = diagnostics;
    void _omitRaw;
    slimDiagnostics = {
      ...diagRest,
      lastPings: Array.isArray(lastPings) ? lastPings.slice(-5) : [],
    };
  }

  const slimPingTimestamps = Array.isArray(pingTimestampsSec)
    ? pingTimestampsSec.slice(-5)
    : undefined;

  return {
    ...rest,
    hasShape,
    ...(slimPingTimestamps !== undefined
      ? { pingTimestampsSec: slimPingTimestamps }
      : {}),
    ...(slimDiagnostics !== undefined ? { diagnostics: slimDiagnostics } : {}),
  };
}

export async function queryNearbyBuses(params: {
  lat: number;
  lon: number;
  radiusKm: number;
  limit: number;
  serviceType?: ServiceType;
  includeOutOfService?: boolean;
  includeUnverified?: boolean;
}): Promise<
  | { ok: true; buses: NearbyBusSummary[]; stale: boolean; counts: NearbyFilterCounts }
  | { ok: false; error: string; egressBlocked: boolean }
> {
  const res = await getLiveTransitSnapshot();
  if (!res.ok) {
    return { ok: false, error: res.error, egressBlocked: res.egressBlocked };
  }

  const {
    lat,
    lon,
    radiusKm,
    limit,
    serviceType,
    includeOutOfService = false,
    includeUnverified = false,
  } = params;
  const snapshot = res.snapshot;
  const withinRadius: { bus: BusTelemetry; distToUserKm: number }[] = [];

  const sourcePool = includeUnverified
    ? [...snapshot.buses, ...snapshot.unverifiedBuses]
    : snapshot.buses;

  for (const bus of sourcePool) {
    const cat = bus.verificationCategory;
    if (
      !includeOutOfService &&
      (cat === "out_of_service" || bus.isOutOfService || bus.serviceStatus === "not_in_service")
    ) {
      continue;
    }
    if (
      !includeUnverified &&
      (cat === "moving_gps_only" ||
        cat === "unknown_identity" ||
        cat === "unverified" ||
        cat === "parked")
    ) {
      continue;
    }
    const distToUserKm = Number(haversineKm(lat, lon, bus.lat, bus.lng).toFixed(2));
    // Pushpak airport service is queried city-wide; other routes respect radiusKm
    if (serviceType !== "pushpak" && distToUserKm > radiusKm) {
      continue;
    }
    withinRadius.push({ bus, distToUserKm });
  }

  const matched: BusTelemetry[] = [];
  for (const { bus, distToUserKm } of withinRadius) {
    if (serviceType) {
      const busSvc = bus.serviceType;
      if (serviceType === "ordinary") {
        // Never drop buses with unknown/missing serviceType from ordinary/city
        if (busSvc && busSvc !== "ordinary") continue;
      } else if (busSvc !== serviceType) {
        continue;
      }
    }

    const etaToUser = resolveNearbyBusEtaMinutes(bus);

    matched.push({
      ...bus,
      distanceKm: distToUserKm,
      etaMinutes: etaToUser,
      stale: snapshot.stale,
    });
  }

  const categoryRank = (b: BusTelemetry): number => {
    switch (b.verificationCategory) {
      case "scheduled_in_service":
        return 0;
      case "moving_gps_only":
        return 1;
      case "unknown_identity":
        return 2;
      case "unverified":
        return 3;
      case "parked":
        return 4;
      case "out_of_service":
        return 5;
      default:
        return b.isOutOfService ? 5 : 1;
    }
  };

  matched.sort((a, b) => {
    const rDiff = categoryRank(a) - categoryRank(b);
    if (rDiff !== 0) return rDiff;
    return (
      a.distanceKm - b.distanceKm ||
      compareNullableEta(a.etaMinutes, b.etaMinutes)
    );
  });

  const finalBuses = matched
    .slice(0, Math.max(1, limit))
    .map(toNearbyBusSummary);
  const counts: NearbyFilterCounts = {
    rawFeed: snapshot.rawVehicleCount,
    afterHyderabad: snapshot.hyderabadVehicleCount,
    scheduledInService: snapshot.categoryCounts.scheduledInService,
    movingGpsOnly: snapshot.categoryCounts.movingGpsOnly,
    parked: snapshot.categoryCounts.parked,
    unknownIdentity: snapshot.categoryCounts.unknownIdentity,
    unverified: snapshot.categoryCounts.unverified,
    outOfService: snapshot.categoryCounts.outOfService,
    hysteresisRetained: snapshot.hysteresisRetainedCount,
    afterRadius: withinRadius.length,
    afterServiceType: matched.length,
    finalResponse: finalBuses.length,
  };

  console.info("[API /v1/buses/nearby] Filter pipeline counts", {
    lat,
    lon,
    radiusKm,
    limit,
    serviceType: serviceType ?? "all",
    includeOutOfService,
    includeUnverified,
    ...counts,
  });

  return {
    ok: true,
    buses: finalBuses,
    stale: snapshot.stale,
    counts,
  };
}

export async function queryBusById(busId: string): Promise<
  | { ok: true; bus: BusTelemetry | null; stale: boolean }
  | { ok: false; error: string }
> {
  const res = await getLiveTransitSnapshot();
  if (!res.ok) {
    return { ok: false, error: res.error };
  }
  const snap = res.snapshot;
  const lower = busId.trim().toLowerCase();

  const exact =
    snap.busesById.get(busId) ??
    snap.buses.find(
      (b) =>
        b.id.toLowerCase() === lower ||
        b.routeNumber.toLowerCase() === lower ||
        (b.tripId && b.tripId.toLowerCase() === lower)
    ) ??
    snap.unverifiedBuses.find(
      (b) =>
        b.id.toLowerCase() === lower ||
        b.routeNumber.toLowerCase() === lower ||
        (b.tripId && b.tripId.toLowerCase() === lower)
    ) ??
    null;

  const target = exact ?? getRecentlySeenBus(busId);
  if (target) {
    let hydrated = target;
    if (
      !target.projectionSuppressed &&
      target.directionStatus !== "suppressed" &&
      target.routePath.length === 0 &&
      target.tripId &&
      target.tripMatchMethod !== "unmatched"
    ) {
      const gtfs = await waitForGtfsStatic(4000);
      if (gtfs) {
        const tripGeo = resolveTripShapeAndStops(gtfs, target.tripId);
        if (tripGeo) {
          const lazyStops: BusStop[] = [];
          for (const entry of tripGeo.stops) {
            const st = gtfs.stops.get(entry.stopId);
            if (st) {
              lazyStops.push({ id: st.id, name: st.name, lat: st.lat, lng: st.lng });
            }
          }
          const lazyPath =
            tripGeo.shape && tripGeo.shape.length >= 2 ? tripGeo.shape : [];
          hydrated = {
            ...target,
            routePath: lazyPath,
            stops: lazyStops.length > 0 ? lazyStops : target.stops,
            shapeId: tripGeo.shapeId ?? target.shapeId,
            hasShape: lazyPath.length >= 2 && (tripGeo.shapeId ?? target.shapeId) !== null,
          };
        }
      }
    }
    return {
      ok: true,
      bus: { ...hydrated, stale: snap.stale },
      stale: snap.stale,
    };
  }

  return { ok: true, bus: null, stale: snap.stale };
}

export async function queryBusStopsTimeline(busId: string): Promise<
  | { ok: true; timeline: BusStopsTimelineResponse | null; stale: boolean }
  | { ok: false; error: string }
> {
  const [feedRes, gtfs] = await Promise.all([
    getLiveTransitSnapshot(),
    waitForGtfsStatic(8000),
  ]);

  if (!feedRes.ok) {
    return { ok: false, error: feedRes.error };
  }

  const snap: LiveFeedSnapshot = feedRes.snapshot;
  const lower = busId.trim().toLowerCase();
  const liveBus =
    snap.busesById.get(busId) ??
    snap.buses.find(
      (b) =>
        b.id.toLowerCase() === lower ||
        b.routeNumber.toLowerCase() === lower ||
        (b.tripId && b.tripId.toLowerCase() === lower)
    ) ??
    snap.unverifiedBuses.find(
      (b) =>
        b.id.toLowerCase() === lower ||
        b.routeNumber.toLowerCase() === lower ||
        (b.tripId && b.tripId.toLowerCase() === lower)
    ) ??
    null;

  const bus = liveBus ?? getRecentlySeenBus(busId);
  if (!bus) {
    return { ok: true, timeline: null, stale: snap.stale };
  }

  const nowUnix = Math.floor(Date.now() / 1000);
  const ageSec =
    typeof bus.gpsUpdatedAt === "number"
      ? Math.max(0, nowUnix - bus.gpsUpdatedAt)
      : bus.gpsAgeSeconds ?? null;

  const liveThresholdSec = bus.liveThresholdSec ?? MIN_LIVE_THRESHOLD_SEC;
  const isOutOfService =
    Boolean(bus.isOutOfService) || bus.serviceStatus === "not_in_service";
  const isParked =
    Boolean(bus.isParked) || bus.serviceStatus === "parked";
  const isSignalLost =
    !isOutOfService &&
    (bus.serviceStatus === "signal_lost" ||
      !liveBus ||
      (ageSec !== null && ageSec >= liveThresholdSec));
  const isBusStopped = isParked || bus.speedKmh < MOVING_MIN_SPEED_KMH;
  const tripMatchMethod = bus.tripMatchMethod ?? "unmatched";
  const isUnverifiedVehicle =
    bus.verificationCategory === "unknown_identity" ||
    bus.verificationCategory === "moving_gps_only" ||
    bus.verificationCategory === "unverified";
  const isMatchedTrip = !isUnverifiedVehicle && tripMatchMethod !== "unmatched";

  const isProjectionSuppressed = Boolean(
    bus.projectionSuppressed || bus.directionStatus === "suppressed"
  );

  const tripUpdate =
    !isProjectionSuppressed &&
    bus.tripId &&
    isMatchedTrip &&
    !isOutOfService &&
    !isSignalLost
      ? snap.tripUpdates.get(bus.tripId)
      : undefined;
  const routeId =
    bus.routeId ?? (bus.tripId && gtfs && isMatchedTrip ? gtfs.trips.get(bus.tripId)?.routeId : null);
  let canonicalStops: CanonicalStopEntry[] | undefined;
  let resolvedShapePath: LatLng[] | undefined;

  if (isProjectionSuppressed) {
    // Direction check suppressed projection: do not project onto any shape or stop list
    canonicalStops = [];
    resolvedShapePath = undefined;
  } else if (
    isMatchedTrip &&
    bus.directionStatus === "switched" &&
    bus.shapeId &&
    gtfs
  ) {
    // Honor switched sibling direction shape & stop order consistently across timeline and map
    const switchedGeo = resolveShapeAndStopsById(
      gtfs,
      routeId,
      bus.shapeId,
      bus.directionId ?? null
    );
    if (switchedGeo) {
      canonicalStops = switchedGeo.stops;
      if (switchedGeo.shape.length >= 2) {
        resolvedShapePath = switchedGeo.shape;
      }
    }
  } else if (isMatchedTrip && bus.tripId && gtfs) {
    const tripGeo = resolveTripShapeAndStops(gtfs, bus.tripId);
    if (tripGeo) {
      canonicalStops = tripGeo.stops;
      if (tripGeo.shape && tripGeo.shape.length >= 2) {
        resolvedShapePath = tripGeo.shape;
      }
    }
  } else if (!isUnverifiedVehicle && routeId && gtfs) {
    const candidates = getDirectionCandidatesForRoute(gtfs, routeId, true);
    const inferred = inferDirectionFromPings(
      bus.diagnostics?.lastPings ?? [],
      candidates
    );
    if (inferred) {
      canonicalStops = inferred.stops;
      resolvedShapePath = inferred.shape;
    }
  }

  // Compute exact effective first stop seconds via matchStaticTrip (respects >= 24:00:00 and repeating trips)
  // Always compute for exact-matched trips (including past freshness window) so timetable times can be
  // shown clearly labelled "Scheduled · not live GPS". Never compute for unverified buses.
  let tripStartSec: number | null = null;
  if (isMatchedTrip && bus.tripId && gtfs) {
    const stTrip = gtfs.trips.get(bus.tripId);
    const stWin = gtfs.tripWindows.get(bus.tripId);
    const stFreqs = gtfs.tripFrequencies.get(bus.tripId);
    if (stTrip) {
      const m = matchStaticTrip({
        rtTripId: bus.tripId,
        rtRouteId: bus.routeId,
        rtStartDate: bus.diagnostics?.startDate,
        rtStartTime: bus.diagnostics?.startTime,
        staticTrip: {
          tripId: bus.tripId,
          routeId: stTrip.routeId,
          firstSec: stWin ? stWin[0] : null,
          lastSec: stWin ? stWin[1] : null,
          frequencies: stFreqs,
        },
        nowUnix,
      });
      tripStartSec = m.matched ? m.effectiveFirstSec : null;
    }
  }

  interface WorkingStop {
    id: string;
    name: string;
    lat: number;
    lng: number;
    seq: number;
    offsetSec: number | null;
    shapeDistTraveled: number | null;
  }

  const workingStops: WorkingStop[] = [];
  let source: BusStopsTimelineResponse["source"] = "synthesized";

  if (!isProjectionSuppressed && canonicalStops && gtfs && canonicalStops.length > 0) {
    source = tripUpdate ? "trip_updates" : "gtfs_stop_times";
    for (const entry of canonicalStops) {
      const st = gtfs.stops.get(entry.stopId);
      if (!st) continue;
      workingStops.push({
        id: st.id,
        name: st.name,
        lat: st.lat,
        lng: st.lng,
        seq: entry.seq,
        offsetSec: entry.offsetSec,
        shapeDistTraveled: entry.shapeDistTraveled,
      });
    }
  } else if (!isProjectionSuppressed && bus.stops.length > 0) {
    source = tripUpdate ? "trip_updates" : "synthesized";
    for (let i = 0; i < bus.stops.length; i++) {
      const s = bus.stops[i];
      workingStops.push({
        id: s.id,
        name: s.name,
        lat: s.lat,
        lng: s.lng,
        seq: i + 1,
        offsetSec: null,
        shapeDistTraveled: null,
      });
    }
  }

  // Project bus position strictly onto the bus's validated trip/direction shape.
  // If no valid shape exists or projection was suppressed, do not project.
  const effectiveShape = isProjectionSuppressed
    ? undefined
    : resolvedShapePath && resolvedShapePath.length >= 2
      ? resolvedShapePath
      : bus.routePath && bus.routePath.length >= 2
        ? bus.routePath
        : undefined;
  const projection = effectiveShape
    ? findNextStopIndexOnShape({
        busPos: { lat: bus.lat, lng: bus.lng },
        stops: workingStops,
        shape: effectiveShape,
      })
    : { currentStopIndex: 0, busAlongMeters: null, stopAlongMeters: [] };
  const hasShapeProjection = !isProjectionSuppressed && projection.busAlongMeters !== null;
  const currentStopIndex = projection.currentStopIndex;

  const allowScheduledTimes = isMatchedTrip;
  const allowEtas =
    hasShapeProjection &&
    !isUnverifiedVehicle &&
    !isOutOfService &&
    !isSignalLost &&
    !isParked &&
    bus.speedKmh >= MOVING_MIN_SPEED_KMH;

  // Build cumulative distances along the trip shape for accurate stop-to-stop ETAs
  const items: BusStopTimelineItem[] = [];
  let cumulativeKm = 0;

  for (let i = 0; i < workingStops.length; i++) {
    const st = workingStops[i];
    const status: BusStopTimelineItem["status"] =
      !hasShapeProjection
        ? "upcoming"
        : i < currentStopIndex
          ? "passed"
          : i === currentStopIndex
            ? "current"
            : "upcoming";

    if (
      hasShapeProjection &&
      projection.busAlongMeters !== null &&
      typeof projection.stopAlongMeters[i] === "number"
    ) {
      cumulativeKm = Math.max(
        0,
        (projection.stopAlongMeters[i] - projection.busAlongMeters) / 1000
      );
    } else if (status === "current") {
      cumulativeKm = haversineKm(bus.lat, bus.lng, st.lat, st.lng);
    } else if (status === "upcoming" && i > 0) {
      const prev = workingStops[i - 1];
      cumulativeKm += haversineKm(prev.lat, prev.lng, st.lat, st.lng);
    }

    const scheduledTime =
      allowScheduledTimes && tripStartSec !== null && st.offsetSec !== null
        ? formatGtfsIst12h(tripStartSec + st.offsetSec)
        : null;

    const stu = allowEtas
      ? tripUpdate?.stopUpdatesByStopId.get(st.id) ??
        tripUpdate?.stopUpdatesBySeq.get(st.seq)
      : undefined;
    const tuArrivalUnix = stu?.arrivalUnix ?? stu?.departureUnix ?? null;

    let etaMinutes: number | null;
    let predictedArrivalTime: string | null = null;
    let isRealtimePrediction = false;

    if (!allowEtas) {
      etaMinutes = null;
      predictedArrivalTime = null;
    } else if (status === "passed") {
      etaMinutes = 0;
      predictedArrivalTime = scheduledTime;
    } else {
      etaMinutes = computeEtaMinutes({
        distanceKm: cumulativeKm,
        speedKmh: bus.speedKmh,
        tripUpdateArrivalUnix: tuArrivalUnix,
        nowUnix,
      });
      if (tuArrivalUnix !== null && etaMinutes !== null) {
        predictedArrivalTime = formatUnixToIst12h(tuArrivalUnix);
        isRealtimePrediction = true;
      } else if (etaMinutes !== null) {
        predictedArrivalTime = formatUnixToIst12h(nowUnix + etaMinutes * 60);
      } else {
        predictedArrivalTime = null;
      }
    }

    items.push({
      id: st.id,
      name: st.name,
      lat: st.lat,
      lng: st.lng,
      sequence: st.seq,
      status,
      distanceKm: status === "passed" ? 0 : Number(cumulativeKm.toFixed(2)),
      etaMinutes,
      scheduledTime,
      predictedArrivalTime,
      isRealtimePrediction,
    });
  }

  const serviceStatus = isOutOfService
    ? "not_in_service"
    : isSignalLost
      ? "signal_lost"
      : isParked
        ? "parked"
        : "live";

  const timelineStatus: BusStopsTimelineResponse["status"] = isOutOfService
    ? "not_in_service"
    : isSignalLost
      ? "signal_lost"
      : isParked
        ? "parked"
        : isBusStopped
          ? "stopped"
          : "live";

  const statusMessage = isOutOfService
    ? NOT_IN_SERVICE_NOTE
    : isSignalLost
      ? "Signal lost"
      : isParked
        ? PARKED_NOTE
        : null;

  const sanitizedDelayMins =
    !isOutOfService && isMatchedTrip && typeof bus.actualDelayMins === "number"
      ? bus.actualDelayMins
      : null;

  return {
    ok: true,
    stale: snap.stale,
    timeline: {
      busId: bus.id,
      routeNumber: bus.routeNumber,
      routeName: bus.routeName,
      tripId: bus.tripId ?? null,
      source,
      status: timelineStatus,
      serviceStatus,
      tripMatchMethod,
      statusMessage,
      gpsAgeSeconds: ageSec,
      isBusStopped,
      isParked,
      isOutOfService,
      currentStopIndex,
      progressRatio:
        items.length > 1
          ? Number((currentStopIndex / (items.length - 1)).toFixed(3))
          : 0,
      mlPredictedDelayMins: sanitizedDelayMins ?? 0,
      actualDelayMins: sanitizedDelayMins,
      stops: items,
      stale: snap.stale,
    },
  };
}

function resolveGtfsRoute(
  gtfs: GtfsStaticData,
  routeIdOrNumber: string
): GtfsRoute | null {
  const clean = routeIdOrNumber.trim();
  const direct = gtfs.routes.get(clean);
  if (direct) return direct;

  const norm = normalizeText(clean);
  const byShort = gtfs.routeIdsByShortName.get(norm);
  if (byShort && byShort.length > 0) {
    // Prefer route with prebuilt direction/stop data
    for (const rid of byShort) {
      if (gtfs.hasRouteData(rid)) {
        return gtfs.routes.get(rid) ?? null;
      }
    }
    return gtfs.routes.get(byShort[0]) ?? null;
  }

  for (const route of gtfs.routes.values()) {
    if (normalizeText(route.shortName) === norm) {
      return route;
    }
  }
  return null;
}

function buildScheduledRouteInfo(
  gtfs: GtfsStaticData,
  route: GtfsRoute,
  stopName?: string | null
): ScheduledRouteInfo {
  const departures = gtfs.routeDepartures.get(route.routeId) ?? [];
  const nowIstSec = getIstSecondsOfDay();
  const upcoming = departures.filter((sec) => sec >= nowIstSec);
  const firstBusTime = departures.length > 0 ? formatIstSecondsTo12h(departures[0]) : null;
  const lastBusTime =
    departures.length > 0 ? formatIstSecondsTo12h(departures[departures.length - 1]) : null;
  const nextDep = upcoming.length > 0 ? formatIstSecondsTo12h(upcoming[0]) : null;
  const endedToday = departures.length > 0 && upcoming.length === 0;

  return {
    routeId: route.routeId,
    routeNumber: route.shortName,
    routeName: route.longName,
    origin: route.origin,
    destination: route.destination,
    stopName: stopName ?? null,
    serviceStatus: endedToday ? "service_ended_today" : "no_live_bus_now",
    statusMessage: endedToday
      ? `Service ended for today${firstBusTime ? ` · First bus tomorrow ${firstBusTime}` : ""}`
      : nextDep
        ? `No live bus right now · Next scheduled ${nextDep}`
        : "No live bus right now",
    nextBusLabel: nextDep
      ? `Next bus ${nextDep}`
      : firstBusTime
        ? `First bus ${firstBusTime}`
        : "Check timetable",
    nextDepartureTime: nextDep,
    firstBusTime,
    lastBusTime,
    firstBusTomorrow: endedToday ? firstBusTime : null,
    totalDailyTrips: departures.length,
  };
}

export async function queryRouteSchedule(
  routeIdOrNumber: string
): Promise<RouteScheduleResponse | null> {
  const gtfs = await waitForGtfsStatic(10_000);
  if (!gtfs) return null;

  const route = resolveGtfsRoute(gtfs, routeIdOrNumber);
  if (!route) return null;

  const bundle = gtfs.getRouteBundle(route.routeId);
  const dirData =
    bundle?.directions.get(0) ?? bundle?.directions.get(1) ?? null;
  const canonical = dirData?.stops ?? [];
  const stops: BusStop[] = [];
  for (const entry of canonical) {
    const st = gtfs.stops.get(entry.stopId);
    if (!st) continue;
    stops.push({
      id: st.id,
      name: st.name,
      lat: st.lat,
      lng: st.lng,
      etaMinutes: Math.round(entry.offsetSec / 60),
    });
  }

  // Never connect stops with straight lines when no valid GTFS shape exists
  const shape = dirData?.shape ?? null;
  const path: LatLng[] = shape && shape.length >= 2 ? shape : [];

  const departures = gtfs.routeDepartures.get(route.routeId) ?? [];
  const nowIstSec = getIstSecondsOfDay();
  const upcoming = departures
    .filter((sec) => sec >= nowIstSec)
    .slice(0, 8)
    .map(formatIstSecondsTo12h);

  return {
    routeId: route.routeId,
    routeNumber: route.shortName,
    routeName: route.longName,
    origin: route.origin || (stops[0]?.name ?? ""),
    destination: route.destination || (stops[stops.length - 1]?.name ?? ""),
    stops,
    path,
    upcomingDeparturesIST: upcoming,
    firstBusTime: departures.length > 0 ? formatIstSecondsTo12h(departures[0]) : null,
    lastBusTime:
      departures.length > 0
        ? formatIstSecondsTo12h(departures[departures.length - 1])
        : null,
    status: "scheduled",
  };
}

function stopToSuggestion(
  gtfs: GtfsStaticData,
  stop: GtfsStop,
  distanceKm: number | null = null
): StopSuggestion {
  const routeIds = gtfs.stopToRoutes.get(stop.id) ?? [];
  const routeNames: string[] = [];
  const seen = new Set<string>();
  for (const rid of routeIds) {
    const shortName = gtfs.routes.get(rid)?.shortName;
    if (shortName && !seen.has(shortName)) {
      seen.add(shortName);
      routeNames.push(shortName);
      if (routeNames.length >= 6) break;
    }
  }
  return {
    id: stop.id,
    name: stop.name,
    lat: stop.lat,
    lng: stop.lng,
    area: "Hyderabad",
    routes: routeNames,
    distanceKm,
  };
}

export async function queryNearbyStops(params: {
  lat: number;
  lon: number;
  radiusM: number;
  limit: number;
}): Promise<StopSuggestion[]> {
  const gtfs = await waitForGtfsStatic(8000);
  if (!gtfs) return [];

  const radiusKm = Math.max(0.1, params.radiusM / 1000);
  const scored: { stop: GtfsStop; distKm: number }[] = [];

  for (const stop of gtfs.hyderabadStops) {
    const d = haversineKm(params.lat, params.lon, stop.lat, stop.lng);
    if (d <= radiusKm) {
      scored.push({ stop, distKm: d });
    }
  }

  scored.sort((a, b) => a.distKm - b.distKm);
  return scored
    .slice(0, params.limit)
    .map((s) => stopToSuggestion(gtfs, s.stop, Number(s.distKm.toFixed(2))));
}

function normalizePlannerAlias(norm: string): string {
  return norm
    .replace(/\bnadargul\b/g, "nadergul")
    .replace(/\bsecunderbad\b/g, "secunderabad");
}

function scoreStopNameMatch(stopNormName: string, qNorm: string): number {
  const stopAlias = normalizePlannerAlias(stopNormName);
  const qAlias = normalizePlannerAlias(qNorm);
  if (stopNormName === qNorm || stopAlias === qAlias) return 100;
  if (stopNormName.startsWith(qNorm) || stopAlias.startsWith(qAlias)) return 80;
  if (stopNormName.includes(qNorm) || stopAlias.includes(qAlias)) return 50;
  return 0;
}

export async function querySearchStops(params: {
  q: string;
  limit: number;
  lat?: number;
  lon?: number;
}): Promise<StopSuggestion[]> {
  const gtfs = await waitForGtfsStatic(8000);
  if (!gtfs) return [];

  const qNorm = normalizeText(params.q);
  if (!qNorm) return [];

  const scored: { stop: GtfsStop; score: number; distKm: number | null }[] = [];
  const seenNames = new Set<string>();

  for (const stop of gtfs.hyderabadStops) {
    let score = scoreStopNameMatch(stop.normName, qNorm);
    if (score === 0) continue;

    if (seenNames.has(stop.normName)) continue;
    seenNames.add(stop.normName);

    const routeCount = gtfs.stopToRoutes.get(stop.id)?.length ?? 0;
    score += Math.min(20, routeCount);

    const distKm =
      typeof params.lat === "number" && typeof params.lon === "number"
        ? Number(haversineKm(params.lat, params.lon, stop.lat, stop.lng).toFixed(2))
        : null;

    scored.push({ stop, score, distKm });
  }

  scored.sort((a, b) => b.score - a.score || (a.distKm ?? 99) - (b.distKm ?? 99));
  return scored
    .slice(0, params.limit)
    .map((item) => stopToSuggestion(gtfs, item.stop, item.distKm));
}

export async function querySearchTransit(
  q: string,
  limit = 8
): Promise<SearchSuggestionsResponse & { stale?: boolean }> {
  const trimmed = q.trim();
  if (!trimmed) {
    return {
      buses: [],
      stops: [],
      liveBuses: [],
      scheduledRoutes: [],
      serviceStatus: "live",
    };
  }

  const [feedRes, gtfs] = await Promise.all([
    getLiveTransitSnapshot(),
    waitForGtfsStatic(8000),
  ]);

  const liveFleet = feedRes.ok
    ? feedRes.snapshot.buses.filter(
        (b) => !b.isOutOfService && b.serviceStatus !== "not_in_service"
      )
    : [];
  const stale = feedRes.ok ? feedRes.snapshot.stale : false;

  const matchedBuses = liveFleet
    .filter(
      (b) =>
        matchesQuery(b.routeNumber, trimmed) ||
        matchesQuery(b.routeName, trimmed) ||
        matchesQuery(b.origin, trimmed) ||
        matchesQuery(b.destination, trimmed) ||
        matchesQuery(b.nextStop, trimmed) ||
        b.stops.some((s) => matchesQuery(s.name, trimmed))
    )
    .sort((a, b) => compareNullableEta(a.etaMinutes, b.etaMinutes))
    .slice(0, limit);

  const stops = await querySearchStops({ q: trimmed, limit });

  const scheduledRoutes: ScheduledRouteInfo[] = [];
  if (gtfs) {
    const addedRouteNums = new Set<string>();
    // Match by route number / name
    for (const route of gtfs.routes.values()) {
      if (
        matchesQuery(route.shortName, trimmed) ||
        matchesQuery(route.longName, trimmed)
      ) {
        if (!addedRouteNums.has(route.shortName)) {
          addedRouteNums.add(route.shortName);
          scheduledRoutes.push(buildScheduledRouteInfo(gtfs, route));
          if (scheduledRoutes.length >= limit) break;
        }
      }
    }

    // Also include routes serving matched stops
    if (scheduledRoutes.length < limit && stops.length > 0) {
      for (const st of stops.slice(0, 3)) {
        const rids = gtfs.stopToRoutes.get(st.id) ?? [];
        for (const rid of rids) {
          const route = gtfs.routes.get(rid);
          if (!route || addedRouteNums.has(route.shortName)) continue;
          addedRouteNums.add(route.shortName);
          scheduledRoutes.push(buildScheduledRouteInfo(gtfs, route, st.name));
          if (scheduledRoutes.length >= limit) break;
        }
        if (scheduledRoutes.length >= limit) break;
      }
    }
  }

  const serviceStatus =
    matchedBuses.length > 0
      ? "live"
      : scheduledRoutes.some((r) => r.serviceStatus === "service_ended_today")
        ? "service_ended_today"
        : "no_live_bus_now";

  const statusMessage =
    matchedBuses.length > 0
      ? null
      : scheduledRoutes[0]?.statusMessage ?? "No live buses right now";

  return {
    buses: matchedBuses,
    stops,
    liveBuses: matchedBuses,
    scheduledRoutes,
    serviceStatus,
    statusMessage,
    nextBusLabel: scheduledRoutes[0]?.nextBusLabel ?? null,
    stale,
  };
}

function resolvePlannerEndpointStops(
  gtfs: GtfsStaticData,
  query: string,
  lat?: number,
  lon?: number
): { anchor: StopSuggestion | null; stops: GtfsStop[]; suggestions: StopSuggestion[] } {
  const qNorm = normalizeText(query);
  if (!qNorm) return { anchor: null, stops: [], suggestions: [] };

  const scored: Array<{ stop: GtfsStop; score: number; routeCount: number; distKm: number }> = [];
  for (const stop of gtfs.stops.values()) {
    const baseScore = scoreStopNameMatch(stop.normName, qNorm);
    if (baseScore === 0) continue;
    const routeCount = gtfs.stopToRoutes.get(stop.id)?.length ?? 0;
    if (routeCount === 0) continue;
    const distKm =
      typeof lat === "number" && typeof lon === "number"
        ? haversineKm(lat, lon, stop.lat, stop.lng)
        : 0;
    scored.push({
      stop,
      score: baseScore + Math.min(20, routeCount),
      routeCount,
      distKm,
    });
  }

  if (scored.length === 0) return { anchor: null, stops: [], suggestions: [] };

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.distKm - b.distKm ||
      b.routeCount - a.routeCount
  );

  // Pick anchor from Hyderabad stops first if available
  const hyderabadSet = new Set(gtfs.hyderabadStops.map((s) => s.id));
  const anchorItem =
    scored.find((x) => hyderabadSet.has(x.stop.id)) ?? scored[0];
  const anchor = stopToSuggestion(
    gtfs,
    anchorItem.stop,
    typeof lat === "number" && typeof lon === "number"
      ? Number(anchorItem.distKm.toFixed(2))
      : null
  );

  // Gather same-hub/opposite-carriageway stops matching the query within 2.5 km of the anchor
  const selected: GtfsStop[] = [anchorItem.stop];
  const seenIds = new Set<string>([anchorItem.stop.id]);
  const hasPrefixMatch = scored.some((x) => x.score >= 80);

  for (const item of scored) {
    if (seenIds.has(item.stop.id)) continue;
    if (hasPrefixMatch && item.score < 80) continue;
    const distFromAnchorKm = haversineKm(
      anchorItem.stop.lat,
      anchorItem.stop.lng,
      item.stop.lat,
      item.stop.lng
    );
    if (distFromAnchorKm <= 2.5) {
      selected.push(item.stop);
      seenIds.add(item.stop.id);
      if (selected.length >= 6) break;
    }
  }

  return {
    anchor,
    stops: selected,
    suggestions: selected.map((s) => stopToSuggestion(gtfs, s, null)),
  };
}

function nextScheduledDepartureAfter(
  deps: number[],
  boardOffsetSec: number,
  minDepSec: number
): number | null {
  for (let i = 0; i < deps.length; i++) {
    const depSec = deps[i] + boardOffsetSec;
    if (depSec >= minDepSec) return depSec;
  }
  return null;
}

function computeSegmentRideSec(
  stops: CanonicalStopEntry[],
  boardIdx: number,
  alightIdx: number
): number {
  const diff = (stops[alightIdx]?.offsetSec ?? 0) - (stops[boardIdx]?.offsetSec ?? 0);
  if (diff >= 60) return diff;
  return Math.max(120, (alightIdx - boardIdx) * 120);
}

interface LegTimingResolution {
  depSec: number;
  arrSec: number;
  rideSec: number;
  rideMins: number;
  waitMins: number;
  source: "live" | "scheduled";
  busId: string | null;
}

function resolveLegTiming(params: {
  gtfs: GtfsStaticData;
  route: GtfsRoute;
  dirData: RouteDirectionData;
  boardIdx: number;
  alightIdx: number;
  minDepSec: number;
  nowIstSec: number;
  liveBusesByRoute: Map<string, BusTelemetry[]>;
  allowLive: boolean;
}): LegTimingResolution | null {
  const {
    gtfs,
    route,
    dirData,
    boardIdx,
    alightIdx,
    minDepSec,
    nowIstSec,
    liveBusesByRoute,
    allowLive,
  } = params;

  const canonical = dirData.stops;
  const boardEntry = canonical[boardIdx];
  const alightEntry = canonical[alightIdx];
  if (!boardEntry || !alightEntry) return null;

  const rideSec = computeSegmentRideSec(canonical, boardIdx, alightIdx);
  const rideMins = Math.max(1, Math.round(rideSec / 60));

  const deps = getRouteDirectionDepartures(
    gtfs,
    route.routeId,
    dirData.directionId
  );
  const scheduledDep = nextScheduledDepartureAfter(
    deps,
    boardEntry.offsetSec,
    minDepSec
  );

  let depSec: number | null = scheduledDep;
  let source: "live" | "scheduled" = "scheduled";
  let busId: string | null = null;

  if (allowLive) {
    const candidates = liveBusesByRoute.get(route.routeId) ?? [];
    const boardStop = gtfs.stops.get(boardEntry.stopId);
    let bestLiveDep: number | null = null;
    let bestBusId: string | null = null;

    if (boardStop) {
      for (const bus of candidates) {
        if (
          bus.projectionSuppressed ||
          bus.directionStatus === "suppressed" ||
          bus.verificationCategory !== "scheduled_in_service"
        ) {
          continue;
        }
        // Check directional stop order on live bus
        const bIdx = bus.stops.findIndex((s) => s.id === boardEntry.stopId);
        if (bIdx < 0) continue;
        const aIdx = bus.stops.findIndex(
          (s, idx) => idx > bIdx && s.id === alightEntry.stopId
        );
        if (aIdx <= bIdx) continue;

        // Ensure bus hasn't passed boardStop yet
        const currentIdx = bus.nextStop
          ? bus.stops.findIndex(
              (s) => normalizeText(s.name) === normalizeText(bus.nextStop)
            )
          : 0;
        if (currentIdx > bIdx) continue;

        const distKm = haversineKm(bus.lat, bus.lng, boardStop.lat, boardStop.lng);
        const speed = bus.speedKmh >= 8 ? bus.speedKmh : 20;
        const etaMins = Math.max(1, Math.round(((distKm * 1.2) / speed) * 60));
        const liveDep = nowIstSec + etaMins * 60;
        if (
          liveDep >= minDepSec &&
          (bestLiveDep === null || liveDep < bestLiveDep)
        ) {
          bestLiveDep = liveDep;
          bestBusId = bus.id;
        }
      }
    }

    if (
      bestLiveDep !== null &&
      bestBusId &&
      (scheduledDep === null || bestLiveDep <= scheduledDep + 900)
    ) {
      depSec = bestLiveDep;
      source = "live";
      busId = bestBusId;
    }
  }

  if (depSec === null) return null;

  return {
    depSec,
    arrSec: depSec + rideSec,
    rideSec,
    rideMins,
    waitMins: Math.max(0, Math.round((depSec - minDepSec) / 60)),
    source,
    busId,
  };
}

function buildMaterializedJourneyLeg(params: {
  gtfs: GtfsStaticData;
  legIndex: number;
  route: GtfsRoute;
  dirData: RouteDirectionData;
  boardIdx: number;
  alightIdx: number;
  timing: LegTimingResolution;
  nowIstSec: number;
  walkBeforeMins: number;
  walkAfterMins: number;
  metricsCache: Map<string, PolylineMetrics | null>;
}): JourneyLeg | null {
  const {
    gtfs,
    legIndex,
    route,
    dirData,
    boardIdx,
    alightIdx,
    timing,
    nowIstSec,
    walkBeforeMins,
    walkAfterMins,
    metricsCache,
  } = params;

  const boardStop = gtfs.stops.get(dirData.stops[boardIdx].stopId);
  const alightStop = gtfs.stops.get(dirData.stops[alightIdx].stopId);
  if (!boardStop || !alightStop) return null;

  const segStops: BusStop[] = [];
  const baseOffset = dirData.stops[boardIdx].offsetSec;
  for (let i = boardIdx; i <= alightIdx; i++) {
    const entry = dirData.stops[i];
    const st = gtfs.stops.get(entry.stopId);
    if (!st) continue;
    const off = Math.max(0, entry.offsetSec - baseOffset);
    segStops.push({
      id: st.id,
      name: st.name,
      lat: st.lat,
      lng: st.lng,
      etaMinutes: Math.max(0, Math.round((timing.depSec + off - nowIstSec) / 60)),
    });
  }

  // Slice validated direction GTFS shape between boardStop and alightStop;
  // never synthesize straight lines when shape is missing.
  let legPath: LatLng[] = [];
  if (dirData.shape && dirData.shape.length >= 2) {
    const cacheKey = `${route.routeId}:${dirData.directionId}`;
    let metrics = metricsCache.get(cacheKey);
    if (metrics === undefined) {
      metrics = buildPolylineMetrics(dirData.shape);
      metricsCache.set(cacheKey, metrics);
    }
    if (metrics) {
      const sliced = extractRouteTrailSubpath(
        [
          { lat: boardStop.lat, lng: boardStop.lng },
          { lat: alightStop.lat, lng: alightStop.lng },
        ],
        metrics
      );
      if (sliced && sliced.length >= 2) {
        legPath = sliced;
      }
    }
  }

  return {
    legIndex,
    routeId: route.routeId,
    routeNumber: route.shortName,
    routeName: route.longName,
    busId: timing.busId,
    source: timing.source,
    boardStopId: boardStop.id,
    boardStopName: boardStop.name,
    boardLat: boardStop.lat,
    boardLng: boardStop.lng,
    alightStopId: alightStop.id,
    alightStopName: alightStop.name,
    alightLat: alightStop.lat,
    alightLng: alightStop.lng,
    stopCount: Math.max(1, alightIdx - boardIdx),
    boardTimeIST: formatIstSecondsTo12h(timing.depSec),
    arriveTimeIST: formatIstSecondsTo12h(timing.arrSec),
    waitMins: timing.waitMins,
    rideMins: timing.rideMins,
    walkBeforeMins,
    walkAfterMins,
    path: legPath,
    stops: segStops,
  };
}

function toTripPlanLegSummary(
  leg: JourneyLeg,
  liveMap: Map<string, BusTelemetry>
): TripPlanBusResult {
  const live = leg.busId ? liveMap.get(leg.busId) : undefined;
  return {
    busId: leg.busId ?? `sched-${leg.routeId}-${leg.boardStopId}`,
    routeNumber: leg.routeNumber,
    routeShortName: leg.routeNumber,
    routeName: leg.routeName,
    currentStop: live?.nextStop ?? leg.boardStopName,
    originStopName: leg.boardStopName,
    destinationStopName: leg.alightStopName,
    etaToOriginMins: leg.waitMins,
    estimatedTripMins: leg.rideMins,
    mlPredictedDelayMins: live?.delayMinutes ?? 0,
    congestionLevel: "Low",
    speedKmh: live?.speedKmh ?? 20,
    motionState: live?.motionState ?? "moving",
    severity: live?.severity ?? "on_time",
    matchSource: "gtfs_sequence",
  };
}

export async function queryTripPlan(params: {
  fromQuery: string;
  toQuery: string;
  fromLat?: number;
  fromLon?: number;
  limit: number;
  nowIstSec?: number;
}): Promise<TripPlanResponse> {
  const fromClean = params.fromQuery.trim();
  const toClean = params.toQuery.trim();
  if (!fromClean || !toClean) {
    return { fromQuery: fromClean, toQuery: toClean, results: [], transferOptions: [], journeys: [] };
  }

  const [feedRes, gtfs] = await Promise.all([
    getLiveTransitSnapshot(),
    waitForGtfsStatic(8000),
  ]);

  const liveFleet = feedRes.ok
    ? feedRes.snapshot.buses.filter(
        (b) => !b.isOutOfService && b.serviceStatus !== "not_in_service"
      )
    : [];
  const liveById = new Map<string, BusTelemetry>(liveFleet.map((b) => [b.id, b]));
  const liveBusesByRoute = new Map<string, BusTelemetry[]>();
  for (const bus of liveFleet) {
    if (!bus.routeId) continue;
    let list = liveBusesByRoute.get(bus.routeId);
    if (!list) {
      list = [];
      liveBusesByRoute.set(bus.routeId, list);
    }
    list.push(bus);
  }

  let originStop: StopSuggestion | null = null;
  let destinationStop: StopSuggestion | null = null;
  let originCandidates: GtfsStop[] = [];
  let destCandidates: GtfsStop[] = [];
  let fromMatches: StopSuggestion[] = [];
  let toMatches: StopSuggestion[] = [];

  if (gtfs) {
    if (
      typeof params.fromLat === "number" &&
      typeof params.fromLon === "number" &&
      fromClean.toLowerCase().includes("current")
    ) {
      fromMatches = await queryNearbyStops({
        lat: params.fromLat,
        lon: params.fromLon,
        radiusM: 1200,
        limit: 6,
      });
      originStop = fromMatches[0] ?? null;
      originCandidates = fromMatches
        .map((m) => gtfs.stops.get(m.id))
        .filter((s): s is GtfsStop => Boolean(s));
    } else {
      const resolvedOrig = resolvePlannerEndpointStops(
        gtfs,
        fromClean,
        params.fromLat,
        params.fromLon
      );
      originStop = resolvedOrig.anchor;
      originCandidates = resolvedOrig.stops;
      fromMatches = resolvedOrig.suggestions;
    }

    const resolvedDest = resolvePlannerEndpointStops(gtfs, toClean);
    destinationStop = resolvedDest.anchor;
    destCandidates = resolvedDest.stops;
    toMatches = resolvedDest.suggestions;
  }

  const origStopSet = new Set(originCandidates.map((s) => s.id));
  const destStopSet = new Set(destCandidates.map((s) => s.id));

  const directBuses: TripPlanBusResult[] = [];
  const nowUnix = Math.floor(Date.now() / 1000);

  for (const bus of liveFleet) {
    const oIdx = bus.stops.findIndex(
      (s) => origStopSet.has(s.id) || matchesQuery(s.name, fromClean)
    );
    if (oIdx < 0) continue;
    const dIdx = bus.stops.findIndex(
      (s, idx) =>
        idx > oIdx && (destStopSet.has(s.id) || matchesQuery(s.name, toClean))
    );
    if (dIdx <= oIdx) continue;

    const oStop = bus.stops[oIdx];
    const dStop = bus.stops[dIdx];
    const distToOrig = haversineKm(bus.lat, bus.lng, oStop.lat, oStop.lng);
    const distTrip = haversineKm(oStop.lat, oStop.lng, dStop.lat, dStop.lng);
    const etaToOrig =
      computeEtaMinutes({
        distanceKm: distToOrig,
        speedKmh: bus.speedKmh >= 2 ? bus.speedKmh : null,
        nowUnix,
      }) ?? Math.max(1, Math.round(((distToOrig * 1.25) / 20) * 60));
    const estTrip = Math.max(
      4,
      Math.round(((distTrip * 1.25) / (bus.speedKmh >= 10 ? bus.speedKmh : 20)) * 60)
    );

    directBuses.push({
      busId: bus.id,
      routeNumber: bus.routeNumber,
      routeShortName: bus.routeNumber,
      routeName: bus.routeName,
      currentStop: bus.nextStop,
      originStopName: oStop.name,
      destinationStopName: dStop.name,
      etaToOriginMins: etaToOrig,
      estimatedTripMins: estTrip,
      mlPredictedDelayMins: bus.delayMinutes,
      congestionLevel: "Low",
      speedKmh: bus.speedKmh,
      motionState: bus.motionState ?? "moving",
      severity: bus.severity,
      matchSource: "gtfs_sequence",
    });
  }

  directBuses.sort((a, b) => a.etaToOriginMins - b.etaToOriginMins);
  const topDirect = directBuses.slice(0, params.limit);

  const scheduledRoutes: ScheduledRouteInfo[] = [];
  const scheduledRouteSeen = new Set<string>();
  const journeys: JourneyOption[] = [];
  const transferOptions: TransferConnection[] = [];

  if (gtfs && originCandidates.length > 0 && destCandidates.length > 0) {
    const nowIstSec = params.nowIstSec ?? getIstSecondsOfDay();
    const metricsCache = new Map<string, PolylineMetrics | null>();

    const origRoutes = new Set<string>();
    for (const st of originCandidates) {
      for (const rid of gtfs.stopToRoutes.get(st.id) ?? []) origRoutes.add(rid);
    }
    const destRoutes = new Set<string>();
    for (const st of destCandidates) {
      for (const rid of gtfs.stopToRoutes.get(st.id) ?? []) destRoutes.add(rid);
    }

    interface DirectCandidate {
      totalMins: number;
      route: GtfsRoute;
      dirData: RouteDirectionData;
      oIdx: number;
      dIdx: number;
      timing: LegTimingResolution;
    }
    const directCandidatesBySig = new Map<string, DirectCandidate>();

    // 1. Direct routes (0 transfers) using exact direction stop order & shape
    for (const rid of destRoutes) {
      if (!origRoutes.has(rid)) continue;
      const route = gtfs.routes.get(rid);
      const bundle = gtfs.getRouteBundle(rid);
      if (!route || !bundle) continue;

      for (const dirData of bundle.directions.values()) {
        const oIdx = dirData.stops.findIndex((c) => origStopSet.has(c.stopId));
        if (oIdx < 0) continue;
        const dIdx = dirData.stops.findIndex(
          (c, idx) => idx > oIdx && destStopSet.has(c.stopId)
        );
        if (dIdx <= oIdx) continue;

        if (!scheduledRouteSeen.has(route.routeId)) {
          scheduledRouteSeen.add(route.routeId);
          scheduledRoutes.push(
            buildScheduledRouteInfo(
              gtfs,
              route,
              gtfs.stops.get(dirData.stops[oIdx].stopId)?.name ?? originStop?.name
            )
          );
        }

        const timing = resolveLegTiming({
          gtfs,
          route,
          dirData,
          boardIdx: oIdx,
          alightIdx: dIdx,
          minDepSec: nowIstSec,
          nowIstSec,
          liveBusesByRoute,
          allowLive: true,
        });
        if (!timing) continue;

        const totalMins = Math.max(
          1,
          Math.round((timing.arrSec - nowIstSec) / 60)
        );
        const sig = `D:${route.shortName}:${dirData.stops[oIdx].stopId}:${dirData.stops[dIdx].stopId}`;
        const existing = directCandidatesBySig.get(sig);
        if (!existing || totalMins < existing.totalMins) {
          directCandidatesBySig.set(sig, {
            totalMins,
            route,
            dirData,
            oIdx,
            dIdx,
            timing,
          });
        }
      }
    }

    // 2. 1-Transfer journeys (shared stop or within 250 m walk, >= 3 min transfer buffer)
    interface Leg1Reachable {
      route: GtfsRoute;
      dirData: RouteDirectionData;
      boardIdx: number;
      alightIdx: number;
      boardStop: GtfsStop;
      alightStop: GtfsStop;
      timing: LegTimingResolution;
    }

    const leg1ByStopId = new Map<string, Leg1Reachable[]>();
    const leg1Grid = new Map<string, Leg1Reachable[]>();
    const gridBucket = (lat: number, lng: number) =>
      `${Math.floor(lat * 400)}:${Math.floor(lng * 400)}`;
    const bestLeg1PerRouteStop = new Map<string, Leg1Reachable>();

    for (const r1Id of origRoutes) {
      const route1 = gtfs.routes.get(r1Id);
      const bundle1 = gtfs.getRouteBundle(r1Id);
      if (!route1 || !bundle1) continue;

      for (const dir1 of bundle1.directions.values()) {
        const oIdx = dir1.stops.findIndex((c) => origStopSet.has(c.stopId));
        if (oIdx < 0) continue;
        const boardStop = gtfs.stops.get(dir1.stops[oIdx].stopId);
        if (!boardStop) continue;

        // Resolve boarding time ONCE per (route1, dir1, oIdx)
        const lastIdx = dir1.stops.length - 1;
        if (lastIdx <= oIdx) continue;
        const boardTiming = resolveLegTiming({
          gtfs,
          route: route1,
          dirData: dir1,
          boardIdx: oIdx,
          alightIdx: oIdx + 1,
          minDepSec: nowIstSec,
          nowIstSec,
          liveBusesByRoute,
          allowLive: true,
        });
        if (!boardTiming) continue;

        for (let t1Idx = oIdx + 1; t1Idx < dir1.stops.length; t1Idx++) {
          const t1Stop = gtfs.stops.get(dir1.stops[t1Idx].stopId);
          if (!t1Stop) continue;
          const ride1Sec = computeSegmentRideSec(dir1.stops, oIdx, t1Idx);
          const arr1Sec = boardTiming.depSec + ride1Sec;
          const reach: Leg1Reachable = {
            route: route1,
            dirData: dir1,
            boardIdx: oIdx,
            alightIdx: t1Idx,
            boardStop,
            alightStop: t1Stop,
            timing: {
              depSec: boardTiming.depSec,
              arrSec: arr1Sec,
              rideSec: ride1Sec,
              rideMins: Math.max(1, Math.round(ride1Sec / 60)),
              waitMins: boardTiming.waitMins,
              source: boardTiming.source,
              busId: boardTiming.busId,
            },
          };

          const dedupKey = `${route1.shortName.toUpperCase()}:${t1Stop.id}`;
          const prev = bestLeg1PerRouteStop.get(dedupKey);
          if (!prev || reach.timing.arrSec < prev.timing.arrSec) {
            bestLeg1PerRouteStop.set(dedupKey, reach);
          }
        }
      }
    }

    for (const reach of bestLeg1PerRouteStop.values()) {
      let exactList = leg1ByStopId.get(reach.alightStop.id);
      if (!exactList) {
        exactList = [];
        leg1ByStopId.set(reach.alightStop.id, exactList);
      }
      exactList.push(reach);

      const gk = gridBucket(reach.alightStop.lat, reach.alightStop.lng);
      let gList = leg1Grid.get(gk);
      if (!gList) {
        gList = [];
        leg1Grid.set(gk, gList);
      }
      gList.push(reach);
    }

    interface TransferCandidate {
      totalMins: number;
      waitMins: number;
      rideMins: number;
      transferWaitMins: number;
      walkMins: number;
      leg1: Leg1Reachable;
      route2: GtfsRoute;
      dir2: RouteDirectionData;
      t2Idx: number;
      dIdx: number;
      timing2: LegTimingResolution;
      transferLabel: string;
    }

    const bestTransferBySig = new Map<string, TransferCandidate>();

    if (bestLeg1PerRouteStop.size > 0) {
      for (const r2Id of destRoutes) {
        const route2 = gtfs.routes.get(r2Id);
        const bundle2 = gtfs.getRouteBundle(r2Id);
        if (!route2 || !bundle2) continue;

        for (const dir2 of bundle2.directions.values()) {
          let dIdx = -1;
          for (let i = dir2.stops.length - 1; i >= 0; i--) {
            if (destStopSet.has(dir2.stops[i].stopId)) {
              dIdx = i;
              break;
            }
          }
          if (dIdx <= 0) continue;

          // Precompute candidate Leg 2 departures keyed by boardIdx lazily per (route2, dir2)
          for (let t2Idx = 0; t2Idx < dIdx; t2Idx++) {
            const t2Stop = gtfs.stops.get(dir2.stops[t2Idx].stopId);
            if (!t2Stop) continue;

            // Gather Leg 1 arrivals at exact shared stop OR within <= 250 m
            const nearbyLeg1: Array<{ l1: Leg1Reachable; walkMins: number }> = [];
            const seenL1Route = new Set<string>();

            for (const l1 of leg1ByStopId.get(t2Stop.id) ?? []) {
              if (
                l1.route.routeId === route2.routeId ||
                l1.route.shortName.toUpperCase() === route2.shortName.toUpperCase()
              ) {
                continue;
              }
              nearbyLeg1.push({ l1, walkMins: 0 });
              seenL1Route.add(`${l1.route.routeId}:${l1.alightStop.id}`);
            }

            const latCell = Math.floor(t2Stop.lat * 400);
            const lngCell = Math.floor(t2Stop.lng * 400);
            for (let dLat = -1; dLat <= 1; dLat++) {
              for (let dLng = -1; dLng <= 1; dLng++) {
                const cellItems = leg1Grid.get(`${latCell + dLat}:${lngCell + dLng}`);
                if (!cellItems) continue;
                for (const l1 of cellItems) {
                  if (l1.alightStop.id === t2Stop.id) continue;
                  const seenKey = `${l1.route.routeId}:${l1.alightStop.id}`;
                  if (seenL1Route.has(seenKey)) continue;
                  if (
                    l1.route.routeId === route2.routeId ||
                    l1.route.shortName.toUpperCase() === route2.shortName.toUpperCase()
                  ) {
                    continue;
                  }
                  const distM =
                    haversineKm(
                      l1.alightStop.lat,
                      l1.alightStop.lng,
                      t2Stop.lat,
                      t2Stop.lng
                    ) * 1000;
                  if (distM > MAX_TRANSFER_WALK_METERS) continue;
                  seenL1Route.add(seenKey);
                  const walkMins = Math.max(
                    1,
                    Math.ceil(distM / WALK_SPEED_METERS_PER_MIN)
                  );
                  nearbyLeg1.push({ l1, walkMins });
                }
              }
            }

            for (const { l1, walkMins } of nearbyLeg1) {
              const minLeg2Dep =
                l1.timing.arrSec + TRANSFER_BUFFER_SECONDS + walkMins * 60;
              const timing2 = resolveLegTiming({
                gtfs,
                route: route2,
                dirData: dir2,
                boardIdx: t2Idx,
                alightIdx: dIdx,
                minDepSec: minLeg2Dep,
                nowIstSec,
                liveBusesByRoute,
                allowLive: true,
              });
              if (!timing2) continue;

              // Strictly enforce >= 3-minute (180s) transfer buffer
              if (timing2.depSec - l1.timing.arrSec < TRANSFER_BUFFER_SECONDS) {
                continue;
              }

              const totalMins = Math.max(
                1,
                Math.round((timing2.arrSec - nowIstSec) / 60)
              );
              const transferWaitMins = Math.max(
                3,
                Math.round((timing2.depSec - l1.timing.arrSec) / 60)
              );
              const sig = `T1:${l1.route.shortName.toUpperCase()}:${route2.shortName.toUpperCase()}:${l1.alightStop.normName}`;
              const prev = bestTransferBySig.get(sig);
              if (!prev || totalMins < prev.totalMins) {
                bestTransferBySig.set(sig, {
                  totalMins,
                  waitMins: l1.timing.waitMins,
                  rideMins: l1.timing.rideMins + timing2.rideMins,
                  transferWaitMins,
                  walkMins,
                  leg1: l1,
                  route2,
                  dir2,
                  t2Idx,
                  dIdx,
                  timing2,
                  transferLabel: l1.alightStop.name,
                });
              }
            }
          }
        }
      }
    }

    type RankedBlueprint =
      | { kind: "direct"; cand: DirectCandidate }
      | { kind: "transfer"; cand: TransferCandidate };

    const allBlueprints: RankedBlueprint[] = [
      ...Array.from(directCandidatesBySig.values()).map((cand) => ({
        kind: "direct" as const,
        cand,
      })),
      ...Array.from(bestTransferBySig.values()).map((cand) => ({
        kind: "transfer" as const,
        cand,
      })),
    ];

    allBlueprints.sort((a, b) => {
      const aTotal = a.cand.totalMins;
      const bTotal = b.cand.totalMins;
      if (aTotal !== bTotal) return aTotal - bTotal;
      const aTransfers = a.kind === "direct" ? 0 : 1;
      const bTransfers = b.kind === "direct" ? 0 : 1;
      if (aTransfers !== bTransfers) return aTransfers - bTransfers;
      return (
        (a.kind === "direct" ? a.cand.timing.waitMins : a.cand.waitMins) -
        (b.kind === "direct" ? b.cand.timing.waitMins : b.cand.waitMins)
      );
    });

    const maxJourneys = Math.max(1, params.limit);
    for (const bp of allBlueprints) {
      if (journeys.length >= maxJourneys) break;

      if (bp.kind === "direct") {
        const { route, dirData, oIdx, dIdx, timing, totalMins } = bp.cand;
        const leg = buildMaterializedJourneyLeg({
          gtfs,
          legIndex: 1,
          route,
          dirData,
          boardIdx: oIdx,
          alightIdx: dIdx,
          timing,
          nowIstSec,
          walkBeforeMins: 0,
          walkAfterMins: 0,
          metricsCache,
        });
        if (!leg) continue;
        journeys.push({
          id: `journey-${route.routeId}-d${dirData.directionId}-${oIdx}-${dIdx}`,
          transfers: 0,
          totalMins,
          waitMins: timing.waitMins,
          rideMins: timing.rideMins,
          transferWaitMins: 0,
          walkMins: 0,
          summaryLabel: `${route.shortName} · Direct (${dIdx - oIdx} stops)`,
          legs: [leg],
        });
      } else {
        const {
          totalMins,
          waitMins,
          rideMins,
          transferWaitMins,
          walkMins,
          leg1: l1,
          route2,
          dir2,
          t2Idx,
          dIdx,
          timing2,
          transferLabel,
        } = bp.cand;
        const leg1 = buildMaterializedJourneyLeg({
          gtfs,
          legIndex: 1,
          route: l1.route,
          dirData: l1.dirData,
          boardIdx: l1.boardIdx,
          alightIdx: l1.alightIdx,
          timing: l1.timing,
          nowIstSec,
          walkBeforeMins: 0,
          walkAfterMins: 0,
          metricsCache,
        });
        const leg2 = buildMaterializedJourneyLeg({
          gtfs,
          legIndex: 2,
          route: route2,
          dirData: dir2,
          boardIdx: t2Idx,
          alightIdx: dIdx,
          timing: timing2,
          nowIstSec,
          walkBeforeMins: walkMins,
          walkAfterMins: 0,
          metricsCache,
        });
        if (!leg1 || !leg2) continue;

        journeys.push({
          id: `journey-1x-${l1.route.routeId}-${route2.routeId}-${l1.alightStop.id}-${t2Idx}`,
          transfers: 1,
          totalMins,
          waitMins,
          rideMins,
          transferWaitMins,
          walkMins,
          summaryLabel: `${l1.route.shortName} → ${route2.shortName} · Change at ${transferLabel} (${totalMins} min)`,
          legs: [leg1, leg2],
        });

        transferOptions.push({
          transferHub: transferLabel,
          transferHubLat: l1.alightStop.lat,
          transferHubLng: l1.alightStop.lng,
          leg1: toTripPlanLegSummary(leg1, liveById),
          leg2: toTripPlanLegSummary(leg2, liveById),
          etaToOriginMins: leg1.waitMins,
          transferWaitMins,
          totalTripMins: totalMins,
          mlPredictedDelayMins: 0,
        });
      }
    }
  }

  const hasLiveLeg =
    topDirect.length > 0 ||
    journeys.some((j) => j.legs.some((l) => l.source === "live"));
  const hasTransfer = journeys.some((j) => j.transfers > 0);
  const serviceStatus = hasLiveLeg
    ? "live"
    : hasTransfer || journeys.length > 0
      ? "transfer_available"
      : scheduledRoutes.some((r) => r.serviceStatus === "service_ended_today")
        ? "service_ended_today"
        : "no_live_bus_now";

  return {
    fromQuery: fromClean,
    toQuery: toClean,
    resolvedFrom: originStop?.name ?? fromClean,
    resolvedTo: destinationStop?.name ?? toClean,
    wasAutoCorrected: false,
    originStop,
    destinationStop,
    results: topDirect,
    directBuses: topDirect,
    liveBuses: topDirect,
    transferOptions,
    journeys,
    suggestedStops: !originStop || !destinationStop ? [...fromMatches, ...toMatches] : [],
    scheduledRoutes: scheduledRoutes.slice(0, 6),
    serviceStatus,
    statusMessage:
      journeys.length > 0
        ? hasLiveLeg
          ? null
          : hasTransfer && topDirect.length === 0
            ? "Showing fastest direct and 1-transfer GTFS connections"
            : "Showing scheduled GTFS journeys"
        : scheduledRoutes.length > 0
          ? "No upcoming direct or 1-transfer buses right now for today's timetable"
          : "No upcoming buses right now",
    nextBusLabel: scheduledRoutes[0]?.nextBusLabel ?? null,
  };
}

/**
 * Returns a real ETA in minutes ONLY when the bus is a verified moving scheduled vehicle
 * with either a GTFS-RT TripUpdate arrival or a projected next stop on a valid route shape.
 * Never falls back to a crow-flies ETA to the user's coordinates.
 */
export function resolveNearbyBusEtaMinutes(bus: BusTelemetry): number | null {
  if (bus.projectionSuppressed || bus.directionStatus === "suppressed") {
    return null;
  }
  const canShowEta =
    bus.verificationCategory === "scheduled_in_service" &&
    !bus.isOutOfService &&
    bus.serviceStatus !== "not_in_service" &&
    !bus.isParked &&
    bus.serviceStatus !== "parked" &&
    !bus.scheduleUnavailable &&
    bus.tripMatchMethod !== "unmatched" &&
    bus.speedKmh >= MOVING_MIN_SPEED_KMH;

  if (!canShowEta) return null;

  if (bus.hasTripUpdate && bus.etaMinutes !== null) {
    return bus.etaMinutes;
  }

  const hasProjectedNextStop =
    Boolean(bus.nextStop?.trim()) &&
    bus.shapeId !== null &&
    bus.etaMinutes !== null;

  if (hasProjectedNextStop) {
    return bus.etaMinutes;
  }

  return null;
}

export async function queryAnalyticsOverview(): Promise<AnalyticsOverview> {
  const feedRes = await getLiveTransitSnapshot();
  const fleet = feedRes.ok
    ? feedRes.snapshot.buses.filter(
        (b) => !b.isOutOfService && b.serviceStatus !== "not_in_service"
      )
    : [];
  const total = fleet.length;
  const avgSpeed =
    total > 0
      ? Number((fleet.reduce((acc, b) => acc + b.speedKmh, 0) / total).toFixed(1))
      : 0;
  const onTimeCount = fleet.filter((b) => b.severity === "on_time").length;
  const onTimePct = total > 0 ? Number(((onTimeCount / total) * 100).toFixed(1)) : 0;
  const delayedPct = total > 0 ? Number((100 - onTimePct).toFixed(1)) : 0;

  const currentIstHour = Math.floor(getIstSecondsOfDay() / 3600);
  const avgDelay =
    total > 0
      ? Number(
          (fleet.reduce((acc, b) => acc + Math.max(0, b.delayMinutes), 0) / total).toFixed(1)
        )
      : 0;

  // Report current live hour snapshot honestly without fabricating historical hours
  const hourly_trend = [
    {
      hour: currentIstHour,
      label: `${String(currentIstHour).padStart(2, "0")}:00`,
      avg_speed_kmh: avgSpeed,
      predicted_delay_mins: avgDelay,
      is_peak:
        (currentIstHour >= 8 && currentIstHour <= 11) ||
        (currentIstHour >= 17 && currentIstHour <= 21),
    },
  ];

  const top_delayed_routes = [...fleet]
    .sort((a, b) => b.delayMinutes - a.delayMinutes)
    .slice(0, 6)
    .map((b) => ({
      busId: b.id,
      routeNumber: b.routeNumber,
      routeName: b.routeName,
      predictedDelayMins: Math.max(0, b.delayMinutes),
      avgSpeedKmh: b.speedKmh,
      congestionLevel:
        b.delayMinutes >= 6
          ? ("High" as const)
          : b.delayMinutes >= 2
            ? ("Moderate" as const)
            : ("Low" as const),
    }));

  const top_fastest_corridors = [...fleet]
    .filter((b) => b.speedKmh > 0)
    .sort((a, b) => b.speedKmh - a.speedKmh)
    .slice(0, 6)
    .map((b) => ({
      busId: b.id,
      routeNumber: b.routeNumber,
      routeName: b.routeName,
      speedKmh: b.speedKmh,
      predictedDelayMins: Math.max(0, b.delayMinutes),
    }));

  return {
    active_buses: total,
    avg_speed_kmh: avgSpeed,
    on_time_pct: onTimePct,
    delayed_pct: delayedPct,
    total_logged_snapshots: total,
    model_mae: 0,
    model_r2: 0,
    model_version: "gtfs-rt-live",
    hourly_trend,
    top_delayed_routes,
    top_fastest_corridors,
  };
}

export async function queryVoiceAssistant(
  req: VoiceQueryRequest
): Promise<VoiceQueryResponse> {
  const feedRes = await getLiveTransitSnapshot();
  const fleet = feedRes.ok
    ? feedRes.snapshot.buses.filter(
        (b) => !b.isOutOfService && b.serviceStatus !== "not_in_service"
      )
    : [];
  const q = req.query.trim();
  const lang = req.language ?? "EN";

  const matched =
    fleet.find(
      (b) =>
        matchesQuery(b.routeNumber, q) ||
        matchesQuery(b.destination, q) ||
        matchesQuery(b.origin, q) ||
        matchesQuery(b.nextStop, q) ||
        b.stops.some((s) => matchesQuery(s.name, q))
    ) ?? null;

  if (!matched) {
    const emptyMsg =
      lang === "TE"
        ? "ప్రస్తుతం మీ ప్రశ్నకు సరిపోయే లైవ్ TGSRTC బస్సులు లేవు."
        : lang === "HI"
          ? "इस समय आपकी खोज से मेल खाने वाली कोई लाइव TGSRTC बस उपलब्ध नहीं है।"
          : "No live TGSRTC buses match your query right now.";
    return {
      response: emptyMsg,
      language: lang,
      intent: "no_live_buses",
      matchedBus: null,
    };
  }

  const dist =
    typeof req.lat === "number" && typeof req.lng === "number"
      ? Number(haversineKm(req.lat, req.lng, matched.lat, matched.lng).toFixed(1))
      : matched.distanceKm;

  const etaPartEn =
    matched.etaMinutes !== null ? `arrives in ${matched.etaMinutes} min` : "ETA currently unavailable";
  const etaPartTe =
    matched.etaMinutes !== null ? `${matched.etaMinutes} నిమిషాల్లో వస్తుంది` : "సమయం అందుబాటులో లేదు";
  const etaPartHi =
    matched.etaMinutes !== null ? `${matched.etaMinutes} मिनट में पहुंचेगी` : "ETA उपलब्ध नहीं है";

  const response =
    lang === "TE"
      ? `బస్సు ${matched.routeNumber} ${etaPartTe}. తదుపరి స్టాప్ ${matched.nextStop} (${dist} కి.మీ).`
      : lang === "HI"
        ? `बस ${matched.routeNumber} ${etaPartHi}। अगला स्टॉप ${matched.nextStop} (${dist} किमी)।`
        : `Bus ${matched.routeNumber} ${etaPartEn}. Next stop: ${matched.nextStop} (${dist} km).`;

  return {
    response,
    language: lang,
    intent: "next_bus_eta",
    matchedBus: { ...matched, distanceKm: dist },
  };
}

export function listCrowdReports(busId?: string): CrowdReport[] {
  const store = getReportsStore();
  if (!busId) return store;
  const lower = busId.toLowerCase();
  return store.filter(
    (r) => r.busId.toLowerCase() === lower || r.routeNumber.toLowerCase() === lower
  );
}

export function createCrowdReport(payload: {
  busId: string;
  routeNumber: string;
  issueType: ReportIssueType;
  comment?: string;
  lat?: number;
  lng?: number;
}): CrowdReport {
  const report: CrowdReport = {
    id: `rep-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    busId: String(payload.busId).slice(0, 80),
    routeNumber: String(payload.routeNumber).slice(0, 40),
    issueType: payload.issueType,
    comment: payload.comment ? String(payload.comment).slice(0, 300) : undefined,
    lat: typeof payload.lat === "number" && Number.isFinite(payload.lat) ? payload.lat : undefined,
    lng: typeof payload.lng === "number" && Number.isFinite(payload.lng) ? payload.lng : undefined,
    createdAt: new Date().toISOString(),
  };
  const store = getReportsStore();
  store.unshift(report);
  if (store.length > 200) store.length = 200;
  return report;
}

// Re-export so route handlers can check static cache synchronously
export { getGtfsStaticIfReady };
