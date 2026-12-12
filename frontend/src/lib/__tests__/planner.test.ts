import test from "node:test";
import assert from "node:assert/strict";
import {
  buildGtfsGraphIndex,
  planJourneysFromGraph,
  type PlannerStop,
  type PlannerTripPattern,
} from "../planner.ts";

const STOPS: PlannerStop[] = [
  { stopId: "S_AMEERPET", stopName: "Ameerpet", lat: 17.4375, lng: 78.4483 },
  { stopId: "S_MEHDIPATNAM", stopName: "Mehdipatnam", lat: 17.3958, lng: 78.4312 },
  { stopId: "S_MEHDIPATNAM_WALK", stopName: "Mehdipatnam Depot", lat: 17.3968, lng: 78.4316 }, // ~118m walk
  { stopId: "S_NADERGUL", stopName: "Nadergul", lat: 17.289, lng: 78.536 },
  { stopId: "S_ISOLATED", stopName: "Remote Hamlet", lat: 17.55, lng: 78.65 },
];

const PATTERNS: PlannerTripPattern[] = [
  {
    patternId: "P_5K",
    routeId: "R_5K",
    routeNumber: "5K",
    routeName: "Secunderabad → Mehdipatnam",
    stopIds: ["S_AMEERPET", "S_MEHDIPATNAM"],
    offsetsSec: [0, 20 * 60], // 20 min ride
    startTimesSec: [18 * 3600], // Departs Ameerpet 6:00 PM -> arrives Mehdipatnam 6:20 PM
  },
  {
    patternId: "P_218",
    routeId: "R_218",
    routeNumber: "218",
    routeName: "Mehdipatnam → Nadergul",
    stopIds: ["S_MEHDIPATNAM_WALK", "S_NADERGUL"],
    offsetsSec: [0, 35 * 60],
    // 6:21 PM (missed under 3 min buffer! 1m + 2m walk), and 6:30 PM (valid!)
    startTimesSec: [18 * 3600 + 21 * 60, 18 * 3600 + 30 * 60],
  },
  {
    patternId: "P_DIRECT",
    routeId: "R_99",
    routeNumber: "99",
    routeName: "Ameerpet → Mehdipatnam Express",
    stopIds: ["S_AMEERPET", "S_MEHDIPATNAM"],
    offsetsSec: [0, 16 * 60],
    startTimesSec: [18 * 3600 + 2 * 60], // 6:02 PM -> 6:18 PM
  },
  {
    patternId: "P_TIGHT",
    routeId: "R_TIGHT",
    routeNumber: "T1",
    routeName: "Tight Transfer Route",
    stopIds: ["S_MEHDIPATNAM", "S_NADERGUL"],
    offsetsSec: [0, 30 * 60],
    // Arrives at S_MEHDIPATNAM at 6:20 PM, T1 leaves at 6:22 PM (2 min buffer < 3 min!)
    startTimesSec: [18 * 3600 + 22 * 60],
  },
];

test("planner finds direct route ranked fastest", () => {
  const graph = buildGtfsGraphIndex(STOPS, PATTERNS);
  const res = planJourneysFromGraph(graph, "S_AMEERPET", "S_MEHDIPATNAM", {
    nowIstSec: 17 * 3600 + 58 * 60, // 5:58 PM
  });
  assert.ok(res.journeys.length >= 2);
  assert.equal(res.journeys[0].transfers, 0);
  assert.equal(res.journeys[0].legs[0].routeNumber, "99");
  assert.equal(res.journeys[0].legs[0].source, "scheduled");
});

test("planner finds 1-transfer route across <=250m walk and computes transfer buffer", () => {
  const graph = buildGtfsGraphIndex(STOPS, PATTERNS);
  const res = planJourneysFromGraph(graph, "S_AMEERPET", "S_NADERGUL", {
    nowIstSec: 17 * 3600 + 58 * 60, // 5:58 PM
  });
  assert.ok(res.journeys.length >= 1);
  const xferJourney = res.journeys.find((j) => j.legs[1].routeNumber === "218");
  assert.ok(xferJourney);
  assert.equal(xferJourney.transfers, 1);
  // 5K arrives 6:20 PM -> 218 at 6:21 PM rejected, picks 6:30 PM
  assert.equal(xferJourney.legs[1].boardTimeIST, "6:30 PM");
  assert.equal(xferJourney.legs[1].source, "scheduled");
});

test("planner rejects a transfer missed by under 3 minutes", () => {
  const tightOnlyPatterns: PlannerTripPattern[] = [PATTERNS[0], PATTERNS[3]];
  const graph = buildGtfsGraphIndex(STOPS, tightOnlyPatterns);
  const res = planJourneysFromGraph(graph, "S_AMEERPET", "S_NADERGUL", {
    nowIstSec: 17 * 3600 + 58 * 60, // 5:58 PM
  });
  // T1 leaves 2 minutes after 5K arrives (6:20 -> 6:22 PM) — must be rejected
  assert.equal(res.journeys.length, 0);
});

test("planner returns no route and suggests nearest reachable stops", () => {
  const graph = buildGtfsGraphIndex(STOPS, PATTERNS);
  const res = planJourneysFromGraph(graph, "S_AMEERPET", "S_ISOLATED", {
    nowIstSec: 17 * 3600 + 58 * 60,
  });
  assert.equal(res.journeys.length, 0);
  assert.ok(res.suggestedStops.length >= 1);
});
