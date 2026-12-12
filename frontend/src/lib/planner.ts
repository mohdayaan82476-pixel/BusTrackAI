import type {
  BusStop,
  BusTelemetry,
  JourneyLeg,
  JourneyOption,
  LatLng,
  StopSuggestion,
} from "../types/transit";

function haversineDistanceMeters(a: LatLng, b: LatLng): number {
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

export const TRANSFER_BUFFER_SECONDS = 180; // 3 minutes mandatory minimum
export const MAX_TRANSFER_WALK_METERS = 250;
export const WALK_SPEED_METERS_PER_MIN = 75;

export interface PlannerStop {
  stopId: string;
  stopName: string;
  lat: number;
  lng: number;
  area?: string;
}

export interface PlannerTripPattern {
  patternId: string;
  routeId: string;
  routeNumber: string;
  routeName: string;
  stopIds: string[];
  /** Cumulative seconds offset from trip start at each stop index */
  offsetsSec: number[];
  /** Sorted departure seconds-since-midnight (IST) at stopIds[0] */
  startTimesSec: number[];
}

export interface GtfsPlannerGraph {
  stopsById: Map<string, PlannerStop>;
  stopToPatterns: Map<string, Array<{ patternIdx: number; stopIdx: number }>>;
  stopToRoutes: Map<string, string[]>;
  patterns: PlannerTripPattern[];
  walkNeighbors: Map<string, Array<{ stopId: string; distanceMeters: number }>>;
}

function formatIstClock(secondsSinceMidnight: number): string {
  const wrapped = ((secondsSinceMidnight % 86400) + 86400) % 86400;
  const hour24 = Math.floor(wrapped / 3600);
  const minute = Math.floor((wrapped % 3600) / 60);
  const suffix = hour24 < 12 ? "AM" : "PM";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${String(minute).padStart(2, "0")} ${suffix}`;
}

export function buildGtfsGraphIndex(
  stops: PlannerStop[],
  patternsInput: PlannerTripPattern[]
): GtfsPlannerGraph {
  const stopsById = new Map<string, PlannerStop>();
  for (const s of stops) {
    stopsById.set(s.stopId, s);
  }

  const patterns = patternsInput.map((p) => ({
    ...p,
    startTimesSec: [...p.startTimesSec].sort((a, b) => a - b),
  }));

  const stopToPatterns = new Map<
    string,
    Array<{ patternIdx: number; stopIdx: number }>
  >();
  const stopRouteSets = new Map<string, Set<string>>();

  patterns.forEach((pat, patternIdx) => {
    pat.stopIds.forEach((sid, stopIdx) => {
      if (!stopToPatterns.has(sid)) {
        stopToPatterns.set(sid, []);
      }
      stopToPatterns.get(sid)!.push({ patternIdx, stopIdx });

      if (!stopRouteSets.has(sid)) {
        stopRouteSets.set(sid, new Set());
      }
      stopRouteSets.get(sid)!.add(pat.routeNumber);
    });
  });

  const stopToRoutes = new Map<string, string[]>();
  for (const [sid, rset] of stopRouteSets.entries()) {
    stopToRoutes.set(sid, Array.from(rset).sort());
  }

  const walkNeighbors = new Map<
    string,
    Array<{ stopId: string; distanceMeters: number }>
  >();
  const activeStops = stops.filter((s) => stopToPatterns.has(s.stopId));
  for (let i = 0; i < activeStops.length; i++) {
    const a = activeStops[i];
    const nbrs: Array<{ stopId: string; distanceMeters: number }> = [];
    for (let j = 0; j < activeStops.length; j++) {
      if (i === j) continue;
      const b = activeStops[j];
      const dist = haversineDistanceMeters(a, b);
      if (dist <= MAX_TRANSFER_WALK_METERS) {
        nbrs.push({ stopId: b.stopId, distanceMeters: dist });
      }
    }
    if (nbrs.length > 0) {
      nbrs.sort((x, y) => x.distanceMeters - y.distanceMeters);
      walkNeighbors.set(a.stopId, nbrs);
    }
  }

  return {
    stopsById,
    stopToPatterns,
    stopToRoutes,
    patterns,
    walkNeighbors,
  };
}

export function findNearestStopsWithinRadius(
  graph: GtfsPlannerGraph,
  coord: LatLng,
  maxMeters = 500,
  limit = 6
): StopSuggestion[] {
  const scored: Array<{ distM: number; stop: PlannerStop }> = [];
  for (const stop of graph.stopsById.values()) {
    if (!graph.stopToPatterns.has(stop.stopId)) continue;
    const distM = haversineDistanceMeters(coord, stop);
    if (distM <= maxMeters) {
      scored.push({ distM, stop });
    }
  }
  scored.sort((a, b) => a.distM - b.distM);
  return scored.slice(0, limit).map(({ distM, stop }) => ({
    id: stop.stopId,
    name: stop.stopName,
    lat: stop.lat,
    lng: stop.lng,
    area: stop.area ?? null,
    routes: graph.stopToRoutes.get(stop.stopId) ?? [],
    distanceKm: Number((distM / 1000).toFixed(2)),
  }));
}

function nextDepartureAfter(
  pattern: PlannerTripPattern,
  boardIdx: number,
  minDepSec: number
): number | null {
  const offset = pattern.offsetsSec[boardIdx] ?? 0;
  for (const startSec of pattern.startTimesSec) {
    const depSec = startSec + offset;
    if (depSec >= minDepSec) {
      return depSec;
    }
  }
  return null;
}

function buildLeg(
  graph: GtfsPlannerGraph,
  legIndex: number,
  pattern: PlannerTripPattern,
  boardIdx: number,
  alightIdx: number,
  minDepSec: number,
  nowSec: number,
  walkBeforeMins: number,
  walkAfterMins: number,
  liveBuses: BusTelemetry[],
  allowLive: boolean
): { leg: JourneyLeg; depSec: number; arrSec: number; waitMins: number } | null {
  const boardStop = graph.stopsById.get(pattern.stopIds[boardIdx]);
  const alightStop = graph.stopsById.get(pattern.stopIds[alightIdx]);
  if (!boardStop || !alightStop) return null;

  const rideSec = Math.max(
    60,
    (pattern.offsetsSec[alightIdx] ?? 0) - (pattern.offsetsSec[boardIdx] ?? 0)
  );
  const rideMins = Math.max(1, Math.round(rideSec / 60));

  let depSec: number | null = null;
  let source: "live" | "scheduled" = "scheduled";
  let busId: string | null = null;

  if (allowLive) {
    const matchingLive = liveBuses.find(
      (b) =>
        (b.routeId && b.routeId === pattern.routeId) ||
        b.routeNumber.toUpperCase() === pattern.routeNumber.toUpperCase()
    );
    if (matchingLive) {
      const distKm =
        haversineDistanceMeters(matchingLive, boardStop) / 1000.0;
      const spd = matchingLive.speedKmh >= 8 ? matchingLive.speedKmh : 20;
      const etaMins = Math.max(1, Math.round((distKm / spd) * 60));
      const liveDep = nowSec + etaMins * 60;
      if (liveDep >= minDepSec) {
        depSec = liveDep;
        source = "live";
        busId = matchingLive.id;
      }
    }
  }

  if (depSec === null) {
    depSec = nextDepartureAfter(pattern, boardIdx, minDepSec);
    source = "scheduled";
  }
  if (depSec === null) return null;

  const waitMins = Math.max(0, Math.round((depSec - minDepSec) / 60));
  const arrSec = depSec + rideSec;

  const stops: BusStop[] = [];
  const path: LatLng[] = [];
  for (let i = boardIdx; i <= alightIdx; i++) {
    const st = graph.stopsById.get(pattern.stopIds[i]);
    if (!st) continue;
    const off = (pattern.offsetsSec[i] ?? 0) - (pattern.offsetsSec[boardIdx] ?? 0);
    stops.push({
      id: st.stopId,
      name: st.stopName,
      lat: st.lat,
      lng: st.lng,
      etaMinutes: Math.max(0, Math.round((depSec + off - nowSec) / 60)),
    });
    path.push({ lat: st.lat, lng: st.lng });
  }

  return {
    leg: {
      legIndex,
      routeId: pattern.routeId,
      routeNumber: pattern.routeNumber,
      routeName: pattern.routeName,
      busId,
      source,
      boardStopId: boardStop.stopId,
      boardStopName: boardStop.stopName,
      boardLat: boardStop.lat,
      boardLng: boardStop.lng,
      alightStopId: alightStop.stopId,
      alightStopName: alightStop.stopName,
      alightLat: alightStop.lat,
      alightLng: alightStop.lng,
      stopCount: Math.max(1, alightIdx - boardIdx),
      boardTimeIST: formatIstClock(depSec),
      arriveTimeIST: formatIstClock(arrSec),
      waitMins,
      rideMins,
      walkBeforeMins,
      walkAfterMins,
      path,
      stops,
    },
    depSec,
    arrSec,
    waitMins,
  };
}

export interface PlanGraphResult {
  journeys: JourneyOption[];
  suggestedStops: StopSuggestion[];
}

/**
 * Plans direct, 1-transfer, and up to 2-transfer journeys from the cached GTFS graph.
 * Enforces a strict >=3-minute transfer buffer between legs and ranks by total duration.
 */
export function planJourneysFromGraph(
  graph: GtfsPlannerGraph,
  originStopId: string,
  destStopId: string,
  options: {
    nowIstSec: number;
    liveBuses?: BusTelemetry[];
    maxTransfers?: number;
    limit?: number;
  }
): PlanGraphResult {
  const {
    nowIstSec,
    liveBuses = [],
    maxTransfers = 2,
    limit = 5,
  } = options;

  const originStop = graph.stopsById.get(originStopId);
  const destStop = graph.stopsById.get(destStopId);
  if (!originStop || !destStop || originStopId === destStopId) {
    return { journeys: [], suggestedStops: [] };
  }

  const destWalkMap = new Map<string, number>([[destStopId, 0]]);
  for (const nbr of graph.walkNeighbors.get(destStopId) ?? []) {
    destWalkMap.set(
      nbr.stopId,
      Math.max(1, Math.ceil(nbr.distanceMeters / WALK_SPEED_METERS_PER_MIN))
    );
  }

  const journeys: JourneyOption[] = [];
  const seenSig = new Set<string>();

  // 1. Direct routes (0 transfers)
  for (const { patternIdx, stopIdx: oIdx } of graph.stopToPatterns.get(originStopId) ?? []) {
    const pat = graph.patterns[patternIdx];
    for (let dIdx = oIdx + 1; dIdx < pat.stopIds.length; dIdx++) {
      const candidateDest = pat.stopIds[dIdx];
      const walkAfter = destWalkMap.get(candidateDest);
      if (walkAfter === undefined) continue;

      const built = buildLeg(
        graph,
        1,
        pat,
        oIdx,
        dIdx,
        nowIstSec,
        nowIstSec,
        0,
        walkAfter,
        liveBuses,
        true
      );
      if (!built) continue;
      const sig = `D:${pat.routeNumber}:${built.leg.boardStopId}:${built.leg.alightStopId}`;
      if (seenSig.has(sig)) continue;
      seenSig.add(sig);

      const totalMins = Math.max(
        1,
        Math.round((built.arrSec - nowIstSec) / 60) + walkAfter
      );
      journeys.push({
        id: `j-direct-${patternIdx}-${oIdx}-${dIdx}`,
        transfers: 0,
        totalMins,
        waitMins: built.waitMins,
        rideMins: built.leg.rideMins,
        transferWaitMins: 0,
        walkMins: walkAfter,
        summaryLabel: `${totalMins} min • Direct`,
        legs: [built.leg],
      });
      break;
    }
  }

  // Index destination-reaching stops
  const destReachingByStop = new Map<
    string,
    Array<{ patternIdx: number; boardIdx: number; alightIdx: number; walkAfter: number }>
  >();
  for (const [dSid, walkAfter] of destWalkMap.entries()) {
    for (const { patternIdx, stopIdx: dIdx } of graph.stopToPatterns.get(dSid) ?? []) {
      const pat = graph.patterns[patternIdx];
      for (let bIdx = 0; bIdx < dIdx; bIdx++) {
        const stopId = pat.stopIds[bIdx];
        if (!destReachingByStop.has(stopId)) {
          destReachingByStop.set(stopId, []);
        }
        destReachingByStop.get(stopId)!.push({
          patternIdx,
          boardIdx: bIdx,
          alightIdx: dIdx,
          walkAfter,
        });
      }
    }
  }

  // 2. 1-Transfer journeys (same stop or <=250m walk, strictly >= 3 min buffer)
  if (maxTransfers >= 1) {
    for (const { patternIdx: p1Idx, stopIdx: oIdx } of graph.stopToPatterns.get(originStopId) ?? []) {
      const pat1 = graph.patterns[p1Idx];
      for (let t1Idx = oIdx + 1; t1Idx < pat1.stopIds.length; t1Idx++) {
        const alightSid = pat1.stopIds[t1Idx];
        const xferStops: Array<{ stopId: string; walkMins: number }> = [
          { stopId: alightSid, walkMins: 0 },
          ...(graph.walkNeighbors.get(alightSid) ?? []).map((w) => ({
            stopId: w.stopId,
            walkMins: Math.max(
              1,
              Math.ceil(w.distanceMeters / WALK_SPEED_METERS_PER_MIN)
            ),
          })),
        ];

        for (const xfer of xferStops) {
          for (const leg2Cand of destReachingByStop.get(xfer.stopId) ?? []) {
            const pat2 = graph.patterns[leg2Cand.patternIdx];
            if (pat2.routeId === pat1.routeId) continue;

            const built1 = buildLeg(
              graph,
              1,
              pat1,
              oIdx,
              t1Idx,
              nowIstSec,
              nowIstSec,
              0,
              0,
              liveBuses,
              true
            );
            if (!built1) continue;

            const minLeg2Dep =
              built1.arrSec + TRANSFER_BUFFER_SECONDS + xfer.walkMins * 60;

            const built2 = buildLeg(
              graph,
              2,
              pat2,
              leg2Cand.boardIdx,
              leg2Cand.alightIdx,
              minLeg2Dep,
              nowIstSec,
              xfer.walkMins,
              leg2Cand.walkAfter,
              liveBuses,
              false
            );
            if (!built2) continue;

            // Verify buffer strictly >= 3 minutes
            if (built2.depSec - built1.arrSec < TRANSFER_BUFFER_SECONDS) {
              continue;
            }

            const sig = `T1:${pat1.routeNumber}:${pat2.routeNumber}:${xfer.stopId}`;
            if (seenSig.has(sig)) continue;
            seenSig.add(sig);

            const transferWaitMins = Math.max(
              3,
              Math.round((built2.depSec - built1.arrSec) / 60)
            );
            const totalMins = Math.max(
              1,
              Math.round((built2.arrSec - nowIstSec) / 60) + leg2Cand.walkAfter
            );

            journeys.push({
              id: `j-1x-${p1Idx}-${leg2Cand.patternIdx}-${xfer.stopId}`,
              transfers: 1,
              totalMins,
              waitMins: built1.waitMins,
              rideMins: built1.leg.rideMins + built2.leg.rideMins,
              transferWaitMins,
              walkMins: xfer.walkMins + leg2Cand.walkAfter,
              summaryLabel: `${totalMins} min • 1 change`,
              legs: [built1.leg, built2.leg],
            });
          }
        }
      }
    }
  }

  // 3. 2-Transfer journeys when direct + 1-transfer produce < 2 options
  if (maxTransfers >= 2 && journeys.length < 2) {
    for (const { patternIdx: p1Idx, stopIdx: oIdx } of graph.stopToPatterns.get(originStopId) ?? []) {
      const pat1 = graph.patterns[p1Idx];
      for (let t1Idx = oIdx + 1; t1Idx < pat1.stopIds.length; t1Idx++) {
        const mid1 = pat1.stopIds[t1Idx];
        for (const { patternIdx: p2Idx, stopIdx: b2Idx } of graph.stopToPatterns.get(mid1) ?? []) {
          const pat2 = graph.patterns[p2Idx];
          if (pat2.routeId === pat1.routeId) continue;
          for (let t2Idx = b2Idx + 1; t2Idx < pat2.stopIds.length; t2Idx++) {
            const mid2 = pat2.stopIds[t2Idx];
            for (const leg3Cand of destReachingByStop.get(mid2) ?? []) {
              const pat3 = graph.patterns[leg3Cand.patternIdx];
              if (pat3.routeId === pat1.routeId || pat3.routeId === pat2.routeId) {
                continue;
              }
              const built1 = buildLeg(
                graph,
                1,
                pat1,
                oIdx,
                t1Idx,
                nowIstSec,
                nowIstSec,
                0,
                0,
                liveBuses,
                true
              );
              if (!built1) continue;
              const built2 = buildLeg(
                graph,
                2,
                pat2,
                b2Idx,
                t2Idx,
                built1.arrSec + TRANSFER_BUFFER_SECONDS,
                nowIstSec,
                0,
                0,
                liveBuses,
                false
              );
              if (!built2) continue;
              const built3 = buildLeg(
                graph,
                3,
                pat3,
                leg3Cand.boardIdx,
                leg3Cand.alightIdx,
                built2.arrSec + TRANSFER_BUFFER_SECONDS,
                nowIstSec,
                0,
                leg3Cand.walkAfter,
                liveBuses,
                false
              );
              if (!built3) continue;

              const sig = `T2:${pat1.routeNumber}:${pat2.routeNumber}:${pat3.routeNumber}`;
              if (seenSig.has(sig)) continue;
              seenSig.add(sig);

              const transferWaitMins =
                Math.round((built2.depSec - built1.arrSec) / 60) +
                Math.round((built3.depSec - built2.arrSec) / 60);
              const totalMins = Math.max(
                1,
                Math.round((built3.arrSec - nowIstSec) / 60) + leg3Cand.walkAfter
              );

              journeys.push({
                id: `j-2x-${p1Idx}-${p2Idx}-${leg3Cand.patternIdx}`,
                transfers: 2,
                totalMins,
                waitMins: built1.waitMins,
                rideMins:
                  built1.leg.rideMins +
                  built2.leg.rideMins +
                  built3.leg.rideMins,
                transferWaitMins,
                walkMins: leg3Cand.walkAfter,
                summaryLabel: `${totalMins} min • 2 changes`,
                legs: [built1.leg, built2.leg, built3.leg],
              });
            }
          }
        }
      }
    }
  }

  journeys.sort(
    (a, b) =>
      a.totalMins - b.totalMins ||
      a.transfers - b.transfers ||
      a.waitMins - b.waitMins
  );

  const suggestedStops =
    journeys.length === 0
      ? findNearestStopsWithinRadius(graph, originStop, 1500, 5)
      : [];

  return {
    journeys: journeys.slice(0, limit),
    suggestedStops,
  };
}
