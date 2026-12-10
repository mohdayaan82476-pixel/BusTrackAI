import asyncio
from datetime import datetime, timezone
import logging
import time
from typing import Literal

from google.transit import gtfs_realtime_pb2
import httpx

from app.config import settings
from app.database import SessionLocal
from app.models import GtfsRoute, GtfsStop, VehicleLog
from app.schemas import BusStopOut, BusTelemetryOut, LatLngOut, MotionState
from app.services.eta_engine import (
    classify_delay,
    classify_motion_state,
    compute_eta_minutes,
    haversine_km,
)
from app.services.hyderabad_simulator import HyderabadSimulator
from app.services.ml_predictor import ml_predictor

logger = logging.getLogger("smartbus.poller")

# Hyderabad metropolitan bounding box
HYD_MIN_LAT = 17.15
HYD_MAX_LAT = 17.65
HYD_MIN_LON = 78.20
HYD_MAX_LON = 78.75

HYD_DEFAULT_LAT = 17.4375
HYD_DEFAULT_LON = 78.4483


def _in_hyderabad(lat: float, lon: float) -> bool:
    return HYD_MIN_LAT <= lat <= HYD_MAX_LAT and HYD_MIN_LON <= lon <= HYD_MAX_LON


class LiveBusPoller:
    """Polls TGSRTC GTFS-RT feeds every 15s with 60s TTL cache and simulator fallback."""

    def __init__(self) -> None:
        self._simulator = HyderabadSimulator()
        self._cached_buses: list[BusTelemetryOut] = []
        self._cache_expires_at: float = 0.0
        self._source: Literal["live_tgsrtc", "simulator"] = "simulator"
        self._last_poll_at: str | None = None
        self._last_log_mono: float = 0.0

        # In-memory static GTFS lookup tables loaded from SQLite
        self._routes: dict[str, tuple[str, str, str, str]] = {}
        self._stops: dict[str, tuple[str, float, float]] = {}
        self._hyd_stops: list[tuple[str, str, float, float]] = []

        # Previous (lat, lon, obs_ts, mono_ts) and last resolved (speed, motionState) per bus
        self._prev_positions: dict[str, tuple[float, float, float, float]] = {}
        self._last_motion: dict[str, tuple[float, MotionState]] = {}

        self._task: asyncio.Task[None] | None = None
        self._stop_event = asyncio.Event()

    @property
    def source(self) -> Literal["live_tgsrtc", "simulator"]:
        return self._source

    @property
    def last_poll_at(self) -> str | None:
        return self._last_poll_at

    def load_gtfs_cache_from_db(self) -> int:
        """Load static GTFS routes & stops from SQLite into memory for fast lookup."""
        with SessionLocal() as db:
            routes = db.query(GtfsRoute).all()
            stops = db.query(GtfsStop).all()

        self._routes = {
            r.route_id: (
                r.route_short_name,
                r.route_long_name,
                r.origin,
                r.destination,
            )
            for r in routes
        }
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
            res = (0.0, "stopped")
            self._last_motion[bus_id] = res
            return res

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

    async def poll_once(self) -> None:
        now_iso = datetime.now(timezone.utc).isoformat()
        now_epoch = time.time()
        now_mono = time.monotonic()

        if settings.mock_mode.lower() == "true":
            self._activate_simulator(now_iso, now_mono)
            return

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

            # Parse optional trip updates for delay & upcoming stop sequence
            trip_delays: dict[str, int] = {}
            trip_stops: dict[str, list[tuple[str, int | None]]] = {}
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
                    stop_seq: list[tuple[str, int | None]] = []
                    for stu in tu.stop_time_update:
                        delay_sec = (
                            stu.arrival.delay
                            if stu.HasField("arrival")
                            else (stu.departure.delay if stu.HasField("departure") else None)
                        )
                        if tid not in trip_delays and delay_sec is not None:
                            trip_delays[tid] = max(0, int(delay_sec // 60))
                        if stu.stop_id:
                            stop_seq.append((stu.stop_id, delay_sec))
                    if stop_seq:
                        trip_stops[tid] = stop_seq

            parsed_buses: list[BusTelemetryOut] = []
            for entity in vp_feed.entity:
                if not entity.HasField("vehicle"):
                    continue
                veh = entity.vehicle
                if not veh.HasField("position"):
                    continue
                lat = float(veh.position.latitude)
                lon = float(veh.position.longitude)
                if not _in_hyderabad(lat, lon):
                    continue

                trip_id = veh.trip.trip_id if veh.HasField("trip") else ""
                route_id = veh.trip.route_id if veh.HasField("trip") else ""
                if not route_id:
                    continue

                route_meta = self._routes.get(route_id)
                if route_meta:
                    route_num, route_long, origin, destination = route_meta
                    route_name = f"{origin} → {destination}"
                else:
                    route_num = route_id.replace("tgc-", "").split("-")[0].upper()[:10]
                    route_name = f"TGSRTC {route_num}"
                    origin = "Hyderabad"
                    destination = route_num

                bus_id = str(veh.vehicle.id or entity.id or route_num)
                plate = veh.vehicle.license_plate or veh.vehicle.label or bus_id
                feed_speed_ms = float(veh.position.speed) if veh.position.speed else 0.0
                feed_speed_kmh = round(feed_speed_ms * 3.6, 1)
                veh_ts = float(veh.timestamp) if veh.timestamp else None
                speed_kmh, motion_state = self._resolve_motion_telemetry(
                    bus_id=bus_id,
                    lat=lat,
                    lon=lon,
                    feed_speed_kmh=feed_speed_kmh,
                    veh_timestamp=veh_ts,
                    now_epoch=now_epoch,
                    now_mono=now_mono,
                )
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
                eta_mins = compute_eta_minutes(dist_km, speed_kmh)

                delay_mins = min(35, trip_delays.get(trip_id, 0))
                status_label, severity = classify_delay(delay_mins)

                # Build routePath & stops from trip_updates if available
                stop_outs: list[BusStopOut] = []
                route_path: list[LatLngOut] = [LatLngOut(lat=lat, lng=lon)]
                for sid, _ in trip_stops.get(trip_id, [])[:10]:
                    smeta = self._stops.get(sid)
                    if smeta and _in_hyderabad(smeta[1], smeta[2]):
                        sname, slat, slon = smeta
                        stop_outs.append(
                            BusStopOut(id=sid, name=sname, lat=slat, lng=slon)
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

                parsed_buses.append(
                    BusTelemetryOut(
                        id=str(bus_id),
                        routeNumber=route_num,
                        routeName=route_name,
                        origin=origin,
                        destination=destination,
                        corridor="TGSRTC Live Feed",
                        lat=out_lat,
                        lng=out_lng,
                        bearing=bearing,
                        speedKmh=speed_kmh,
                        motionState=motion_state,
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
                    )
                )

            if not parsed_buses:
                raise RuntimeError("No matched Hyderabad buses in live feed")

            self._cached_buses = parsed_buses
            self._source = "live_tgsrtc"
            self._last_poll_at = now_iso
            self._cache_expires_at = now_mono + float(settings.cache_ttl_seconds)
            self._maybe_log_snapshot(now_mono)
            return

        except Exception as exc:
            logger.warning("Live TGSRTC poll failed (%s); falling back to simulator", exc)
            self._activate_simulator(now_iso, now_mono)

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
        """Return cached buses (or refresh simulator smoothly for WS ticks)."""
        now_mono = time.monotonic()
        if self._source == "simulator" and advance_sim_for_ws:
            self._cached_buses = self._simulator.step()
            self._cache_expires_at = now_mono + float(settings.cache_ttl_seconds)
        elif not self._cached_buses or now_mono > self._cache_expires_at:
            self._activate_simulator(datetime.now(timezone.utc).isoformat(), now_mono)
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
    ) -> list[BusTelemetryOut]:
        """Filter cached buses within radius_km of (lat, lon) and sort by ETA."""
        buses = self.get_active_buses()
        scored: list[tuple[int, float, BusTelemetryOut]] = []

        for bus in buses:
            dist = round(haversine_km(lat, lon, bus.lat, bus.lng), 1)
            if dist <= radius_km:
                eta = compute_eta_minutes(max(0.2, dist), bus.speedKmh)
                updated = bus.model_copy(
                    update={"distanceKm": max(0.2, dist), "etaMinutes": eta}
                )
                scored.append((eta, dist, updated))

        if not scored:
            # If user coordinates are outside radius, return nearest buses anyway
            for bus in buses[:limit]:
                dist = round(haversine_km(lat, lon, bus.lat, bus.lng), 1)
                scored.append((bus.etaMinutes, dist, bus))

        scored.sort(key=lambda item: (item[0], item[1]))
        return [self._enrich_with_ml(item[2]) for item in scored[:limit]]

    def get_bus(self, bus_id: str) -> BusTelemetryOut | None:
        """Find a bus by exact id or routeNumber across active buses (or simulator fallback)."""
        target = bus_id.strip().lower()
        for bus in self.get_active_buses():
            if bus.id.lower() == target or bus.routeNumber.lower() == target:
                return self._enrich_with_ml(bus)

        # Graceful fallback for bookmarked simulator route IDs (e.g. 218, 5A, 45)
        for sim_bus in self._simulator.step():
            if sim_bus.id.lower() == target or sim_bus.routeNumber.lower() == target:
                return self._enrich_with_ml(sim_bus)
        return None


live_poller = LiveBusPoller()
