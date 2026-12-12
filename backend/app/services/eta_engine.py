from dataclasses import dataclass
import math
import statistics
from typing import Sequence, Tuple

from app.schemas import BusStatusSeverity, MotionState

FALLBACK_SPEED_KMH = 22.0
URBAN_SPEED_FLOOR_KMH = 10.0
URBAN_SPEED_CEILING_KMH = 50.0
MIN_MOVING_PING_KMH = 3.0
SPEED_WINDOW_SIZE = 5

DELAY_DECAY_KM = 18.0
NEAR_STOP_BLEND_KM = 3.0
PASSED_STOP_TOLERANCE_KM = 0.04  # 40 meters along shape

ETA_IGNORE_DELTA_SEC = 30.0
ETA_MAX_JUMP_PER_POLL_SEC = 120.0
REROUTE_JUMP_KM = 0.8


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Calculate great-circle distance between two coordinates in kilometers."""
    r = 6371.0
    d_lat = math.radians(lat2 - lat1)
    d_lon = math.radians(lon2 - lon1)
    a = (
        math.sin(d_lat / 2) ** 2
        + math.cos(math.radians(lat1))
        * math.cos(math.radians(lat2))
        * math.sin(d_lon / 2) ** 2
    )
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def calculate_bearing(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Compute compass bearing (0-360 deg) from point 1 to point 2."""
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    d_lam = math.radians(lon2 - lon1)
    y = math.sin(d_lam) * math.cos(phi2)
    x = math.cos(phi1) * math.sin(phi2) - math.sin(phi1) * math.cos(phi2) * math.cos(
        d_lam
    )
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def compute_smoothed_speed_kmh(
    moving_speeds: Sequence[float],
    fallback_kmh: float = FALLBACK_SPEED_KMH,
) -> float:
    """Median of up to last 5 moving pings (>3 km/h), clamped to [10, 50] km/h."""
    valid = [float(s) for s in moving_speeds if s > MIN_MOVING_PING_KMH and math.isfinite(s)]
    if not valid:
        return max(URBAN_SPEED_FLOOR_KMH, min(URBAN_SPEED_CEILING_KMH, fallback_kmh))
    window = valid[-SPEED_WINDOW_SIZE:]
    med = float(statistics.median(window))
    return round(max(URBAN_SPEED_FLOOR_KMH, min(URBAN_SPEED_CEILING_KMH, med)), 1)


def compute_eta_minutes(distance_km: float, speed_kmh: float) -> int:
    """Compute ETA in minutes using smoothed urban speed (clamped >= 10 km/h)."""
    effective_speed = (
        max(URBAN_SPEED_FLOOR_KMH, min(URBAN_SPEED_CEILING_KMH, speed_kmh))
        if speed_kmh >= MIN_MOVING_PING_KMH
        else FALLBACK_SPEED_KMH
    )
    eta = round((max(0.05, distance_km) / effective_speed) * 60.0)
    return max(1, eta)


def classify_delay(delay_minutes: int) -> Tuple[str, BusStatusSeverity]:
    """Return human-readable delay status and severity token."""
    if delay_minutes <= 2:
        return ("On Time", "on_time")
    if delay_minutes <= 12:
        return ("Minor Delay", "minor_delay")
    return ("Delayed", "heavy_delay")


def classify_motion_state(speed_kmh: float) -> MotionState:
    """Classify real vehicle motion from observed speed in km/h."""
    if speed_kmh < 1.0:
        return "stopped"
    if speed_kmh <= 10.0:
        return "slow_traffic"
    return "moving"


@dataclass(frozen=True)
class ShapeVertex:
    lat: float
    lon: float
    cum_dist_km: float


@dataclass(frozen=True)
class StopEtaInput:
    stop_id: str
    name: str
    lat: float
    lon: float
    sequence: int
    scheduled_sec: int | None = None
    shape_dist_km: float | None = None


@dataclass(frozen=True)
class ComputedStopEta:
    stop_id: str
    sequence: int
    status: str  # "passed" | "current" | "upcoming"
    remaining_km: float
    stop_shape_dist_km: float
    eta_seconds: float | None
    eta_minutes: int | None
    predicted_arrival_sec: int | None
    delay_minutes: int | None
    is_realtime_prediction: bool
    is_estimated: bool


def build_polyline_from_coords(
    coords: Sequence[tuple[float, float, float | None]],
) -> list[ShapeVertex]:
    """Convert raw (lat, lon, optional_cum_dist_km) sequence into cumulative ShapeVertex list."""
    out: list[ShapeVertex] = []
    cum_km = 0.0
    prev_lat: float | None = None
    prev_lon: float | None = None
    for lat, lon, raw_cum in coords:
        if prev_lat is not None and prev_lon is not None:
            seg = haversine_km(prev_lat, prev_lon, lat, lon)
            cum_km = float(raw_cum) if raw_cum is not None and raw_cum >= cum_km else cum_km + seg
        else:
            cum_km = float(raw_cum) if raw_cum is not None else 0.0
        out.append(ShapeVertex(lat=lat, lon=lon, cum_dist_km=cum_km))
        prev_lat, prev_lon = lat, lon
    return out


def project_point_onto_shape(
    lat: float,
    lon: float,
    shape: Sequence[ShapeVertex],
) -> tuple[float, float]:
    """
    Project (lat, lon) onto ordered ShapeVertex polyline.
    Returns (projected_cum_dist_km, perpendicular_distance_km).
    """
    if not shape:
        return 0.0, 0.0
    if len(shape) == 1:
        d = haversine_km(lat, lon, shape[0].lat, shape[0].lon)
        return shape[0].cum_dist_km, d

    cos_lat = max(0.2, math.cos(math.radians(lat)))
    km_per_deg_lat = 111.32
    km_per_deg_lon = 111.32 * cos_lat

    best_err_km = float("inf")
    best_dist_km = shape[0].cum_dist_km

    px = lon * km_per_deg_lon
    py = lat * km_per_deg_lat

    for i in range(len(shape) - 1):
        a = shape[i]
        b = shape[i + 1]
        ax = a.lon * km_per_deg_lon
        ay = a.lat * km_per_deg_lat
        bx = b.lon * km_per_deg_lon
        by = b.lat * km_per_deg_lat

        dx = bx - ax
        dy = by - ay
        len2 = dx * dx + dy * dy
        if len2 <= 1e-12:
            t = 0.0
        else:
            t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / len2))

        proj_x = ax + t * dx
        proj_y = ay + t * dy
        err_km = math.hypot(px - proj_x, py - proj_y)
        if err_km < best_err_km:
            best_err_km = err_km
            seg_dist = b.cum_dist_km - a.cum_dist_km
            best_dist_km = a.cum_dist_km + t * seg_dist

    return best_dist_km, best_err_km


def _wrap_signed_delay_sec(now_sec: float, sched_sec: float) -> float:
    """Signed difference (now - sched) wrapped cleanly into [-12h, +12h] for midnight crossings."""
    diff = (now_sec % 86400.0) - (sched_sec % 86400.0)
    if diff > 43200.0:
        diff -= 86400.0
    elif diff < -43200.0:
        diff += 86400.0
    return diff


class EtaTimelineStateTracker:
    """Per-vehicle monotonic passed-stop latch + ETA display smoothing + moving speed history."""

    def __init__(self) -> None:
        self._moving_speeds: dict[str, list[float]] = {}
        self._highest_passed_seq: dict[str, tuple[str, int]] = {}
        self._prev_stop_eta_sec: dict[tuple[str, str], float] = {}
        self._prev_bus_dist: dict[str, tuple[str, float]] = {}

    def record_speed(self, bus_id: str, speed_kmh: float) -> float:
        hist = self._moving_speeds.setdefault(bus_id, [])
        if speed_kmh > MIN_MOVING_PING_KMH and math.isfinite(speed_kmh):
            hist.append(float(speed_kmh))
            if len(hist) > SPEED_WINDOW_SIZE:
                del hist[:-SPEED_WINDOW_SIZE]
        return compute_smoothed_speed_kmh(hist)

    def get_smoothed_speed(self, bus_id: str) -> float:
        return compute_smoothed_speed_kmh(self._moving_speeds.get(bus_id, ()))

    def compute_stops_eta(
        self,
        bus_id: str,
        trip_key: str,
        bus_lat: float,
        bus_lon: float,
        stops: Sequence[StopEtaInput],
        shape: Sequence[ShapeVertex] | None,
        now_epoch: float,
        now_ist_sec: float,
        smoothed_speed_kmh: float,
        vendor_tu_epoch_by_stop: dict[str, int] | None = None,
        vendor_delay_sec: float | None = None,
        bus_arrived: bool = False,
    ) -> tuple[list[ComputedStopEta], float, int, float]:
        """
        Compute live ETAs for EVERY remaining stop using:
        1. Vendor per-stop TripUpdate timestamps (primary when present & valid).
        2. Shape projection + delay propagation with 18 km exponential decay +
           speed-distance blend within next 3 km.
        3. Monotonic stop_sequence passed latch (never un-passes a passed stop).
        4. Display ETA smoothing (<30s ignored, max ±2 min/poll unless rerouted).
        """
        if not stops:
            return [], 0.0, 0, 0.0

        # Ensure polyline exists (use GTFS shape if given, otherwise ordered stops)
        active_shape: list[ShapeVertex]
        if shape and len(shape) >= 2:
            active_shape = list(shape)
        else:
            active_shape = build_polyline_from_coords(
                [(s.lat, s.lon, s.shape_dist_km) for s in stops]
            )

        bus_dist_km, _ = project_point_onto_shape(bus_lat, bus_lon, active_shape)

        # Assign every stop a monotonic shape_dist_km along the route
        stop_dists_km: list[float] = []
        last_d = 0.0
        for s in stops:
            if s.shape_dist_km is not None and s.shape_dist_km >= last_d:
                d_km = float(s.shape_dist_km)
            else:
                proj_d, _ = project_point_onto_shape(s.lat, s.lon, active_shape)
                d_km = max(last_d, proj_d)
            stop_dists_km.append(d_km)
            last_d = d_km

        # Detect clear reroute or trip change
        prev_trip_dist = self._prev_bus_dist.get(bus_id)
        rerouted = False
        if prev_trip_dist is not None:
            prev_trip, prev_d = prev_trip_dist
            if prev_trip != trip_key or abs(bus_dist_km - prev_d) > REROUTE_JUMP_KM:
                rerouted = True
                if prev_trip != trip_key:
                    self._highest_passed_seq.pop(bus_id, None)
        self._prev_bus_dist[bus_id] = (trip_key, bus_dist_km)

        # Monotonic passed-stop determination by projected shape distance & stop_sequence
        prev_latched = self._highest_passed_seq.get(bus_id)
        latched_seq = (
            prev_latched[1]
            if prev_latched is not None and prev_latched[0] == trip_key
            else -1
        )

        if bus_arrived:
            new_highest_seq = stops[-1].sequence
        else:
            new_highest_seq = latched_seq
            for idx, s in enumerate(stops):
                # Never pass the final stop unless within 40m / arrived
                if idx == len(stops) - 1:
                    continue
                if stop_dists_km[idx] <= bus_dist_km - PASSED_STOP_TOLERANCE_KM:
                    if s.sequence > new_highest_seq:
                        new_highest_seq = s.sequence

        self._highest_passed_seq[bus_id] = (trip_key, new_highest_seq)

        # Identify first unpassed stop = current/next stop
        next_idx = len(stops) - 1
        for idx, s in enumerate(stops):
            if s.sequence > new_highest_seq:
                next_idx = idx
                break

        # Compute current delay (seconds) by interpolating scheduled time at bus_dist_km
        current_delay_sec = 0.0
        sched_pts = [
            (stop_dists_km[i], float(stops[i].scheduled_sec))
            for i in range(len(stops))
            if stops[i].scheduled_sec is not None
        ]
        if sched_pts:
            if bus_dist_km <= sched_pts[0][0]:
                proj_sched = sched_pts[0][1]
            elif bus_dist_km >= sched_pts[-1][0]:
                proj_sched = sched_pts[-1][1]
            else:
                proj_sched = sched_pts[0][1]
                for i in range(len(sched_pts) - 1):
                    d0, t0 = sched_pts[i]
                    d1, t1 = sched_pts[i + 1]
                    if d0 <= bus_dist_km <= d1:
                        frac = (bus_dist_km - d0) / max(1e-6, d1 - d0)
                        proj_sched = t0 + frac * (t1 - t0)
                        break
            current_delay_sec = _wrap_signed_delay_sec(now_ist_sec, proj_sched)
        elif vendor_delay_sec is not None:
            current_delay_sec = float(vendor_delay_sec)

        tu_map = vendor_tu_epoch_by_stop or {}
        eff_speed = max(URBAN_SPEED_FLOOR_KMH, min(URBAN_SPEED_CEILING_KMH, smoothed_speed_kmh))

        results: list[ComputedStopEta] = []
        prev_upcoming_eta_sec = 0.0

        for idx, s in enumerate(stops):
            is_passed = (idx < next_idx) or (bus_arrived and idx == len(stops) - 1 and False)
            if bus_arrived and idx < len(stops) - 1:
                is_passed = True

            if is_passed:
                results.append(
                    ComputedStopEta(
                        stop_id=s.stop_id,
                        sequence=s.sequence,
                        status="passed",
                        remaining_km=0.0,
                        stop_shape_dist_km=round(stop_dists_km[idx], 3),
                        eta_seconds=0.0,
                        eta_minutes=0,
                        predicted_arrival_sec=None,
                        delay_minutes=None,
                        is_realtime_prediction=False,
                        is_estimated=False,
                    )
                )
                continue

            status = "current" if idx == next_idx else "upcoming"
            remaining_km = max(0.0, stop_dists_km[idx] - bus_dist_km)

            # 1. Primary source: Vendor per-stop TripUpdate ETA if available & fresh
            tu_epoch = tu_map.get(s.stop_id)
            is_rt = False
            raw_eta_sec: float | None = None
            if tu_epoch is not None and tu_epoch > now_epoch - 30.0:
                raw_eta_sec = max(0.0, float(tu_epoch) - now_epoch)
                is_rt = True
            else:
                # 2. Computed Gamyam-style ETA for every remaining stop
                speed_eta_sec = (remaining_km / eff_speed) * 3600.0
                if s.scheduled_sec is not None:
                    decay = math.exp(-remaining_km / DELAY_DECAY_KM)
                    prop_delay = current_delay_sec * decay
                    delay_eta_sec = max(
                        0.0,
                        (float(s.scheduled_sec) + prop_delay) - now_ist_sec,
                    )
                    # Wrap-around correction if past midnight difference occurred
                    if delay_eta_sec > 43200.0:
                        delay_eta_sec = speed_eta_sec
                    if remaining_km <= NEAR_STOP_BLEND_KM:
                        w_speed = max(0.25, 1.0 - (remaining_km / NEAR_STOP_BLEND_KM))
                        raw_eta_sec = w_speed * speed_eta_sec + (1.0 - w_speed) * delay_eta_sec
                    else:
                        raw_eta_sec = delay_eta_sec
                else:
                    raw_eta_sec = speed_eta_sec

            # Enforce non-decreasing ETA along ordered upcoming stops
            if raw_eta_sec is not None:
                raw_eta_sec = max(prev_upcoming_eta_sec, raw_eta_sec)
                if idx > next_idx and raw_eta_sec == prev_upcoming_eta_sec and remaining_km > 0.05:
                    raw_eta_sec += 30.0

                # Smooth displayed ETA (<30s ignored, <= +-2 min/poll unless rerouted)
                smooth_key = (bus_id, s.stop_id)
                prev_disp = None if rerouted else self._prev_stop_eta_sec.get(smooth_key)
                if prev_disp is not None:
                    diff = raw_eta_sec - prev_disp
                    if abs(diff) < ETA_IGNORE_DELTA_SEC:
                        smoothed_sec = prev_disp
                    elif diff > ETA_MAX_JUMP_PER_POLL_SEC:
                        smoothed_sec = prev_disp + ETA_MAX_JUMP_PER_POLL_SEC
                    elif diff < -ETA_MAX_JUMP_PER_POLL_SEC:
                        smoothed_sec = max(0.0, prev_disp - ETA_MAX_JUMP_PER_POLL_SEC)
                    else:
                        smoothed_sec = raw_eta_sec
                else:
                    smoothed_sec = raw_eta_sec

                smoothed_sec = max(prev_upcoming_eta_sec, smoothed_sec)
                self._prev_stop_eta_sec[smooth_key] = smoothed_sec
                prev_upcoming_eta_sec = smoothed_sec

                eta_mins = max(0, int(round(smoothed_sec / 60.0)))
                pred_ist_sec = int(round((now_ist_sec + smoothed_sec) % 86400))
                delay_mins: int | None = None
                if s.scheduled_sec is not None:
                    delay_mins = int(
                        round(
                            _wrap_signed_delay_sec(
                                now_ist_sec + smoothed_sec, float(s.scheduled_sec)
                            )
                            / 60.0
                        )
                    )
                is_estimated = not is_rt and eta_mins > 20
            else:
                smoothed_sec = None
                eta_mins = None
                pred_ist_sec = None
                delay_mins = None
                is_estimated = False

            results.append(
                ComputedStopEta(
                    stop_id=s.stop_id,
                    sequence=s.sequence,
                    status=status,
                    remaining_km=round(remaining_km, 2),
                    stop_shape_dist_km=round(stop_dists_km[idx], 3),
                    eta_seconds=smoothed_sec,
                    eta_minutes=eta_mins,
                    predicted_arrival_sec=pred_ist_sec,
                    delay_minutes=delay_mins,
                    is_realtime_prediction=is_rt,
                    is_estimated=is_estimated,
                )
            )

        # Progress ratio along stops (for placing the bus icon between passed and next stop)
        progress_ratio = float(next_idx)
        if next_idx > 0:
            prev_d = stop_dists_km[next_idx - 1]
            next_d = stop_dists_km[next_idx]
            if next_d > prev_d + 1e-4:
                frac = max(0.05, min(0.95, (bus_dist_km - prev_d) / (next_d - prev_d)))
                progress_ratio = round((next_idx - 1) + frac, 2)
            else:
                progress_ratio = float(next_idx)

        return results, round(bus_dist_km, 3), next_idx, progress_ratio


eta_timeline_tracker = EtaTimelineStateTracker()
