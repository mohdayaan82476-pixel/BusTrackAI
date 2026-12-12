import math
from pathlib import Path
import sys
import unittest

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.services.eta_engine import (
    DELAY_DECAY_KM,
    EtaTimelineStateTracker,
    ShapeVertex,
    StopEtaInput,
    build_polyline_from_coords,
    compute_smoothed_speed_kmh,
)


def _make_corridor_stops() -> tuple[list[StopEtaInput], list[ShapeVertex]]:
    # 5 stops spaced ~4 km apart along Hyderabad corridor (0 -> 16 km total)
    coords = [
        (17.4000, 78.4000),  # 0 km
        (17.4360, 78.4000),  # ~4.0 km
        (17.4720, 78.4000),  # ~8.0 km
        (17.5080, 78.4000),  # ~12.0 km
        (17.5440, 78.4000),  # ~16.0 km
    ]
    # Scheduled times starting 5:00 PM (17:00), 12 mins per 4km leg
    base_sec = 17 * 3600
    stops: list[StopEtaInput] = []
    poly_in: list[tuple[float, float, float | None]] = []
    for i, (lat, lon) in enumerate(coords):
        stops.append(
            StopEtaInput(
                stop_id=f"ST_{i+1}",
                name=f"Stop {i+1}",
                lat=lat,
                lon=lon,
                sequence=i + 1,
                scheduled_sec=base_sec + i * 12 * 60,
                shape_dist_km=i * 4.0,
            )
        )
        poly_in.append((lat, lon, i * 4.0))
    return stops, build_polyline_from_coords(poly_in)


class EtaEngineTests(unittest.TestCase):
    def test_bus_ahead_of_schedule(self) -> None:
        tracker = EtaTimelineStateTracker()
        stops, shape = _make_corridor_stops()
        # Bus is at Stop 2 (4 km), scheduled at Stop 2 = 17:12:00, now = 17:07:00 (5 min early!)
        now_ist = 17 * 3600 + 7 * 60
        computed, _, next_idx, _ = tracker.compute_stops_eta(
            bus_id="b-early",
            trip_key="T1",
            bus_lat=stops[1].lat + 0.002,  # slightly past Stop 2
            bus_lon=stops[1].lon,
            stops=stops,
            shape=shape,
            now_epoch=1_700_000_000.0,
            now_ist_sec=float(now_ist),
            smoothed_speed_kmh=24.0,
        )
        self.assertEqual(computed[0].status, "passed")
        self.assertEqual(computed[1].status, "passed")
        self.assertGreaterEqual(next_idx, 2)
        # Future stop ETAs are computed and negative delay (ahead of schedule) propagates
        self.assertIsNotNone(computed[2].eta_minutes)
        self.assertLess(computed[4].delay_minutes or 0, 0)

    def test_bus_20_min_late_propagates_with_decay(self) -> None:
        tracker = EtaTimelineStateTracker()
        stops, shape = _make_corridor_stops()
        # Bus at Stop 2 (4 km, sched 17:12), actual now = 17:32 (20 min late!)
        now_ist = 17 * 3600 + 32 * 60
        computed, bus_d, next_idx, _ = tracker.compute_stops_eta(
            bus_id="b-late",
            trip_key="T2",
            bus_lat=stops[1].lat + 0.001,
            bus_lon=stops[1].lon,
            stops=stops,
            shape=shape,
            now_epoch=1_700_000_000.0,
            now_ist_sec=float(now_ist),
            smoothed_speed_kmh=20.0,
        )
        self.assertEqual(next_idx, 2)
        # Remaining stop 5 is ~12 km ahead -> delay decays smoothly (< 20 min)!
        near_delay = computed[2].delay_minutes
        far_delay = computed[4].delay_minutes
        self.assertIsNotNone(near_delay)
        self.assertIsNotNone(far_delay)
        self.assertGreater(near_delay, 10)
        self.assertLess(far_delay, near_delay)

        # Verify explicit 15km decay formula magnitude: exp(-15 / 18) < 0.45
        self.assertLess(math.exp(-15.0 / DELAY_DECAY_KM), 0.45)

    def test_stopped_bus_still_computes_etas(self) -> None:
        tracker = EtaTimelineStateTracker()
        stops, shape = _make_corridor_stops()
        now_ist = 17 * 3600 + 15 * 60
        computed, _, _, _ = tracker.compute_stops_eta(
            bus_id="b-stop",
            trip_key="T3",
            bus_lat=stops[1].lat + 0.005,
            bus_lon=stops[1].lon,
            stops=stops,
            shape=shape,
            now_epoch=1_700_000_000.0,
            now_ist_sec=float(now_ist),
            smoothed_speed_kmh=tracker.get_smoothed_speed("b-stop"),
        )
        for item in computed[2:]:
            self.assertIsNotNone(item.eta_minutes)
            self.assertGreater(item.eta_minutes, 0)

    def test_missing_speed_uses_urban_smoothed_floor_without_zero_division(self) -> None:
        self.assertGreaterEqual(compute_smoothed_speed_kmh([]), 10.0)
        self.assertGreaterEqual(compute_smoothed_speed_kmh([0.0, 0.0, 1.5]), 10.0)
        self.assertLessEqual(compute_smoothed_speed_kmh([85.0, 90.0]), 50.0)

    def test_delay_decay_over_15km(self) -> None:
        near_decay = math.exp(-1.0 / DELAY_DECAY_KM)
        far_decay = math.exp(-15.0 / DELAY_DECAY_KM)
        self.assertLess(far_decay, near_decay * 0.5)
        self.assertLess(far_decay, 0.45)

    def test_bus_between_stops_and_monotonic_passed_latch(self) -> None:
        tracker = EtaTimelineStateTracker()
        stops, shape = _make_corridor_stops()
        now_ist = 17 * 3600 + 18 * 60
        # Midpoint between Stop 2 (4 km) and Stop 3 (8 km) -> ~6 km
        mid_lat = (stops[1].lat + stops[2].lat) / 2.0
        comp1, _, next1, prog1 = tracker.compute_stops_eta(
            bus_id="b-mid",
            trip_key="T4",
            bus_lat=mid_lat,
            bus_lon=stops[1].lon,
            stops=stops,
            shape=shape,
            now_epoch=1_700_000_000.0,
            now_ist_sec=float(now_ist),
            smoothed_speed_kmh=24.0,
        )
        self.assertEqual(next1, 2)
        self.assertGreater(prog1, 1.0)
        self.assertLess(prog1, 2.0)
        self.assertEqual(comp1[1].status, "passed")

        # GPS jitters backward slightly before Stop 2 -> Stop 2 MUST stay passed!
        comp2, _, next2, _ = tracker.compute_stops_eta(
            bus_id="b-mid",
            trip_key="T4",
            bus_lat=stops[1].lat - 0.005,
            bus_lon=stops[1].lon,
            stops=stops,
            shape=shape,
            now_epoch=1_700_000_015.0,
            now_ist_sec=float(now_ist + 15),
            smoothed_speed_kmh=24.0,
        )
        self.assertEqual(comp2[1].status, "passed")
        self.assertGreaterEqual(next2, 2)

    def test_last_stop_arrived(self) -> None:
        tracker = EtaTimelineStateTracker()
        stops, shape = _make_corridor_stops()
        now_ist = 17 * 3600 + 48 * 60
        comp, _, next_idx, _ = tracker.compute_stops_eta(
            bus_id="b-end",
            trip_key="T5",
            bus_lat=stops[-1].lat,
            bus_lon=stops[-1].lon,
            stops=stops,
            shape=shape,
            now_epoch=1_700_000_000.0,
            now_ist_sec=float(now_ist),
            smoothed_speed_kmh=10.0,
            bus_arrived=True,
        )
        self.assertEqual(next_idx, len(stops) - 1)
        self.assertEqual(comp[-1].eta_minutes, 0)
        for s in comp[:-1]:
            self.assertEqual(s.status, "passed")

    def test_eta_smoothing_ignores_under_30s_and_clamps_2min(self) -> None:
        tracker = EtaTimelineStateTracker()
        stops, shape = _make_corridor_stops()
        now_epoch = 1_700_000_000.0
        now_ist = 17 * 3600 + 5 * 60
        # Vendor TU predicts 10 min (600s) for Stop 2
        c1, _, _, _ = tracker.compute_stops_eta(
            bus_id="b-smooth",
            trip_key="T6",
            bus_lat=stops[0].lat + 0.002,
            bus_lon=stops[0].lon,
            stops=stops,
            shape=shape,
            now_epoch=now_epoch,
            now_ist_sec=float(now_ist),
            smoothed_speed_kmh=22.0,
            vendor_tu_epoch_by_stop={"ST_2": int(now_epoch + 600)},
        )
        self.assertEqual(c1[1].eta_minutes, 10)

        # Next poll: TU shifts by +20s (<30s) -> stays smoothed at 600s (10m)
        c2, _, _, _ = tracker.compute_stops_eta(
            bus_id="b-smooth",
            trip_key="T6",
            bus_lat=stops[0].lat + 0.0021,
            bus_lon=stops[0].lon,
            stops=stops,
            shape=shape,
            now_epoch=now_epoch + 15,
            now_ist_sec=float(now_ist + 15),
            smoothed_speed_kmh=22.0,
            vendor_tu_epoch_by_stop={"ST_2": int(now_epoch + 15 + 620)},
        )
        self.assertEqual(c2[1].eta_minutes, 10)

        # Next poll: TU jumps +600s -> clamped to max +2 min (720s = 12m)
        c3, _, _, _ = tracker.compute_stops_eta(
            bus_id="b-smooth",
            trip_key="T6",
            bus_lat=stops[0].lat + 0.0022,
            bus_lon=stops[0].lon,
            stops=stops,
            shape=shape,
            now_epoch=now_epoch + 30,
            now_ist_sec=float(now_ist + 30),
            smoothed_speed_kmh=22.0,
            vendor_tu_epoch_by_stop={"ST_2": int(now_epoch + 30 + 1200)},
        )
        self.assertEqual(c3[1].eta_minutes, 12)


if __name__ == "__main__":
    unittest.main()
