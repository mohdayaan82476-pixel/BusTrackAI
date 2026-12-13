import { describe, expect, test } from "bun:test";
import {
  isUnverifiedVehicleCategory,
  NO_PLATE_REPORTED,
  resolveVehicleIdentityAndPlate,
} from "@/lib/transitPlausibility";
import { isBusEligibleToCoast } from "@/lib/smoothMotionEngine";
import type { BusTelemetry } from "@/types/transit";

function makeBus(overrides: Partial<BusTelemetry> = {}): BusTelemetry {
  return {
    id: "1169077",
    routeNumber: "HYT7",
    routeName: "DEVARAKONDA Bus station – MGBS",
    origin: "DEVARAKONDA Bus station",
    destination: "MGBS",
    corridor: "TGSRTC Intercity",
    lat: 17.3808,
    lng: 78.4912,
    bearing: 90,
    speedKmh: 22,
    distanceKm: 1.5,
    etaMinutes: 4,
    delayMinutes: 0,
    statusLabel: "Scheduled in service",
    severity: "on_time",
    nextStop: "MGBS",
    occupancy: "Moderate",
    vehiclePlate: "TS05Z0199",
    routePath: [],
    stops: [],
    pathProgress: 0,
    updatedAt: new Date().toISOString(),
    verificationCategory: "scheduled_in_service",
    ...overrides,
  };
}

describe("resolveVehicleIdentityAndPlate", () => {
  test("prefers vehicle.license_plate over vehicle.label and uses static route shortName for matched scheduled buses", () => {
    const res = resolveVehicleIdentityAndPlate({
      vehicleId: "1169077",
      rawLicensePlate: "TS05Z0199",
      rawVehicleLabel: "TS05Z0199",
      rtTripId: "tgc-1810081",
      rtRouteId: "tgc-hyt7-express",
      staticRouteShortName: "HYT7",
      tripMatched: true,
    });
    expect(res.plate).toBe("TS05Z0199");
    expect(res.plateDisplay).toBe("TS05Z0199");
    expect(res.plateSource).toBe("vehicle.license_plate");
    expect(res.displayedName).toBe("HYT7");
    expect(res.isUnknownIdentity).toBe(false);
  });

  test("falls back to vehicle.label when vehicle.license_plate is empty", () => {
    const res = resolveVehicleIdentityAndPlate({
      vehicleId: "998877",
      rawLicensePlate: "",
      rawVehicleLabel: "TS09Z8015",
      rtTripId: null,
      rtRouteId: null,
      staticRouteShortName: null,
      tripMatched: false,
    });
    expect(res.plate).toBe("TS09Z8015");
    expect(res.plateDisplay).toBe("TS09Z8015");
    expect(res.plateSource).toBe("vehicle.label");
    expect(res.displayedName).toBe("TS09Z8015");
    expect(res.isUnknownIdentity).toBe(false);
  });

  test("never treats internal numeric ID or hex hash as a plate and labels vehicle.id fallback as ID <id>", () => {
    const res = resolveVehicleIdentityAndPlate({
      vehicleId: "12799162",
      rawLicensePlate: "12799162",
      rawVehicleLabel: "a9f8b7c6d5e4",
      rtTripId: null,
      rtRouteId: null,
      staticRouteShortName: null,
      tripMatched: false,
    });
    expect(res.plate).toBe("");
    expect(res.plateDisplay).toBe(NO_PLATE_REPORTED);
    expect(res.plateSource).toBe("none");
    expect(res.displayedName).toBe("ID 12799162");
    expect(res.isUnknownIdentity).toBe(true);
  });

  test("marks vehicles with no trip, no route, and no license_plate or label as unknown_identity", () => {
    const res = resolveVehicleIdentityAndPlate({
      vehicleId: "12799162",
      rawLicensePlate: null,
      rawVehicleLabel: null,
      rtTripId: null,
      rtRouteId: null,
      staticRouteShortName: null,
      tripMatched: false,
    });
    expect(res.plateDisplay).toBe(NO_PLATE_REPORTED);
    expect(res.displayedName).toBe("ID 12799162");
    expect(res.isUnknownIdentity).toBe(true);
  });
});

describe("isUnverifiedVehicleCategory & coasting eligibility", () => {
  test("hides moving_gps_only, unknown_identity, and unverified vehicles as unverified", () => {
    expect(isUnverifiedVehicleCategory("scheduled_in_service")).toBe(false);
    expect(isUnverifiedVehicleCategory("moving_gps_only")).toBe(true);
    expect(isUnverifiedVehicleCategory("unknown_identity")).toBe(true);
    expect(isUnverifiedVehicleCategory("unverified")).toBe(true);
  });

  test("allows coasting only for scheduled_in_service buses", () => {
    expect(isBusEligibleToCoast(makeBus({ verificationCategory: "scheduled_in_service" }))).toBe(true);
    expect(isBusEligibleToCoast(makeBus({ verificationCategory: "moving_gps_only" }))).toBe(false);
    expect(isBusEligibleToCoast(makeBus({ verificationCategory: "unknown_identity" }))).toBe(false);
    expect(isBusEligibleToCoast(makeBus({ verificationCategory: "unverified" }))).toBe(false);
    expect(isBusEligibleToCoast(makeBus({ verificationCategory: "parked" }))).toBe(false);
  });
});
