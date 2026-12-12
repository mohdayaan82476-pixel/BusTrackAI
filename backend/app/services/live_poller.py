import asyncio
from collections import deque
from datetime import datetime, timedelta, timezone
import logging
import re
import time
from typing import Literal
from zoneinfo import ZoneInfo

from google.transit import gtfs_realtime_pb2
import httpx
from sqlalchemy import func

from app.config import settings
from app.database import SessionLocal
from app.models import GtfsRoute, GtfsStop, GtfsStopTime, GtfsTrip, VehicleLog
from app.schemas import BusStopOut, BusTelemetryOut, FeedAuditOut, LatLngOut, MotionState, ServiceType
from app.services.eta_engine import (
    classify_delay,
    classify_motion_state,
    compute_eta_minutes,
    eta_timeline_tracker,
    haversine_km,
)
from app.services.hyderabad_simulator import HyderabadSimulator
from app.services.ml_predictor import ml_predictor

logger = logging.getLogger("smartbus.poller")

# Strict real-time enforcement: NEVER fall back to fake/simulated buses by default
ALLOW_SIMULATOR_FALLBACK = False

# Strict Greater Hyderabad metropolitan bounding box
HYD_MIN_LAT = 17.15
HYD_MAX_LAT = 17.70
HYD_MIN_LON = 78.15
HYD_MAX_LON = 78.80

HYD_DEFAULT_LAT = 17.4375
HYD_DEFAULT_LON = 78.4483

# 4-stage live filter thresholds
MAX_GPS_AGE_SECONDS = 300
SCHEDULE_GRACE_BEFORE_SEC = 20 * 60
SCHEDULE_GRACE_AFTER_SEC = 35 * 60
PARKED_WINDOW_SEC = 360.0
PARKED_MIN_MOVE_M = 25.0
RECENT_SIGNAL_RETENTION_SEC = 900.0
ENDED_MISSING_THRESHOLD_SEC = 600.0

try:
    IST_TZ = ZoneInfo("Asia/Kolkata")
except Exception:
    IST_TZ = timezone(timedelta(hours=5, minutes=30))


def _in_hyderabad(lat: float, lon: float) -> bool:
    if lat == 0.0 and lon == 0.0:
        return False
    return HYD_MIN_LAT <= lat <= HYD_MAX_LAT and HYD_MIN_LON <= lon <= HYD_MAX_LON


def _parse_gtfs_time_seconds(raw_time: str | None) -> int | None:
    if not raw_time:
        return None
    parts = raw_time.strip().split(":")
    if len(parts) < 2:
        return None
    try:
        h = int(parts[0])
        m = int(parts[1])
        s = int(parts[2]) if len(parts) > 2 else 0
    except ValueError:
        return None
    return h * 3600 + m * 60 + s


def _format_ist_12h(seconds_since_midnight: int) -> str:
    wrapped = seconds_since_midnight % 86400
    hour24 = wrapped // 3600
    minute = (wrapped % 3600) // 60
    suffix = "AM" if hour24 < 12 else "PM"
    hour12 = hour24 % 12
    if hour12 == 0:
        hour12 = 12
    return f"{hour12}:{minute:02d} {suffix}"


def classify_service_type(
    route_short_name: str,
    route_long_name: str = "",
    origin: str = "",
    destination: str = "",
) -> ServiceType:
    short_up = (route_short_name or "").strip().upper()
    full_up = f"{route_short_name} {route_long_name} {origin} {destination}".upper()
    if short_up.startswith(("AJ", "AL", "AM", "AP", "AS", "AC-")) or any(
        kw in full_up for kw in ("PUSHPAK", "AIRPORT", "RGIA", "SHAMSHABAD")
    ):
        return "pushpak"
    if (
        short_up.startswith(("E-", "AC"))
        or re.search(r"\b(EXP|EXPRESS|ME|MD|AC|DELUXE|METRO)\b", full_up)
        or (
            len(short_up) >= 2
            and short_up[-1] in ("X", "D", "H")
            and any(ch.isdigit() for ch in short_up)
        )
    ):
        return "express"
    return "ordinary"


class LiveBusPoller:
    """Polls TGSRTC GTFS-RT feeds every 15s and applies strict 4-stage live verification."""

    def __init__(self) -> None:
        self._simulator = HyderabadSimulator()
        self._cached_buses: list[BusTelemetryOut] = []
        self._cache_expires_at: float = 0.0
        self._source: Literal["live_tgsrtc", "simulator"] = "live_tgsrtc"
        self._last_poll_at: str | None = None
        self._last_log_mono: float = 0.0

        # In-memory static GTFS lookup tables loaded from SQLite
        self._routes: dict[str, tuple[str, str, str, str]] = {}
        self._trips: dict[str, str] = {}
        self._trip_windows: dict[str, tuple[int, int]] = {}
        self._stops: dict[str, tuple[str, float, float]] = {}
        self._hyd_stops: list[tuple[str, str, float, float]] = []

        # Live TripUpdate predicted timestamps keyed by trip_id
        self._trip_update_stop_times: dict[str, dict[str, int]] = {}
        self._trip_update_seq: dict[str, list[tuple[str, int | None, int | None]]] = {}

        # Previous (lat, lon, obs_ts, mono_ts), motion cache, and rolling 6-min history
        self._prev_positions: dict[str, tuple[float, float, float, float]] = {}
        self._last_motion: dict[str, tuple[float, MotionState]] = {}
        self._zero_speed_streaks: dict[str, int] = {}
        self._position_history: dict[str, deque[tuple[float, float, float]]] = {}
        self._known_bus_meta: dict[str, BusTelemetryOut] = {}
        self._recent_signal_buses: dict[str, tuple[BusTelemetryOut, float, bool]] = {}

        self._last_audit: FeedAuditOut = FeedAuditOut(
            checkedAtIST=datetime.now(IST_TZ).strftime("%Y-%m-%d %H:%M:%S IST"),
            feedHeaderAgeSec=None,
            totalRawEntities=0,
            inHyderabadBounds=0,
            droppedMissingOrZeroGps=0,
            droppedStaleGps=0,
            droppedUnmappedRouteOrTrip=0,
            droppedExpiredSchedule=0,
            droppedEarlySchedule=0,
            droppedParkedGhost=0,
            verifiedLiveOnRoad=0,
            allowSimulatorFallback=ALLOW_SIMULATOR_FALLBACK
            or settings.allow_simulator_fallback,
            sampleVerified=[],
        )

        self._task: asyncio.Task[None] | None = None
        self._stop_event = asyncio.Event()

    @property
    def source(self) -> Literal["live_tgsrtc", "simulator"]:
        return self._source

    @property
    def last_poll_at(self) -> str | None:
        return self._last_poll_at

    def get_feed_audit(self) -> FeedAuditOut:
        return self._last_audit

    def get_realtime_stop_predictions(self, trip_id: str | None) -> dict[str, int]:
        if not trip_id:
            return {}
        return self._trip_update_stop_times.get(trip_id, {})

    def load_gtfs_cache_from_db(self) -> int:
        """Load static GTFS routes, trips, schedule windows, and stops into memory."""
        with SessionLocal() as db:
            routes = db.query(GtfsRoute).all()
            stops = db.query(GtfsStop).all()
            trips = db.query(GtfsTrip.trip_id, GtfsTrip.route_id).all()
            win_rows = (
                db.query(
                    GtfsStopTime.trip_id,
                    func.min(func.coalesce(GtfsStopTime.departure_time, GtfsStopTime.arrival_time)),
                    func.max(func.coalesce(GtfsStopTime.arrival_time, GtfsStopTime.departure_time)),
                )
                .group_by(GtfsStopTime.trip_id)
                .all()
            )

        self._routes = {
            r.route_id: (
                r.route_short_name,
                r.route_long_name,
                r.origin,
                r.destination,
            )
            for r in routes
        }
        self._trips = {tid: rid for tid, rid in trips}
        windows: dict[str, tuple[int, int]] = {}
        for tid, raw_start, raw_end in win_rows:
            s_sec = _parse_gtfs_time_seconds(raw_start)
            e_sec = _parse_gtfs_time_seconds(raw_end)
            if s_sec is not None and e_sec is not None:
                if e_sec < s_sec:
                    e_sec += 86400
                windows[tid] = (s_sec, e_sec)
        self._trip_windows = windows
        self._stops = {s.stop_id: (s.stop_name, s.lat, s.lon) for s in stops}
        self._hyd_stops = [
            (s.stop_id, s.stop_name, s.lat, s.lon)
            for s in stops
            if _in_hyderabad(s.lat, s.lon)
        ]
        return len(self._routes)

    async def start(self) -> None:
        self.load_gtfs_cache_from_db()
        # Perform an immediate initial poll so first HTTP request is warm
        await self.poll_once()
        self._stop_event.clear()
        self._task = asyncio.create_task(self._poll_loop())

    async def stop(self) -> None:
        self._stop_event.set()
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass

    async def _poll_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                await asyncio.wait_for(
                    self._stop_event.wait(),
                    timeout=float(settings.poll_interval_seconds),
                )
            except asyncio.TimeoutError:
                await self.poll_once()

    def _nearest_hyd_stop(self, lat: float, lon: float) -> tuple[str, str, float, float]:
        if not self._hyd_stops:
            return ("hyd-center", "Ameerpet Metro", HYD_DEFAULT_LAT, HYD_DEFAULT_LON)
        # Fast squared-distance scan across Hyderabad stops
        best = self._hyd_stops[0]
        best_d2 = (best[2] - lat) ** 2 + (best[3] - lon) ** 2
        for candidate in self._hyd_stops[1:]:
            d2 = (candidate[2] - lat) ** 2 + (candidate[3] - lon) ** 2
            if d2 < best_d2:
                best = candidate
                best_d2 = d2
        return best

    def _resolve_motion_telemetry(
        self,
        bus_id: str,
        lat: float,
        lon: float,
        feed_speed_kmh: float,
        veh_timestamp: float | None,
        now_epoch: float,
        now_mono: float,
    ) -> tuple[float, MotionState]:
        """Compute true live speed & motionState from >= 8m haversine displacement."""
        has_feed_ts = bool(veh_timestamp and veh_timestamp > 0)
        obs_ts = float(veh_timestamp) if has_feed_ts else now_epoch
        prev = self._prev_positions.get(bus_id)

        if prev is None or (now_mono - prev[3]) > 600.0:
            self._prev_positions[bus_id] = (lat, lon, obs_ts, now_mono)
            if has_feed_ts and (now_epoch - obs_ts) >= 75.0:
                res: tuple[float, MotionState] = (0.0, "stopped")
            elif 1.0 <= feed_speed_kmh <= 90.0:
                speed = round(feed_speed_kmh, 1)
                res = (speed, classify_motion_state(speed))
            else:
                res = (0.0, "stopped")
            self._last_motion[bus_id] = res
            return res

        prev_lat, prev_lon, prev_obs_ts, prev_mono = prev

        # If GTFS-RT returned the exact same GPS fix timestamp (feed refreshes ~25-30s),
        # keep last verified motion state for up to 75s instead of falsely marking stopped.
        if has_feed_ts and obs_ts <= prev_obs_ts:
            if (now_epoch - obs_ts) >= 75.0:
                res = (0.0, "stopped")
                self._last_motion[bus_id] = res
                return res
            return self._last_motion.get(bus_id, (0.0, "stopped"))

        self._prev_positions[bus_id] = (lat, lon, obs_ts, now_mono)
        dist_km = haversine_km(prev_lat, prev_lon, lat, lon)
        dist_m = dist_km * 1000.0

        if dist_m < 8.0:
            streak = self._zero_speed_streaks.get(bus_id, 0) + 1
            self._zero_speed_streaks[bus_id] = streak
            if streak >= 3:
                res = (0.0, "stopped")
                self._last_motion[bus_id] = res
                return res
            _prev_speed, prev_state = self._last_motion.get(bus_id, (0.0, "moving"))
            return (0.0, prev_state if prev_state != "stopped" else "moving")

        self._zero_speed_streaks[bus_id] = 0

        dt_sec = (
            obs_ts - prev_obs_ts if obs_ts > prev_obs_ts else (now_mono - prev_mono)
        )
        dt_sec = max(1.0, min(600.0, dt_sec))
        disp_speed_kmh = round((dist_km / dt_sec) * 3600.0, 1)

        if 1.0 <= disp_speed_kmh <= 85.0:
            speed = disp_speed_kmh
        elif 1.0 <= feed_speed_kmh <= 85.0:
            speed = round(feed_speed_kmh, 1)
        elif disp_speed_kmh > 85.0:
            speed = 85.0
        else:
            # Moved >= 8m over a long interval without valid feed speed
            speed = 1.0

        res = (speed, classify_motion_state(speed))
        self._last_motion[bus_id] = res
        return res

    def _update_rolling_history_is_parked_ghost(
        self,
        bus_id: str,
        obs_ts: float,
        lat: float,
        lon: float,
        now_epoch: float,
        speed_kmh: float,
        mid_route_scheduled: bool,
        has_fresh_tu: bool,
    ) -> bool:
        """Maintain rolling 6-min GPS history; drop stationary ghosts unless mid-route with TU."""
        hist = self._position_history.setdefault(bus_id, deque())
        if not hist or abs(obs_ts - hist[-1][0]) >= 1.0 or (
            hist[-1][1] != lat or hist[-1][2] != lon
        ):
            hist.append((obs_ts, lat, lon))

        cutoff = now_epoch - PARKED_WINDOW_SEC
        while len(hist) > 2 and hist[0][0] < cutoff:
            hist.popleft()

        if len(hist) < 2 or speed_kmh > 1.0:
            return False

        span_sec = hist[-1][0] - hist[0][0]
        if span_sec < 300.0:
            return False

        origin_lat, origin_lon = hist[0][1], hist[0][2]
        max_disp_m = max(
            haversine_km(origin_lat, origin_lon, p[1], p[2]) * 1000.0 for p in hist
        )
        if max_disp_m < PARKED_MIN_MOVE_M and not (mid_route_scheduled and has_fresh_tu):
            return True
        return False

    async def poll_once(self) -> None:
        now_iso = datetime.now(timezone.utc).isoformat()
        now_epoch = time.time()
        now_mono = time.monotonic()
        now_ist_dt = datetime.fromtimestamp(now_epoch, tz=IST_TZ)
        now_ist_sec = (
            now_ist_dt.hour * 3600 + now_ist_dt.minute * 60 + now_ist_dt.second
        )
        checked_at_ist = now_ist_dt.strftime("%Y-%m-%d %H:%M:%S IST")
        sim_allowed = ALLOW_SIMULATOR_FALLBACK or settings.allow_simulator_fallback

        if sim_allowed and settings.mock_mode.lower() == "true":
            self._activate_simulator(now_iso, now_mono)
            return

        total_raw_entities = 0
        in_hyd_bounds = 0
        dropped_missing_or_zero_gps = 0
        dropped_stale_gps = 0
        dropped_unmapped_route_or_trip = 0
        dropped_expired_schedule = 0
        dropped_early_schedule = 0
        dropped_parked_ghost = 0
        feed_header_age_sec: float | None = None

        try:
            async with httpx.AsyncClient(
                timeout=10.0,
                headers={"User-Agent": "SmartBusAI/1.0"},
            ) as client:
                vp_resp, tu_resp = await asyncio.gather(
                    client.get(settings.tgsrtc_vehicle_positions_url),
                    client.get(settings.tgsrtc_trip_updates_url),
                    return_exceptions=True,
                )

            if isinstance(vp_resp, Exception) or vp_resp.status_code != 200:
                raise RuntimeError("Vehicle positions feed unavailable")

            vp_feed = gtfs_realtime_pb2.FeedMessage()
            vp_feed.ParseFromString(vp_resp.content)
            if vp_feed.header.timestamp:
                feed_header_age_sec = round(
                    max(0.0, now_epoch - float(vp_feed.header.timestamp)), 1
                )

            # Parse trip_updates.pb for real-time delay & future predicted stop arrivals
            trip_delays: dict[str, int] = {}
            trip_stops: dict[str, list[tuple[str, int | None, int | None]]] = {}
            trip_future_stop_times: dict[str, dict[str, int]] = {}
            if not isinstance(tu_resp, Exception) and tu_resp.status_code == 200:
                tu_feed = gtfs_realtime_pb2.FeedMessage()
                tu_feed.ParseFromString(tu_resp.content)
                for entity in tu_feed.entity:
                    if not entity.HasField("trip_update"):
                        continue
                    tu = entity.trip_update
                    tid = tu.trip.trip_id
                    if not tid:
                        continue
                    stop_seq: list[tuple[str, int | None, int | None]] = []
                    future_map: dict[str, int] = {}
                    for stu in tu.stop_time_update:
                        delay_sec = (
                            stu.arrival.delay
                            if stu.HasField("arrival")
                            else (
                                stu.departure.delay
                                if stu.HasField("departure")
                                else None
                            )
                        )
                        pred_ts: int | None = None
                        if stu.HasField("arrival") and stu.arrival.time > 0:
                            pred_ts = int(stu.arrival.time)
                        elif stu.HasField("departure") and stu.departure.time > 0:
                            pred_ts = int(stu.departure.time)

                        if tid not in trip_delays and delay_sec is not None:
                            trip_delays[tid] = max(0, int(delay_sec // 60))
                        if stu.stop_id:
                            stop_seq.append((stu.stop_id, delay_sec, pred_ts))
                            if pred_ts is not None and pred_ts > now_epoch:
                                future_map[stu.stop_id] = pred_ts
                    if stop_seq:
                        trip_stops[tid] = stop_seq
                    if future_map:
                        trip_future_stop_times[tid] = future_map

            self._trip_update_stop_times = trip_future_stop_times
            self._trip_update_seq = trip_stops

            parsed_buses: list[BusTelemetryOut] = []
            sample_verified: list[dict[str, object]] = []

            for entity in vp_feed.entity:
                if not entity.HasField("vehicle"):
                    continue
                total_raw_entities += 1
                veh = entity.vehicle

                # Check 2a: Valid coordinates & Greater Hyderabad bounds
                if not veh.HasField("position"):
                    dropped_missing_or_zero_gps += 1
                    continue
                lat = float(veh.position.latitude)
                lon = float(veh.position.longitude)
                if lat == 0.0 and lon == 0.0:
                    dropped_missing_or_zero_gps += 1
                    continue
                if not _in_hyderabad(lat, lon):
                    continue
                in_hyd_bounds += 1

                # Check 1 (CRITICAL): Strictly inspect per-entity vehicle.timestamp <= 180s
                veh_ts_raw = int(veh.timestamp) if veh.timestamp else 0
                if veh_ts_raw <= 0:
                    dropped_missing_or_zero_gps += 1
                    continue
                gps_age_sec = int(max(0.0, now_epoch - float(veh_ts_raw)))
                if (now_epoch - float(veh_ts_raw)) > MAX_GPS_AGE_SECONDS:
                    dropped_stale_gps += 1
                    continue

                # Check 2b: Valid route_id or trip_id mapped in smartbus.db
                trip_id = (
                    veh.trip.trip_id.strip()
                    if veh.HasField("trip") and veh.trip.trip_id
                    else ""
                )
                route_id = (
                    veh.trip.route_id.strip()
                    if veh.HasField("trip") and veh.trip.route_id
                    else ""
                )
                if not route_id and trip_id in self._trips:
                    route_id = self._trips[trip_id]

                has_mapped_route = route_id in self._routes
                has_mapped_trip = trip_id in self._trips
                if not (has_mapped_route or has_mapped_trip):
                    dropped_unmapped_route_or_trip += 1
                    continue

                # Check 3: Strict IST trip schedule window check
                future_tu_map = trip_future_stop_times.get(trip_id, {})
                has_fresh_tu = len(future_tu_map) > 0
                sched_win = self._trip_windows.get(trip_id) if trip_id else None
                scheduled_start_ist: str | None = None
                scheduled_end_ist: str | None = None
                mid_route_scheduled = False

                if sched_win is not None:
                    start_sec, end_sec = sched_win
                    scheduled_start_ist = _format_ist_12h(start_sec)
                    scheduled_end_ist = _format_ist_12h(end_sec)
                    eff_now = now_ist_sec
                    if now_ist_sec < 4 * 3600 and start_sec >= 12 * 3600:
                        eff_now += 86400
                    if eff_now > end_sec + SCHEDULE_GRACE_AFTER_SEC:
                        dropped_expired_schedule += 1
                        continue
                    if eff_now < start_sec - SCHEDULE_GRACE_BEFORE_SEC:
                        dropped_early_schedule += 1
                        continue
                    mid_route_scheduled = start_sec <= eff_now <= end_sec
                elif not has_fresh_tu:
                    # Mapped route without active schedule row or future TripUpdate cannot verify
                    dropped_expired_schedule += 1
                    continue

                route_meta = self._routes.get(route_id)
                if route_meta:
                    route_num, route_long, origin, destination = route_meta
                    route_name = f"{origin} → {destination}"
                else:
                    route_num = route_id.replace("tgc-", "").split("-")[0].upper()[:10]
                    route_long = f"TGSRTC {route_num}"
                    route_name = route_long
                    origin = "Hyderabad"
                    destination = route_num

                svc_type = classify_service_type(
                    route_short_name=route_num,
                    route_long_name=route_long,
                    origin=origin,
                    destination=destination,
                )
                is_night_svc = now_ist_dt.hour >= 23 or now_ist_dt.hour < 5

                bus_id = str(veh.vehicle.id or entity.id or route_num)
                plate = veh.vehicle.license_plate or veh.vehicle.label or bus_id
                feed_speed_ms = float(veh.position.speed) if veh.position.speed else 0.0
                feed_speed_kmh = round(feed_speed_ms * 3.6, 1)
                speed_kmh, motion_state = self._resolve_motion_telemetry(
                    bus_id=bus_id,
                    lat=lat,
                    lon=lon,
                    feed_speed_kmh=feed_speed_kmh,
                    veh_timestamp=float(veh_ts_raw),
                    now_epoch=now_epoch,
                    now_mono=now_mono,
                )
                smoothed_speed = eta_timeline_tracker.record_speed(
                    bus_id, speed_kmh if speed_kmh > 3.0 else feed_speed_kmh
                )

                # Check 4: Anti-ghost / parked-at-depot rolling 6-min position check
                if self._update_rolling_history_is_parked_ghost(
                    bus_id=bus_id,
                    obs_ts=float(veh_ts_raw),
                    lat=lat,
                    lon=lon,
                    now_epoch=now_epoch,
                    speed_kmh=speed_kmh,
                    mid_route_scheduled=mid_route_scheduled,
                    has_fresh_tu=has_fresh_tu,
                ):
                    dropped_parked_ghost += 1
                    continue

                bearing = round(float(veh.position.bearing or 0.0), 1)

                # Determine next stop
                stop_id = veh.stop_id
                stop_info = self._stops.get(stop_id) if stop_id else None
                if stop_info:
                    next_stop_name, next_lat, next_lon = stop_info
                else:
                    _, next_stop_name, next_lat, next_lon = self._nearest_hyd_stop(
                        lat, lon
                    )

                dist_km = round(max(0.1, haversine_km(lat, lon, next_lat, next_lon)), 1)
                # Prefer TripUpdate real predicted timestamp for next stop ETA if available
                next_tu_ts = future_tu_map.get(stop_id) if stop_id else None
                if next_tu_ts is not None and next_tu_ts > now_epoch:
                    eta_mins = max(1, int(round((next_tu_ts - now_epoch) / 60.0)))
                else:
                    eta_mins = compute_eta_minutes(dist_km, smoothed_speed)

                actual_delay: int | None = (
                    min(35, trip_delays[trip_id]) if trip_id in trip_delays else None
                )
                delay_mins = actual_delay if actual_delay is not None else 0
                status_label, severity = classify_delay(delay_mins)

                # Build routePath & stops from live trip_updates predictions
                stop_outs: list[BusStopOut] = []
                route_path: list[LatLngOut] = [LatLngOut(lat=lat, lng=lon)]
                for sid, _delay_s, pred_ts in trip_stops.get(trip_id, [])[:10]:
                    smeta = self._stops.get(sid)
                    if smeta and _in_hyderabad(smeta[1], smeta[2]):
                        sname, slat, slon = smeta
                        s_eta: int | None = None
                        if pred_ts is not None and pred_ts > now_epoch:
                            s_eta = max(0, int(round((pred_ts - now_epoch) / 60.0)))
                        stop_outs.append(
                            BusStopOut(
                                id=sid,
                                name=sname,
                                lat=slat,
                                lng=slon,
                                etaMinutes=s_eta,
                            )
                        )
                        route_path.append(LatLngOut(lat=slat, lng=slon))

                if not stop_outs:
                    stop_outs.append(
                        BusStopOut(
                            id=stop_id or "next",
                            name=next_stop_name,
                            lat=next_lat,
                            lng=next_lon,
                            etaMinutes=eta_mins,
                        )
                    )
                    route_path.append(LatLngOut(lat=next_lat, lng=next_lon))

                out_lat = round(lat, 6)
                out_lng = round(lon, 6)
                dest_stop = stop_outs[-1]
                dest_dist_m = haversine_km(lat, lon, dest_stop.lat, dest_stop.lng) * 1000.0
                if dest_dist_m <= 40.0 and speed_kmh <= 5.0:
                    motion_state = "arrived"
                    speed_kmh = 0.0
                    out_lat = round(dest_stop.lat, 6)
                    out_lng = round(dest_stop.lng, 6)
                    dist_km = 0.0
                    eta_mins = 0
                    next_stop_name = dest_stop.name
                    route_path[0] = LatLngOut(lat=out_lat, lng=out_lng)

                lifecycle_state: Literal["live", "signal_lost", "trip_ended"] = (
                    "live" if gps_age_sec < 60 else "signal_lost"
                )
                explicit_trip_done = bool(
                    veh.HasField("current_status")
                    and int(veh.current_status) == 2
                    and motion_state == "arrived"
                )

                parsed_buses.append(
                    BusTelemetryOut(
                        id=str(bus_id),
                        routeNumber=route_num,
                        routeName=route_name,
                        origin=origin,
                        destination=destination,
                        corridor="TGSRTC Verified Live",
                        lat=out_lat,
                        lng=out_lng,
                        bearing=bearing,
                        speedKmh=speed_kmh,
                        motionState=motion_state,
                        serviceType=svc_type,
                        isNightService=is_night_svc,
                        distanceKm=dist_km,
                        etaMinutes=eta_mins,
                        delayMinutes=delay_mins,
                        statusLabel=status_label,
                        severity=severity,
                        nextStop=next_stop_name,
                        occupancy="Moderate",
                        vehiclePlate=plate,
                        routePath=route_path,
                        stops=stop_outs,
                        pathProgress=0.0,
                        updatedAt=now_iso,
                        gpsUpdatedAt=veh_ts_raw,
                        gpsAgeSeconds=gps_age_sec,
                        scheduledStartIST=scheduled_start_ist,
                        scheduledEndIST=scheduled_end_ist,
                        hasTripUpdate=has_fresh_tu,
                        tripId=trip_id or None,
                        routeId=route_id or None,
                        serverTimestampMs=int(now_epoch * 1000),
                        lifecycleState=lifecycle_state,
                        tripCompleted=explicit_trip_done,
                        actualDelayMins=actual_delay,
                    )
                )

                if len(sample_verified) < 12:
                    sample_verified.append(
                        {
                            "busId": str(bus_id),
                            "routeNumber": route_num,
                            "tripId": trip_id,
                            "routeName": route_name,
                            "speedKmh": speed_kmh,
                            "motionState": motion_state,
                            "serviceType": svc_type,
                            "isNightService": is_night_svc,
                            "gpsUpdatedAt": veh_ts_raw,
                            "gpsAgeSeconds": gps_age_sec,
                            "scheduledStartIST": scheduled_start_ist,
                            "scheduledEndIST": scheduled_end_ist,
                            "futureTripUpdateStops": len(future_tu_map),
                        }
                    )

            self._last_audit = FeedAuditOut(
                checkedAtIST=checked_at_ist,
                feedHeaderAgeSec=feed_header_age_sec,
                totalRawEntities=total_raw_entities,
                inHyderabadBounds=in_hyd_bounds,
                droppedMissingOrZeroGps=dropped_missing_or_zero_gps,
                droppedStaleGps=dropped_stale_gps,
                droppedUnmappedRouteOrTrip=dropped_unmapped_route_or_trip,
                droppedExpiredSchedule=dropped_expired_schedule,
                droppedEarlySchedule=dropped_early_schedule,
                droppedParkedGhost=dropped_parked_ghost,
                verifiedLiveOnRoad=len(parsed_buses),
                allowSimulatorFallback=sim_allowed,
                sampleVerified=sample_verified,
            )

            self._cached_buses = parsed_buses
            for verified_bus in parsed_buses:
                self._known_bus_meta[verified_bus.id.lower()] = verified_bus
                self._known_bus_meta[verified_bus.routeNumber.lower()] = verified_bus
                seen_epoch = float(verified_bus.gpsUpdatedAt or now_epoch)
                self._recent_signal_buses[verified_bus.id.lower()] = (
                    verified_bus,
                    seen_epoch,
                    verified_bus.tripCompleted,
                )
            # Prune signal cache older than 15 minutes
            stale_keys = [
                k
                for k, (_b, ts_seen, _done) in self._recent_signal_buses.items()
                if (now_epoch - ts_seen) > RECENT_SIGNAL_RETENTION_SEC
            ]
            for k in stale_keys:
                self._recent_signal_buses.pop(k, None)
            self._source = "live_tgsrtc"
            self._last_poll_at = now_iso
            self._cache_expires_at = now_mono + float(settings.cache_ttl_seconds)
            if parsed_buses:
                self._maybe_log_snapshot(now_mono)
            logger.info(
                "Feed audit IST=%s raw=%d hyd=%d stale=%d expired=%d parked=%d verified=%d",
                checked_at_ist,
                total_raw_entities,
                in_hyd_bounds,
                dropped_stale_gps,
                dropped_expired_schedule,
                dropped_parked_ghost,
                len(parsed_buses),
            )
            return

        except Exception as exc:
            logger.warning("Live TGSRTC poll failed (%s) — retaining last verified cache", exc)
            if sim_allowed:
                self._activate_simulator(now_iso, now_mono)
                return
            # Preserve existing verified buses within 5-min GPS freshness on transient upstream errors
            self._cached_buses = [
                b
                for b in self._cached_buses
                if b.gpsUpdatedAt is None or (now_epoch - float(b.gpsUpdatedAt)) <= MAX_GPS_AGE_SECONDS
            ]
            self._source = "live_tgsrtc"
            self._last_poll_at = now_iso
            self._last_audit = FeedAuditOut(
                checkedAtIST=checked_at_ist,
                feedHeaderAgeSec=feed_header_age_sec,
                totalRawEntities=total_raw_entities,
                inHyderabadBounds=in_hyd_bounds,
                droppedMissingOrZeroGps=dropped_missing_or_zero_gps,
                droppedStaleGps=dropped_stale_gps,
                droppedUnmappedRouteOrTrip=dropped_unmapped_route_or_trip,
                droppedExpiredSchedule=dropped_expired_schedule,
                droppedEarlySchedule=dropped_early_schedule,
                droppedParkedGhost=dropped_parked_ghost,
                verifiedLiveOnRoad=0,
                allowSimulatorFallback=False,
                sampleVerified=[],
            )

    def _activate_simulator(self, now_iso: str, now_mono: float) -> None:
        self._cached_buses = self._simulator.step()
        self._source = "simulator"
        self._last_poll_at = now_iso
        self._cache_expires_at = now_mono + float(settings.cache_ttl_seconds)
        self._maybe_log_snapshot(now_mono)

    def _maybe_log_snapshot(self, now_mono: float) -> None:
        """Persist up to 50 active bus snapshots into vehicle_logs every 60 seconds."""
        if now_mono - self._last_log_mono < float(settings.log_interval_seconds):
            return
        if not self._cached_buses:
            return

        self._last_log_mono = now_mono
        try:
            with SessionLocal() as db:
                now_dt = datetime.now(timezone.utc)
                rows = [
                    VehicleLog(
                        bus_id=b.id,
                        route_id=b.routeNumber,
                        lat=b.lat,
                        lon=b.lng,
                        speed_kmh=b.speedKmh,
                        timestamp=now_dt,
                    )
                    for b in self._cached_buses[:50]
                ]
                db.bulk_save_objects(rows)
                db.commit()
        except Exception as exc:
            logger.error("Failed to log vehicle snapshot: %s", exc)

    def get_active_buses(self, advance_sim_for_ws: bool = False) -> list[BusTelemetryOut]:
        """Return strictly verified active live buses (never fabricates fake buses by default)."""
        now_mono = time.monotonic()
        now_epoch = time.time()
        sim_allowed = ALLOW_SIMULATOR_FALLBACK or settings.allow_simulator_fallback

        if sim_allowed and self._source == "simulator" and advance_sim_for_ws:
            self._cached_buses = self._simulator.step()
            self._cache_expires_at = now_mono + float(settings.cache_ttl_seconds)
        elif sim_allowed and not self._cached_buses and settings.mock_mode.lower() == "true":
            self._activate_simulator(datetime.now(timezone.utc).isoformat(), now_mono)

        if self._source == "live_tgsrtc" and self._cached_buses:
            now_ms = int(now_epoch * 1000)
            fresh_list: list[BusTelemetryOut] = []
            for b in self._cached_buses:
                if b.gpsUpdatedAt is not None:
                    age_s = int(max(0.0, now_epoch - float(b.gpsUpdatedAt)))
                    if age_s > MAX_GPS_AGE_SECONDS:
                        continue
                    lc: Literal["live", "signal_lost", "trip_ended"] = (
                        "live" if age_s < 60 else "signal_lost"
                    )
                    fresh_list.append(
                        b.model_copy(
                            update={
                                "gpsAgeSeconds": age_s,
                                "serverTimestampMs": now_ms,
                                "lifecycleState": lc,
                            }
                        )
                    )
                else:
                    fresh_list.append(
                        b.model_copy(update={"serverTimestampMs": now_ms})
                    )
            return fresh_list
        return self._cached_buses

    def _enrich_with_ml(self, bus: BusTelemetryOut) -> BusTelemetryOut:
        try:
            pred = ml_predictor.predict_delay(
                route_id=bus.routeNumber,
                lat=bus.lat,
                lon=bus.lng,
                speed_kmh=bus.speedKmh,
                timestamp=bus.updatedAt,
            )
            return bus.model_copy(
                update={
                    "mlPredictedDelayMins": pred["predicted_delay_mins"],
                    "congestionLevel": pred["congestion_level"],
                    "mlConfidence": pred["confidence"],
                }
            )
        except Exception as exc:
            logger.debug("ML enrichment skipped: %s", exc)
            return bus

    def get_nearby_buses(
        self,
        lat: float = HYD_DEFAULT_LAT,
        lon: float = HYD_DEFAULT_LON,
        radius_km: float = 8.0,
        limit: int = 20,
        service_type: ServiceType | None = None,
    ) -> list[BusTelemetryOut]:
        """Filter verified live buses; ?service_type=pushpak scans city-wide regardless of radius."""
        buses = self.get_active_buses()
        if not buses:
            return []

        candidates = [
            b for b in buses if service_type is None or b.serviceType == service_type
        ]
        if not candidates:
            return []

        city_wide = service_type == "pushpak"
        scored: list[tuple[int, float, BusTelemetryOut]] = []

        for bus in candidates:
            dist = round(haversine_km(lat, lon, bus.lat, bus.lng), 1)
            if city_wide or dist <= radius_km:
                eta = compute_eta_minutes(max(0.2, dist), bus.speedKmh)
                updated = bus.model_copy(
                    update={"distanceKm": max(0.2, dist), "etaMinutes": eta}
                )
                scored.append((eta, dist, updated))

        if not scored and not city_wide and service_type is None:
            for bus in sorted(
                candidates, key=lambda b: haversine_km(lat, lon, b.lat, b.lng)
            )[:limit]:
                dist = round(haversine_km(lat, lon, bus.lat, bus.lng), 1)
                eta = compute_eta_minutes(max(0.2, dist), bus.speedKmh)
                updated = bus.model_copy(
                    update={"distanceKm": max(0.2, dist), "etaMinutes": eta}
                )
                scored.append((eta, dist, updated))

        scored.sort(key=lambda item: (item[0], item[1]))
        return [self._enrich_with_ml(item[2]) for item in scored[:limit]]

    def get_bus(self, bus_id: str) -> BusTelemetryOut | None:
        """Find a bus by exact id or routeNumber across active + recent 15-min signal cache."""
        target = bus_id.strip().lower()
        now_epoch = time.time()
        now_ms = int(now_epoch * 1000)
        for bus in self.get_active_buses():
            if bus.id.lower() == target or bus.routeNumber.lower() == target:
                return self._enrich_with_ml(bus)

        # Hysteresis: keep returning recent signal-lost / completed trip up to 15 mins
        recent = self._recent_signal_buses.get(target)
        if recent is None:
            for cached_bus, ts_seen, done in self._recent_signal_buses.values():
                if cached_bus.routeNumber.lower() == target:
                    recent = (cached_bus, ts_seen, done)
                    break

        if recent is not None:
            cached_bus, last_seen_epoch, explicit_done = recent
            age_s = int(max(0.0, now_epoch - last_seen_epoch))
            sched_passed = False
            if cached_bus.tripId and cached_bus.tripId in self._trip_windows:
                s_sec, e_sec = self._trip_windows[cached_bus.tripId]
                now_ist = datetime.fromtimestamp(now_epoch, tz=IST_TZ)
                now_ist_sec = now_ist.hour * 3600 + now_ist.minute * 60 + now_ist.second
                if now_ist_sec < 4 * 3600 and s_sec >= 12 * 3600:
                    now_ist_sec += 86400
                sched_passed = now_ist_sec >= e_sec
            near_final = False
            if cached_bus.stops:
                final_stop = cached_bus.stops[-1]
                near_final = (
                    haversine_km(
                        cached_bus.lat, cached_bus.lng, final_stop.lat, final_stop.lng
                    )
                    * 1000.0
                    <= 300.0
                )
            if explicit_done or (
                age_s >= ENDED_MISSING_THRESHOLD_SEC and sched_passed and near_final
            ):
                return cached_bus.model_copy(
                    update={
                        "gpsAgeSeconds": age_s,
                        "serverTimestampMs": now_ms,
                        "lifecycleState": "trip_ended",
                        "tripCompleted": True,
                    }
                )
            if age_s <= RECENT_SIGNAL_RETENTION_SEC:
                return cached_bus.model_copy(
                    update={
                        "gpsAgeSeconds": age_s,
                        "serverTimestampMs": now_ms,
                        "lifecycleState": "signal_lost",
                    }
                )

        if ALLOW_SIMULATOR_FALLBACK or settings.allow_simulator_fallback:
            for sim_bus in self._simulator.step():
                if sim_bus.id.lower() == target or sim_bus.routeNumber.lower() == target:
                    return self._enrich_with_ml(sim_bus)
        return None

    def get_last_known_bus(self, bus_id: str) -> BusTelemetryOut | None:
        """Return last known metadata for a bus that has gone offline."""
        return self._known_bus_meta.get(bus_id.strip().lower())


live_poller = LiveBusPoller()
