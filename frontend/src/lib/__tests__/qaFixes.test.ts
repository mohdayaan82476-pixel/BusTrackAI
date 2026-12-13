import { describe, expect, test } from "bun:test";
import type { BusTelemetry } from "@/types/transit";
import { resolveNearbyBusEtaMinutes } from "@/lib/server/transitQueries";
import { formatGtfsText } from "@/lib/formatTransit";
import {
  ingestBusTelemetry,
  TELEPORT_RESET_METERS,
} from "@/lib/smoothMotionEngine";

function makeBus(overrides: Partial<BusTelemetry> = {}): BusTelemetry {
  return {
    id: "veh-qa-1",
    routeNumber: "210",
    routeId: "route-210",
    routeName: "Secunderabad – Mehdipatnam",
    origin: "Secunderabad",
    destination: "Mehdipatnam",
    corridor: "TGSRTC Live",
    lat: 17.4399,
    lng: 78.4983,
    bearing: 90,
    speedKmh: 28,
    distanceKm: 0,
    etaMinutes: 6,
    delayMinutes: 0,
    statusLabel: "On Time",
    severity: "on_time",
    nextStop: "Paradise",
    occupancy: "Moderate",
    vehiclePlate: "TS09UB1234",
    routePath: [],
    stops: [],
    pathProgress: 0.2,
    updatedAt: new Date(1_700_000_000_000).toISOString(),
    gpsUpdatedAt: 1_700_000_000,
    verificationCategory: "scheduled_in_service",
    tripMatchMethod: "exact_trip_id",
    serviceStatus: "live",
    isOutOfService: false,
    isParked: false,
    scheduleUnavailable: false,
    hasTripUpdate: false,
    shapeId: "shp-210-0",
    ...overrides,
  };
}

describe("QA Audit Fixes", () => {
  describe("Item 1: resolveNearbyBusEtaMinutes (no crow-flies fallback)", () => {
    test("returns null for buses with nextStop '' and shapeId null when no trip update exists", () => {
      const bus = makeBus({
        nextStop: "",
        shapeId: null,
        hasTripUpdate: false,
        etaMinutes: 9,
        speedKmh: 32,
      });
      expect(resolveNearbyBusEtaMinutes(bus)).toBeNull();
    });

    test("returns null when shapeId is null even if nextStop is populated without a trip update", () => {
      const bus = makeBus({
        nextStop: "Ameerpet",
        shapeId: null,
        hasTripUpdate: false,
        etaMinutes: 5,
      });
      expect(resolveNearbyBusEtaMinutes(bus)).toBeNull();
    });

    test("returns real ETA when trip-update arrival is present even if shapeId is null", () => {
      const bus = makeBus({
        nextStop: "",
        shapeId: null,
        hasTripUpdate: true,
        etaMinutes: 7,
      });
      expect(resolveNearbyBusEtaMinutes(bus)).toBe(7);
    });

    test("returns real ETA when projected nextStop and shapeId are present", () => {
      const bus = makeBus({
        nextStop: "Paradise",
        shapeId: "shp-210-0",
        hasTripUpdate: false,
        etaMinutes: 4,
      });
      expect(resolveNearbyBusEtaMinutes(bus)).toBe(4);
    });
  });

  describe("Item 4: formatGtfsText preserves Indian plates and ID labels in uppercase", () => {
    test("keeps Indian registration plates uppercase", () => {
      expect(formatGtfsText("AP29Z3283")).toBe("AP29Z3283");
      expect(formatGtfsText("TS09UB1234")).toBe("TS09UB1234");
      expect(formatGtfsText("TG10T5982")).toBe("TG10T5982");
      expect(formatGtfsText("Vehicle ap29z3283")).toBe("Vehicle AP29Z3283");
    });

    test("keeps ID prefixes uppercase", () => {
      expect(formatGtfsText("ID 12799162")).toBe("ID 12799162");
      expect(formatGtfsText("id 12799162")).toBe("ID 12799162");
      expect(formatGtfsText("id-12799162")).toBe("ID-12799162");
    });

    test("continues formatting standard stop text cleanly", () => {
      expect(formatGtfsText("SECUNDERABAD BUS STN")).toBe(
        "Secunderabad Bus Station"
      );
      expect(formatGtfsText("KPHB COLONY TWD MGBS")).toBe(
        "KPHB Colony towards MGBS"
      );
    });
  });

  describe("Item 5: 1.5 km single-ping spike suppression in smoothMotionEngine", () => {
    test("TELEPORT_RESET_METERS is 1500 meters", () => {
      expect(TELEPORT_RESET_METERS).toBe(1_500);
    });

    test("ignores a single-ping spike > 1.5 km and snaps only when the next ping confirms it", () => {
      const baseTsSec = 1_700_000_000;
      const startBus = makeBus({
        lat: 17.4399,
        lng: 78.4983,
        gpsUpdatedAt: baseTsSec,
      });

      const entry0 = ingestBusTelemetry({
        existing: undefined,
        bus: startBus,
        nowPerfMs: 1_000,
        nowWallMs: baseTsSec * 1000,
      });

      // Single-ping spike ~2.2 km north
      const spikeBus = makeBus({
        lat: 17.46,
        lng: 78.4983,
        gpsUpdatedAt: baseTsSec + 10,
      });
      const afterSpike = ingestBusTelemetry({
        existing: entry0,
        bus: spikeBus,
        nowPerfMs: 11_000,
        nowWallMs: (baseTsSec + 10) * 1000,
      });

      // Position and confirmed ping timestamp must NOT jump on an unconfirmed single spike
      expect(afterSpike.currentLat).toBeCloseTo(17.4399, 5);
      expect(afterSpike.targetLat).toBeCloseTo(17.4399, 5);
      expect(afterSpike.lastPingTsMs).toBe(baseTsSec * 1000);
      expect(afterSpike.pendingSpike).not.toBeNull();

      // Re-polling the exact same spike timestamp must still not confirm it
      const afterDuplicateSpike = ingestBusTelemetry({
        existing: afterSpike,
        bus: spikeBus,
        nowPerfMs: 15_000,
        nowWallMs: (baseTsSec + 14) * 1000,
      });
      expect(afterDuplicateSpike.currentLat).toBeCloseTo(17.4399, 5);
      expect(afterDuplicateSpike.targetLat).toBeCloseTo(17.4399, 5);

      // Second distinct ping confirming the new location (~2.25 km north) snaps cleanly
      const confirmBus = makeBus({
        lat: 17.4605,
        lng: 78.4985,
        gpsUpdatedAt: baseTsSec + 20,
      });
      const afterConfirm = ingestBusTelemetry({
        existing: afterDuplicateSpike,
        bus: confirmBus,
        nowPerfMs: 21_000,
        nowWallMs: (baseTsSec + 20) * 1000,
      });
      expect(afterConfirm.currentLat).toBeCloseTo(17.4605, 5);
      expect(afterConfirm.targetLat).toBeCloseTo(17.4605, 5);
      expect(afterConfirm.lastPingTsMs).toBe((baseTsSec + 20) * 1000);
      expect(afterConfirm.pendingSpike).toBeNull();
    });

    test("clears pending spike when the next ping returns near the original track", () => {
      const baseTsSec = 1_700_000_000;
      const entry0 = ingestBusTelemetry({
        existing: undefined,
        bus: makeBus({ lat: 17.4399, lng: 78.4983, gpsUpdatedAt: baseTsSec }),
        nowPerfMs: 1_000,
        nowWallMs: baseTsSec * 1000,
      });

      const afterSpike = ingestBusTelemetry({
        existing: entry0,
        bus: makeBus({ lat: 17.47, lng: 78.4983, gpsUpdatedAt: baseTsSec + 10 }),
        nowPerfMs: 11_000,
        nowWallMs: (baseTsSec + 10) * 1000,
      });
      expect(afterSpike.pendingSpike).not.toBeNull();

      // Normal next ping ~150 m east of original position
      const afterReturn = ingestBusTelemetry({
        existing: afterSpike,
        bus: makeBus({ lat: 17.4399, lng: 78.4997, gpsUpdatedAt: baseTsSec + 20 }),
        nowPerfMs: 21_000,
        nowWallMs: (baseTsSec + 20) * 1000,
      });
      expect(afterReturn.pendingSpike).toBeNull();
      expect(afterReturn.targetLng).toBeCloseTo(78.4997, 5);
      expect(afterReturn.lastPingTsMs).toBe((baseTsSec + 20) * 1000);
    });
  });
});
