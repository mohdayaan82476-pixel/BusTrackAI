import test from "node:test";
import assert from "node:assert/strict";
import {
  computeAdaptiveLiveThresholdSec,
  computeFleetMedianPingIntervalSec,
  evaluateBusPlausibility,
  evaluateParkedState,
  evaluateRouteServiceWindow,
  findNextStopIndexOnShape,
  formatGtfsSecondsRaw,
  formatIstSecondsTo12h,
  istServiceDateToMidnightUnix,
  matchStaticTrip,
  NOT_IN_SERVICE_NOTE,
  parseGtfsTimeSeconds,
  type StaticTripLookupRecord,
} from "../transitPlausibility.ts";

function istUnix(isoWithIstOffset: string): number {
  return Math.floor(Date.parse(isoWithIstOffset) / 1000);
}

test("1) Exact 3K case: scheduled end 9:25 PM, now 11:24 PM, parked, 3-min-old ping -> Not in service, no delay/ETAs/Live/Signal-lost", () => {
  const nowUnix = istUnix("2026-12-12T23:24:00+05:30");
  const ping3MinAgo = nowUnix - 180;

  const staticTrip3K: StaticTripLookupRecord = {
    tripId: "41741813",
    routeId: "3K_UP",
    firstSec: parseGtfsTimeSeconds("20:25:00"), // 8:25 PM IST
    lastSec: parseGtfsTimeSeconds("21:25:00"), // 9:25 PM IST
  };

  const tripMatch = matchStaticTrip({
    rtTripId: "41741813",
    rtRouteId: "3K_UP",
    rtStartDate: "20261212",
    rtStartTime: "20:25:00",
    staticTrip: staticTrip3K,
    nowUnix,
  });
  assert.equal(tripMatch.matched, true);
  assert.equal(tripMatch.matchedTripLastStopIST, "9:25 PM");

  // Parked at Kushaiguda / depot for 10 min with 0 km/h
  const parked = evaluateParkedState({
    pings: [
      { tsUnix: ping3MinAgo - 480, lat: 17.4791, lng: 78.5734, speedKmh: 0 },
      { tsUnix: ping3MinAgo - 240, lat: 17.4791, lng: 78.5734, speedKmh: 0 },
      { tsUnix: ping3MinAgo, lat: 17.4791, lng: 78.5734, speedKmh: 0 },
    ],
  });
  assert.equal(parked.isParked, true);

  const decision = evaluateBusPlausibility({
    tripMatch,
    rawDelayMins: 130,
    routeFirstTripStartSec: parseGtfsTimeSeconds("05:30:00"),
    routeLastTripEndSec: parseGtfsTimeSeconds("22:30:00"),
    parked,
    gpsAgeSeconds: nowUnix - ping3MinAgo, // 180s = 3 min old
    busPingTimestampsSec: [ping3MinAgo - 480, ping3MinAgo - 240, ping3MinAgo],
    fleetMedianPingIntervalSec: 150,
    nowUnix,
  });

  assert.equal(decision.serviceStatus, "not_in_service");
  assert.equal(decision.statusNote, NOT_IN_SERVICE_NOTE);
  assert.equal(decision.isOutOfService, true);
  assert.equal(decision.isSignalLost, false);
  assert.equal(decision.allowDelay, false);
  assert.equal(decision.allowEtas, false);
  assert.equal(decision.allowScheduledTimes, false);
  assert.equal(decision.allowNextStop, false);
  assert.equal(decision.sanitizedDelayMins, null);
  assert.notEqual(decision.serviceStatus, "live");
  assert.notEqual(decision.serviceStatus, "signal_lost");
});

test("2) Exact trip_id match honors start_date and start_time (including repeating trips) and rejects mismatched route/start_time", () => {
  const nowUnix = istUnix("2026-12-12T10:30:00+05:30");

  const standardTrip: StaticTripLookupRecord = {
    tripId: "T-218-1000",
    routeId: "R-218",
    firstSec: parseGtfsTimeSeconds("10:00:00"),
    lastSec: parseGtfsTimeSeconds("11:15:00"),
  };

  const exact = matchStaticTrip({
    rtTripId: "T-218-1000",
    rtRouteId: "R-218",
    rtStartDate: "20261212",
    staticTrip: standardTrip,
    nowUnix,
  });
  assert.equal(exact.matched, true);
  assert.equal(exact.matchMethod, "exact_trip_id");
  assert.equal(exact.matchedTripFirstStopIST, "10:00 AM");
  assert.equal(exact.matchedTripLastStopIST, "11:15 AM");

  // Wrong start_time must NOT force-match
  const wrongStart = matchStaticTrip({
    rtTripId: "T-218-1000",
    rtRouteId: "R-218",
    rtStartDate: "20261212",
    rtStartTime: "12:00:00",
    staticTrip: standardTrip,
    nowUnix,
  });
  assert.equal(wrongStart.matched, false);
  assert.equal(wrongStart.matchMethod, "unmatched");

  // Repeating frequency trip requires start_time
  const repeatingTrip: StaticTripLookupRecord = {
    tripId: "T-FREQ-1",
    routeId: "R-10H",
    firstSec: parseGtfsTimeSeconds("06:00:00"),
    lastSec: parseGtfsTimeSeconds("07:00:00"),
    frequencies: [
      {
        startSec: parseGtfsTimeSeconds("06:00:00")!,
        endSec: parseGtfsTimeSeconds("22:00:00")!,
        headwaySec: 900,
      },
    ],
  };

  const missingFreqStart = matchStaticTrip({
    rtTripId: "T-FREQ-1",
    rtStartDate: "20261212",
    staticTrip: repeatingTrip,
    nowUnix,
  });
  assert.equal(missingFreqStart.matched, false);

  const matchedFreq = matchStaticTrip({
    rtTripId: "T-FREQ-1",
    rtStartDate: "20261212",
    rtStartTime: "10:15:00",
    staticTrip: repeatingTrip,
    nowUnix,
  });
  assert.equal(matchedFreq.matched, true);
  assert.equal(matchedFreq.matchMethod, "exact_trip_id_start_time");
  assert.equal(matchedFreq.matchedTripFirstStopTime, "10:15:00");
  assert.equal(matchedFreq.matchedTripLastStopTime, "11:15:00");
});

test("3) Unmatched trip hides scheduled times, delay, and next stop", () => {
  const nowUnix = istUnix("2026-12-12T15:00:00+05:30");

  const unmatched = matchStaticTrip({
    rtTripId: "UNKNOWN_TRIP_999",
    rtRouteId: "R-49M",
    rtStartDate: "20261212",
    staticTrip: null,
    nowUnix,
  });
  assert.equal(unmatched.matched, false);
  assert.equal(unmatched.matchMethod, "unmatched");

  const moving = evaluateParkedState({
    pings: [
      { tsUnix: nowUnix - 180, lat: 17.430, lng: 78.440, speedKmh: 26 },
      { tsUnix: nowUnix - 30, lat: 17.436, lng: 78.445, speedKmh: 28 },
    ],
  });
  assert.equal(moving.isParked, false);

  const decision = evaluateBusPlausibility({
    tripMatch: unmatched,
    rawDelayMins: 8,
    parked: moving,
    gpsAgeSeconds: 30,
    busPingTimestampsSec: [nowUnix - 180, nowUnix - 30],
    fleetMedianPingIntervalSec: 150,
    nowUnix,
  });

  assert.equal(decision.serviceStatus, "live");
  assert.equal(decision.allowScheduledTimes, false);
  assert.equal(decision.allowDelay, false);
  assert.equal(decision.sanitizedDelayMins, null);
  assert.equal(decision.allowNextStop, false);
});

test("4) Past-midnight trip (23:40:00 -> 25:10:00 IST) stays LIVE at 00:35 IST next day", () => {
  const nowUnix = istUnix("2026-12-13T00:35:00+05:30");

  const overnightTrip: StaticTripLookupRecord = {
    tripId: "T-PUSHPAK-NIGHT",
    routeId: "AJ",
    firstSec: parseGtfsTimeSeconds("23:40:00"),
    lastSec: parseGtfsTimeSeconds("25:10:00"),
  };

  // Explicit service date "20261212"
  const matchedExplicit = matchStaticTrip({
    rtTripId: "T-PUSHPAK-NIGHT",
    rtRouteId: "AJ",
    rtStartDate: "20261212",
    staticTrip: overnightTrip,
    nowUnix,
  });
  assert.equal(matchedExplicit.matched, true);
  assert.equal(
    matchedExplicit.scheduledEndUnix,
    istUnix("2026-12-13T01:10:00+05:30")
  );

  // Even when start_date is omitted, resolves yesterday's IST service day
  const matchedInferred = matchStaticTrip({
    rtTripId: "T-PUSHPAK-NIGHT",
    rtRouteId: "AJ",
    staticTrip: overnightTrip,
    nowUnix,
  });
  assert.equal(matchedInferred.matched, true);
  assert.equal(
    matchedInferred.scheduledEndUnix,
    istUnix("2026-12-13T01:10:00+05:30")
  );

  const moving = evaluateParkedState({
    pings: [
      { tsUnix: nowUnix - 200, lat: 17.240, lng: 78.429, speedKmh: 45 },
      { tsUnix: nowUnix - 40, lat: 17.260, lng: 78.435, speedKmh: 48 },
    ],
  });

  const decision = evaluateBusPlausibility({
    tripMatch: matchedExplicit,
    rawDelayMins: 3,
    routeFirstTripStartSec: parseGtfsTimeSeconds("04:30:00"),
    routeLastTripEndSec: parseGtfsTimeSeconds("25:30:00"),
    parked: moving,
    gpsAgeSeconds: 40,
    busPingTimestampsSec: [nowUnix - 200, nowUnix - 40],
    fleetMedianPingIntervalSec: 150,
    nowUnix,
  });

  assert.equal(decision.serviceStatus, "live");
  assert.equal(decision.isOutOfService, false);
  assert.equal(decision.allowScheduledTimes, true);
  assert.equal(decision.allowDelay, true);
  assert.equal(decision.sanitizedDelayMins, 3);
  assert.equal(decision.allowEtas, true);
  assert.equal(decision.allowNextStop, true);
});

test("5) GTFS time 25:10:00 parses, formats, and maps to 01:10 AM IST next calendar day", () => {
  const sec = parseGtfsTimeSeconds("25:10:00");
  assert.equal(sec, 25 * 3600 + 10 * 60);
  assert.equal(formatGtfsSecondsRaw(sec), "25:10:00");
  assert.equal(formatIstSecondsTo12h(sec!), "1:10 AM");

  const serviceDayMidnight = istServiceDateToMidnightUnix("20261212");
  assert.ok(serviceDayMidnight !== null);
  assert.equal(
    serviceDayMidnight! + sec!,
    istUnix("2026-12-13T01:10:00+05:30")
  );
});

test("6) Normal moving bus 4 min late shows LIVE with delay=4, scheduled times, ETAs, and Next stop", () => {
  const nowUnix = istUnix("2026-12-12T18:10:00+05:30");

  const trip: StaticTripLookupRecord = {
    tripId: "T-10H-1745",
    routeId: "10H",
    firstSec: parseGtfsTimeSeconds("17:45:00"),
    lastSec: parseGtfsTimeSeconds("19:00:00"),
  };

  const tripMatch = matchStaticTrip({
    rtTripId: "T-10H-1745",
    rtRouteId: "10H",
    rtStartDate: "20261212",
    staticTrip: trip,
    nowUnix,
  });
  assert.equal(tripMatch.matched, true);

  const moving = evaluateParkedState({
    pings: [
      { tsUnix: nowUnix - 300, lat: 17.435, lng: 78.445, speedKmh: 22 },
      { tsUnix: nowUnix - 150, lat: 17.441, lng: 78.451, speedKmh: 25 },
      { tsUnix: nowUnix - 25, lat: 17.448, lng: 78.459, speedKmh: 27 },
    ],
  });
  assert.equal(moving.isParked, false);

  const decision = evaluateBusPlausibility({
    tripMatch,
    rawDelayMins: 4,
    routeFirstTripStartSec: parseGtfsTimeSeconds("05:30:00"),
    routeLastTripEndSec: parseGtfsTimeSeconds("22:45:00"),
    parked: moving,
    gpsAgeSeconds: 25,
    busPingTimestampsSec: [nowUnix - 300, nowUnix - 150, nowUnix - 25],
    fleetMedianPingIntervalSec: 150,
    nowUnix,
  });

  assert.equal(decision.serviceStatus, "live");
  assert.equal(decision.sanitizedDelayMins, 4);
  assert.equal(decision.allowDelay, true);
  assert.equal(decision.allowScheduledTimes, true);
  assert.equal(decision.allowEtas, true);
  assert.equal(decision.allowNextStop, true);
});

test("7) 3-minute-old ping stays LIVE (minimum 300s floor + fleet-wide median fallback when < 3 pings)", () => {
  const nowUnix = istUnix("2026-12-12T16:00:00+05:30");

  // Fleet median computed across vehicles (~150s)
  const fleetMedian = computeFleetMedianPingIntervalSec([
    [
      { tsUnix: nowUnix - 450, lat: 17.4, lng: 78.4, speedKmh: 20 },
      { tsUnix: nowUnix - 300, lat: 17.41, lng: 78.41, speedKmh: 20 },
      { tsUnix: nowUnix - 150, lat: 17.42, lng: 78.42, speedKmh: 20 },
    ],
    [
      { tsUnix: nowUnix - 320, lat: 17.43, lng: 78.43, speedKmh: 22 },
      { tsUnix: nowUnix - 160, lat: 17.44, lng: 78.44, speedKmh: 22 },
    ],
  ]);
  assert.equal(fleetMedian, 150);

  // Bus with only 1 ping falls back to fleet median -> threshold = max(300, 2.5*150) = 375s
  const calc1 = computeAdaptiveLiveThresholdSec({
    busPingTimestampsSec: [nowUnix - 180],
    fleetMedianPingIntervalSec: fleetMedian,
  });
  assert.equal(calc1.busMedianSec, null);
  assert.equal(calc1.liveThresholdSec, 375);

  const tripMatch = matchStaticTrip({
    rtTripId: "T-218-1530",
    rtRouteId: "218",
    rtStartDate: "20261212",
    staticTrip: {
      tripId: "T-218-1530",
      routeId: "218",
      firstSec: parseGtfsTimeSeconds("15:30:00"),
      lastSec: parseGtfsTimeSeconds("16:45:00"),
    },
    nowUnix,
  });

  const decision = evaluateBusPlausibility({
    tripMatch,
    rawDelayMins: 2,
    parked: {
      isParked: false,
      reason: null,
      displacementMeters10m: 600,
      routeProgressMeters10m: 600,
      zeroSpeedStreak: 0,
    },
    gpsAgeSeconds: 180, // 3 minutes old
    busPingTimestampsSec: [nowUnix - 180],
    fleetMedianPingIntervalSec: fleetMedian,
    nowUnix,
  });

  assert.equal(decision.serviceStatus, "live");
  assert.equal(decision.isSignalLost, false);

  // Even a fast bus with 30s median still enforces the 300s (5-min) floor
  const calcFast = computeAdaptiveLiveThresholdSec({
    busPingTimestampsSec: [nowUnix - 240, nowUnix - 210, nowUnix - 180],
    fleetMedianPingIntervalSec: 150,
  });
  assert.equal(calcFast.busMedianSec, 30);
  assert.equal(calcFast.liveThresholdSec, 300);
});

test("Route service window, parked detection, and route-shape next-stop projection work accurately", () => {
  // Route whose last trip ends at 22:00:00 -> at 22:35 IST (> +30m grace) is out of service
  const lateWindow = evaluateRouteServiceWindow({
    routeFirstTripStartSec: parseGtfsTimeSeconds("05:30:00"),
    routeLastTripEndSec: parseGtfsTimeSeconds("22:00:00"),
    nowUnix: istUnix("2026-12-12T22:35:00+05:30"),
  });
  assert.equal(lateWindow.isAfterRouteServiceEnd, true);

  // Route-shape projection picks first stop ahead of bus along shape
  const shape = [
    { lat: 17.400, lng: 78.400 },
    { lat: 17.405, lng: 78.400 },
    { lat: 17.410, lng: 78.400 },
    { lat: 17.415, lng: 78.400 },
  ];
  const stops = [
    { lat: 17.400, lng: 78.400 },
    { lat: 17.405, lng: 78.400 },
    { lat: 17.410, lng: 78.400 },
    { lat: 17.415, lng: 78.400 },
  ];
  const proj = findNextStopIndexOnShape({
    busPos: { lat: 17.407, lng: 78.4001 },
    stops,
    shape,
  });
  assert.equal(proj.currentStopIndex, 2);

  // Parked by < 100m displacement over 10 min even with non-zero noisy speed
  const t = istUnix("2026-12-12T14:00:00+05:30");
  const parkedLowMove = evaluateParkedState({
    pings: [
      { tsUnix: t - 420, lat: 17.405, lng: 78.400, speedKmh: 5 },
      { tsUnix: t, lat: 17.4052, lng: 78.400, speedKmh: 4 },
    ],
    shape,
  });
  assert.equal(parkedLowMove.isParked, true);
  assert.equal(parkedLowMove.reason, "parked_low_displacement");
});
