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
  getGtfsStaticIfReady,
  GtfsRoute,
  GtfsStaticData,
  GtfsStop,
  waitForGtfsStatic,
} from "@/lib/server/gtfsStatic";
import {
  getLiveTransitSnapshot,
  getRecentlySeenBus,
  LiveFeedSnapshot,
} from "@/lib/server/gtfsRealtime";
import {
  findNextStopIndexOnShape,
  formatIstSecondsTo12h as formatGtfsIst12h,
  matchStaticTrip,
  MIN_LIVE_THRESHOLD_SEC,
  MOVING_MIN_SPEED_KMH,
  NOT_IN_SERVICE_NOTE,
  PARKED_NOTE,
} from "@/lib/transitPlausibility";

// Global stores for crowd reports & road geometry cache
const REPORTS_GLOBAL_KEY = "__SMARTBUS_REPORTS_V1__";
const ROAD_CACHE_GLOBAL_KEY = "__SMARTBUS_ROAD_CACHE_V1__";

interface RoadCacheEntry {
  provider: string;
  points: LatLng[];
  fetchedAtMs: number;
}

function getReportsStore(): CrowdReport[] {
  const g = globalThis as unknown as Record<string, CrowdReport[] | undefined>;
  if (!g[REPORTS_GLOBAL_KEY]) {
    g[REPORTS_GLOBAL_KEY] = [];
  }
  return g[REPORTS_GLOBAL_KEY]!;
}

function getRoadCache(): Map<string, RoadCacheEntry> {
  const g = globalThis as unknown as Record<
    string,
    Map<string, RoadCacheEntry> | undefined
  >;
  if (!g[ROAD_CACHE_GLOBAL_KEY]) {
    g[ROAD_CACHE_GLOBAL_KEY] = new Map();
  }
  return g[ROAD_CACHE_GLOBAL_KEY]!;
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
  unverified: number;
  outOfService: number;
  afterRadius: number;
  afterServiceType: number;
  finalResponse: number;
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
  | { ok: true; buses: BusTelemetry[]; stale: boolean; counts: NearbyFilterCounts }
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
  const nowUnix = Math.floor(Date.now() / 1000);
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
    if (!includeUnverified && (cat === "unverified" || cat === "parked")) {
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

    // Only verified Scheduled in service buses with plausible moving speed get ETAs
    const canShowEta =
      bus.verificationCategory === "scheduled_in_service" &&
      !bus.isOutOfService &&
      bus.serviceStatus !== "not_in_service" &&
      !bus.isParked &&
      bus.serviceStatus !== "parked" &&
      !bus.scheduleUnavailable &&
      bus.tripMatchMethod !== "unmatched" &&
      bus.speedKmh >= MOVING_MIN_SPEED_KMH;

    const etaToUser = !canShowEta
      ? null
      : bus.hasTripUpdate && bus.etaMinutes !== null
        ? bus.etaMinutes
        : bus.stops.length > 0 && bus.distanceKm > 0
          ? bus.etaMinutes
          : computeEtaMinutes({
              distanceKm: distToUserKm,
              speedKmh: bus.speedKmh,
              nowUnix,
            });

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
      case "unverified":
        return 2;
      case "parked":
        return 3;
      case "out_of_service":
        return 4;
      default:
        return b.isOutOfService ? 4 : 1;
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

  const finalBuses = matched.slice(0, Math.max(1, limit));
  const counts: NearbyFilterCounts = {
    rawFeed: snapshot.rawVehicleCount,
    afterHyderabad: snapshot.hyderabadVehicleCount,
    scheduledInService: snapshot.categoryCounts.scheduledInService,
    movingGpsOnly: snapshot.categoryCounts.movingGpsOnly,
    parked: snapshot.categoryCounts.parked,
    unverified: snapshot.categoryCounts.unverified,
    outOfService: snapshot.categoryCounts.outOfService,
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
    null;

  if (exact) {
    return {
      ok: true,
      bus: { ...exact, stale: snap.stale },
      stale: snap.stale,
    };
  }

  const recent = getRecentlySeenBus(busId);
  if (recent) {
    return {
      ok: true,
      bus: { ...recent, stale: snap.stale },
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
  const isMatchedTrip = tripMatchMethod !== "unmatched";

  const tripUpdate =
    bus.tripId && isMatchedTrip && !isOutOfService
      ? snap.tripUpdates.get(bus.tripId)
      : undefined;
  const routeId =
    bus.routeId ?? (bus.tripId && gtfs && isMatchedTrip ? gtfs.trips.get(bus.tripId)?.routeId : null);
  const canonicalStops = routeId && gtfs ? gtfs.routeCanonicalStops.get(routeId) : undefined;

  // Compute exact effective first stop seconds via matchStaticTrip (respects >= 24:00:00 and repeating trips)
  let tripStartSec: number | null = null;
  if (isMatchedTrip && !isOutOfService && bus.tripId && gtfs) {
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
  }

  const workingStops: WorkingStop[] = [];
  let source: BusStopsTimelineResponse["source"] = "synthesized";

  if (canonicalStops && gtfs && canonicalStops.length > 0) {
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
      });
    }
  } else if (bus.stops.length > 0) {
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
      });
    }
  }

  // Project bus position onto the route shape to determine current/next stop
  const shapePath = routeId && gtfs ? gtfs.routeShapes.get(routeId) : undefined;
  const projection = findNextStopIndexOnShape({
    busPos: { lat: bus.lat, lng: bus.lng },
    stops: workingStops,
    shape: shapePath && shapePath.length >= 2 ? shapePath : bus.routePath,
  });
  const currentStopIndex = projection.currentStopIndex;

  const allowScheduledTimes = isMatchedTrip && !isOutOfService;
  const allowEtas = !isOutOfService && !isParked && bus.speedKmh >= MOVING_MIN_SPEED_KMH;

  // Build cumulative distances along upcoming stops for accurate stop-to-stop ETAs
  const items: BusStopTimelineItem[] = [];
  let cumulativeKm = 0;

  for (let i = 0; i < workingStops.length; i++) {
    const st = workingStops[i];
    const status: BusStopTimelineItem["status"] =
      isOutOfService
        ? i < currentStopIndex
          ? "passed"
          : i === currentStopIndex
            ? "current"
            : "upcoming"
        : i < currentStopIndex
          ? "passed"
          : i === currentStopIndex
            ? "current"
            : "upcoming";

    if (status === "current") {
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
    // Prefer route with canonical stops
    for (const rid of byShort) {
      if (gtfs.routeCanonicalStops.has(rid)) {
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

  const canonical = gtfs.routeCanonicalStops.get(route.routeId) ?? [];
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

  const shape = gtfs.routeShapes.get(route.routeId);
  const path: LatLng[] =
    shape && shape.length >= 2
      ? shape
      : stops.map((s) => ({ lat: s.lat, lng: s.lng }));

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
    let score = 0;
    if (stop.normName === qNorm) score = 100;
    else if (stop.normName.startsWith(qNorm)) score = 80;
    else if (stop.normName.includes(qNorm)) score = 50;
    else continue;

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

export async function queryTripPlan(params: {
  fromQuery: string;
  toQuery: string;
  fromLat?: number;
  fromLon?: number;
  limit: number;
}): Promise<TripPlanResponse> {
  const fromClean = params.fromQuery.trim();
  const toClean = params.toQuery.trim();
  if (!fromClean || !toClean) {
    return { fromQuery: fromClean, toQuery: toClean, results: [] };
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
  const fromMatches =
    typeof params.fromLat === "number" &&
    typeof params.fromLon === "number" &&
    fromClean.toLowerCase().includes("current")
      ? await queryNearbyStops({
          lat: params.fromLat,
          lon: params.fromLon,
          radiusM: 1200,
          limit: 5,
        })
      : await querySearchStops({
          q: fromClean,
          limit: 5,
          lat: params.fromLat,
          lon: params.fromLon,
        });

  const toMatches = await querySearchStops({ q: toClean, limit: 5 });

  const originStop = fromMatches[0] ?? null;
  const destinationStop = toMatches[0] ?? null;

  const directBuses: TripPlanBusResult[] = [];
  const nowUnix = Math.floor(Date.now() / 1000);

  for (const bus of liveFleet) {
    const oIdx = bus.stops.findIndex(
      (s) =>
        (originStop && s.id === originStop.id) || matchesQuery(s.name, fromClean)
    );
    if (oIdx < 0) continue;
    const dIdx = bus.stops.findIndex(
      (s, idx) =>
        idx > oIdx &&
        ((destinationStop && s.id === destinationStop.id) ||
          matchesQuery(s.name, toClean))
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
      }) ?? Math.max(1, Math.round((distToOrig * 1.25 / 20) * 60));
    const estTrip = Math.max(
      4,
      Math.round((distTrip * 1.25 / (bus.speedKmh >= 10 ? bus.speedKmh : 20)) * 60)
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

  // Build GTFS scheduled direct journeys between originStop and destinationStop
  const journeys: JourneyOption[] = [];
  const scheduledRoutes: ScheduledRouteInfo[] = [];

  if (gtfs && originStop && destinationStop) {
    const origRoutes = new Set(gtfs.stopToRoutes.get(originStop.id) ?? []);
    const destRoutes = gtfs.stopToRoutes.get(destinationStop.id) ?? [];
    const nowIstSec = getIstSecondsOfDay();

    for (const rid of destRoutes) {
      if (!origRoutes.has(rid)) continue;
      const canonical = gtfs.routeCanonicalStops.get(rid);
      const route = gtfs.routes.get(rid);
      if (!canonical || !route) continue;

      const oPos = canonical.findIndex((c) => c.stopId === originStop.id);
      const dPos = canonical.findIndex(
        (c, idx) => idx > oPos && c.stopId === destinationStop.id
      );
      if (oPos < 0 || dPos <= oPos) continue;

      scheduledRoutes.push(buildScheduledRouteInfo(gtfs, route, originStop.name));

      const rideSecs = Math.max(
        240,
        canonical[dPos].offsetSec - canonical[oPos].offsetSec
      );
      const rideMins = Math.max(4, Math.round(rideSecs / 60));
      const matchingLive = topDirect.find((b) => b.routeNumber === route.shortName);
      const waitMins = matchingLive ? matchingLive.etaToOriginMins : 10;
      const boardSec = nowIstSec + waitMins * 60;
      const arriveSec = boardSec + rideMins * 60;

      const segStops: BusStop[] = [];
      for (let i = oPos; i <= dPos; i++) {
        const st = gtfs.stops.get(canonical[i].stopId);
        if (st) {
          segStops.push({
            id: st.id,
            name: st.name,
            lat: st.lat,
            lng: st.lng,
          });
        }
      }

      const leg: JourneyLeg = {
        legIndex: 0,
        routeId: route.routeId,
        routeNumber: route.shortName,
        routeName: route.longName,
        busId: matchingLive?.busId ?? null,
        source: matchingLive ? "live" : "scheduled",
        boardStopId: originStop.id,
        boardStopName: originStop.name,
        boardLat: originStop.lat,
        boardLng: originStop.lng,
        alightStopId: destinationStop.id,
        alightStopName: destinationStop.name,
        alightLat: destinationStop.lat,
        alightLng: destinationStop.lng,
        stopCount: dPos - oPos,
        boardTimeIST: formatIstSecondsTo12h(boardSec),
        arriveTimeIST: formatIstSecondsTo12h(arriveSec),
        waitMins,
        rideMins,
        walkBeforeMins: 0,
        walkAfterMins: 0,
        path: segStops.map((s) => ({ lat: s.lat, lng: s.lng })),
        stops: segStops,
      };

      journeys.push({
        id: `journey-${route.routeId}-${oPos}-${dPos}`,
        transfers: 0,
        totalMins: waitMins + rideMins,
        waitMins,
        rideMins,
        transferWaitMins: 0,
        walkMins: 0,
        summaryLabel: `${route.shortName} · Direct (${dPos - oPos} stops)`,
        legs: [leg],
      });

      if (journeys.length >= params.limit) break;
    }
  }

  journeys.sort((a, b) => a.totalMins - b.totalMins);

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
    transferOptions: [],
    journeys,
    suggestedStops: !originStop || !destinationStop ? [...fromMatches, ...toMatches] : [],
    scheduledRoutes: scheduledRoutes.slice(0, 6),
    serviceStatus: topDirect.length > 0 ? "live" : "no_live_bus_now",
    statusMessage:
      topDirect.length > 0
        ? null
        : scheduledRoutes.length > 0
          ? "No live buses on this corridor right now — showing scheduled routes"
          : "No live buses right now",
    nextBusLabel: scheduledRoutes[0]?.nextBusLabel ?? null,
  };
}

export async function queryRoadGeometry(coordsParam: string): Promise<{
  provider: string;
  points: LatLng[];
}> {
  const waypoints: LatLng[] = [];
  for (const part of coordsParam.split(";")) {
    const [latStr, lngStr] = part.trim().split(",");
    const lat = Number.parseFloat(latStr ?? "");
    const lng = Number.parseFloat(lngStr ?? "");
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      waypoints.push({ lat, lng });
    }
  }

  if (waypoints.length < 2) {
    return { provider: "waypoints", points: waypoints };
  }

  const cacheKey = waypoints
    .map((p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`)
    .join(";");
  const cache = getRoadCache();
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAtMs < 600_000) {
    return { provider: cached.provider, points: cached.points };
  }

  const tomtomKey = process.env.TOMTOM_API_KEY?.trim();
  if (tomtomKey) {
    try {
      const locations = waypoints
        .map((p) => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`)
        .join(":");
      const url = `https://api.tomtom.com/routing/1/calculateRoute/${locations}/json?key=${encodeURIComponent(tomtomKey)}&travelMode=bus`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      try {
        const res = await fetch(url, { cache: "no-store", signal: controller.signal });
        if (res.ok) {
          const data = (await res.json()) as {
            routes?: { legs?: { points?: { latitude: number; longitude: number }[] }[] }[];
          };
          const pts: LatLng[] = [];
          for (const leg of data.routes?.[0]?.legs ?? []) {
            for (const p of leg.points ?? []) {
              if (Number.isFinite(p.latitude) && Number.isFinite(p.longitude)) {
                pts.push({ lat: p.latitude, lng: p.longitude });
              }
            }
          }
          if (pts.length >= 2) {
            cache.set(cacheKey, { provider: "tomtom", points: pts, fetchedAtMs: Date.now() });
            return { provider: "tomtom", points: pts };
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Fall through to OSRM / waypoints
    }
  }

  try {
    const osrmCoords = waypoints
      .map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`)
      .join(";");
    const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${osrmCoords}?overview=full&geometries=geojson`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const res = await fetch(osrmUrl, { cache: "no-store", signal: controller.signal });
      if (res.ok) {
        const data = (await res.json()) as {
          routes?: { geometry?: { coordinates?: [number, number][] } }[];
        };
        const coords = data.routes?.[0]?.geometry?.coordinates ?? [];
        const pts: LatLng[] = coords
          .filter((c) => Number.isFinite(c[0]) && Number.isFinite(c[1]))
          .map((c) => ({ lat: c[1], lng: c[0] }));
        if (pts.length >= 2) {
          cache.set(cacheKey, { provider: "osrm", points: pts, fetchedAtMs: Date.now() });
          return { provider: "osrm", points: pts };
        }
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Graceful fallback to input waypoints
  }

  return { provider: "waypoints", points: waypoints };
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
