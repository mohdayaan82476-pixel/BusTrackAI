from collections import defaultdict
from dataclasses import dataclass
import difflib
import logging
import math
import re
import sqlite3
import time
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from app.config import settings
from app.schemas import (
    BusStopOut,
    BusTelemetryOut,
    JourneyLegOut,
    JourneyOptionOut,
    LatLngOut,
    RouteScheduleOut,
    StopSearchOut,
)
from app.services.eta_engine import haversine_km

logger = logging.getLogger("smartbus.gtfs_graph")

HYD_MIN_LAT = 17.15
HYD_MAX_LAT = 17.70
HYD_MIN_LON = 78.15
HYD_MAX_LON = 78.80

TRANSFER_BUFFER_SEC = 180  # 3-minute mandatory transfer buffer
MAX_TRANSFER_WALK_M = 250.0
DEFAULT_WALK_RADIUS_M = 500.0
WALK_SPEED_M_PER_MIN = 75.0
GRID_CELL_DEG = 0.004  # ~440m spatial grid bucket

try:
    IST_TZ = ZoneInfo("Asia/Kolkata")
except Exception:
    IST_TZ = timezone(timedelta(hours=5, minutes=30))


@dataclass(frozen=True)
class GraphStop:
    stop_id: str
    name: str
    lat: float
    lon: float
    area: str
    norm_name: str
    compact_name: str


@dataclass
class RoutePattern:
    pattern_idx: int
    route_id: str
    route_short: str
    route_long: str
    origin: str
    destination: str
    stop_ids: tuple[str, ...]
    offsets_sec: tuple[int, ...]
    start_times_sec: tuple[int, ...]


def normalize_text(text: str) -> str:
    cleaned = re.sub(r"[.'’]", "", (text or "").lower())
    cleaned = re.sub(r"[-_,]+", " ", cleaned)
    return re.sub(r"\s+", " ", cleaned).strip()


def compact_text(text: str) -> str:
    return re.sub(r"[\s/]+", "", normalize_text(text))


def extract_stop_area(stop_name: str) -> str:
    """Extract readable Hyderabad area/locality from real GTFS stop_name without inventing fields."""
    raw = (stop_name or "").strip()
    if not raw:
        return "Hyderabad"
    # Strip trailing "Twd ..." / "Twds ..." direction qualifier to get primary stop area
    cleaned = re.split(r"\b(?:twd|twds|tws|towards)\b", raw, maxsplit=1, flags=re.IGNORECASE)[0]
    cleaned = cleaned.strip(" -–(,/")
    return cleaned or raw


def parse_gtfs_time_sec(raw_time: str | None) -> int | None:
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


def format_ist_12h(seconds_since_midnight: int) -> str:
    wrapped = seconds_since_midnight % 86400
    hour24 = wrapped // 3600
    minute = (wrapped % 3600) // 60
    suffix = "AM" if hour24 < 12 else "PM"
    hour12 = hour24 % 12
    if hour12 == 0:
        hour12 = 12
    return f"{hour12}:{minute:02d} {suffix}"


def _now_ist_seconds(now_epoch: float | None = None) -> int:
    ts = now_epoch if now_epoch is not None else time.time()
    dt = datetime.fromtimestamp(ts, tz=IST_TZ)
    return dt.hour * 3600 + dt.minute * 60 + dt.second


def _sqlite_db_path() -> str:
    url = settings.database_url
    if url.startswith("sqlite:///"):
        return url[len("sqlite:///") :]
    return "smartbus.db"


class GtfsGraphPlanner:
    """Cached in-memory Hyderabad GTFS graph & timetable router (<1s planning)."""

    def __init__(self) -> None:
        self._loaded = False
        self._stops: dict[str, GraphStop] = {}
        self._stop_list: list[GraphStop] = []
        self._grid: dict[tuple[int, int], list[str]] = defaultdict(list)
        self._routes: dict[str, tuple[str, str, str, str]] = {}
        self._patterns: list[RoutePattern] = []
        self._stop_to_patterns: dict[str, list[tuple[int, int]]] = defaultdict(list)
        self._stop_to_route_shorts: dict[str, list[str]] = {}
        self._route_to_patterns: dict[str, list[int]] = defaultdict(list)
        self._route_short_to_ids: dict[str, list[str]] = defaultdict(list)
        self._walk_neighbors_250m: dict[str, list[tuple[str, float]]] = {}

    @property
    def is_loaded(self) -> bool:
        return self._loaded

    def load_from_sqlite(self, db_path: str | None = None) -> dict[str, int]:
        t0 = time.perf_counter()
        resolved_path = db_path or _sqlite_db_path()
        conn = sqlite3.connect(resolved_path)
        cur = conn.cursor()

        routes_raw = cur.execute(
            "SELECT route_id, route_short_name, route_long_name, origin, destination FROM gtfs_routes"
        ).fetchall()
        stops_raw = cur.execute(
            "SELECT stop_id, stop_name, lat, lon FROM gtfs_stops "
            "WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?",
            (HYD_MIN_LAT, HYD_MAX_LAT, HYD_MIN_LON, HYD_MAX_LON),
        ).fetchall()
        trips_raw = cur.execute("SELECT trip_id, route_id FROM gtfs_trips").fetchall()
        trip_to_route = {str(tid): str(rid) for tid, rid in trips_raw}

        stops: dict[str, GraphStop] = {}
        stop_list: list[GraphStop] = []
        grid: dict[tuple[int, int], list[str]] = defaultdict(list)
        for sid, sname, slat, slon in stops_raw:
            s_id = str(sid)
            lat = float(slat)
            lon = float(slon)
            norm = normalize_text(str(sname))
            gs = GraphStop(
                stop_id=s_id,
                name=str(sname),
                lat=lat,
                lon=lon,
                area=extract_stop_area(str(sname)),
                norm_name=norm,
                compact_name=norm.replace(" ", ""),
            )
            stops[s_id] = gs
            stop_list.append(gs)
            cell = (int(lat / GRID_CELL_DEG), int(lon / GRID_CELL_DEG))
            grid[cell].append(s_id)

        routes: dict[str, tuple[str, str, str, str]] = {}
        short_to_ids: dict[str, list[str]] = defaultdict(list)
        for rid, rshort, rlong, orig, dest in routes_raw:
            r_id = str(rid)
            short_s = str(rshort or "").strip()
            routes[r_id] = (short_s, str(rlong or ""), str(orig or ""), str(dest or ""))
            if short_s:
                short_to_ids[short_s.upper()].append(r_id)

        # Read stop_times ordered cleanly using ix_stop_times_trip_seq
        trip_seq_stops: dict[str, list[tuple[str, int | None]]] = defaultdict(list)
        st_rows = cur.execute(
            "SELECT trip_id, stop_id, stop_sequence, departure_time, arrival_time "
            "FROM stop_times ORDER BY trip_id, stop_sequence"
        )
        for tid, sid, _seq, dep_t, arr_t in st_rows:
            s_id = str(sid)
            if s_id not in stops:
                continue
            sec = parse_gtfs_time_sec(dep_t or arr_t)
            trip_seq_stops[str(tid)].append((s_id, sec))

        conn.close()

        # Deduplicate trips into canonical patterns per (route_id, stop_ids)
        pattern_acc: dict[
            tuple[str, tuple[str, ...]],
            tuple[list[int], list[list[int]]],
        ] = {}
        for tid, items in trip_seq_stops.items():
            if len(items) < 2:
                continue
            rid = trip_to_route.get(tid)
            if not rid or rid not in routes:
                continue
            stop_tuple = tuple(s for s, _ in items)
            first_sec = next((sec for _, sec in items if sec is not None), None)
            if first_sec is None:
                continue
            offsets: list[int] = []
            last_off = 0
            for idx, (_sid, sec) in enumerate(items):
                if sec is not None:
                    off = max(last_off, sec - first_sec)
                else:
                    off = last_off + (120 if idx > 0 else 0)
                offsets.append(off)
                last_off = off

            pkey = (rid, stop_tuple)
            if pkey not in pattern_acc:
                pattern_acc[pkey] = ([first_sec], [[o] for o in offsets])
            else:
                starts, off_cols = pattern_acc[pkey]
                starts.append(first_sec)
                for idx, o in enumerate(offsets):
                    off_cols[idx].append(o)

        patterns: list[RoutePattern] = []
        stop_to_patterns: dict[str, list[tuple[int, int]]] = defaultdict(list)
        stop_route_sets: dict[str, set[str]] = defaultdict(set)
        route_to_patterns: dict[str, list[int]] = defaultdict(list)

        for (rid, stop_tuple), (starts, off_cols) in pattern_acc.items():
            rshort, rlong, orig, dest = routes[rid]
            p_idx = len(patterns)
            avg_offsets = tuple(int(round(sum(col) / len(col))) for col in off_cols)
            sorted_starts = tuple(sorted(set(starts)))
            pat = RoutePattern(
                pattern_idx=p_idx,
                route_id=rid,
                route_short=rshort,
                route_long=rlong,
                origin=orig,
                destination=dest,
                stop_ids=stop_tuple,
                offsets_sec=avg_offsets,
                start_times_sec=sorted_starts,
            )
            patterns.append(pat)
            route_to_patterns[rid].append(p_idx)
            for s_idx, sid in enumerate(stop_tuple):
                stop_to_patterns[sid].append((p_idx, s_idx))
                if rshort:
                    stop_route_sets[sid].add(rshort)

        stop_to_route_shorts = {
            sid: sorted(rset) for sid, rset in stop_route_sets.items()
        }

        # Precompute <=250m walking transfer neighbors only for stops that actually have routes
        walk_neighbors: dict[str, list[tuple[str, float]]] = {}
        for sid, gs in stops.items():
            if sid not in stop_to_patterns:
                continue
            cx = int(gs.lat / GRID_CELL_DEG)
            cy = int(gs.lon / GRID_CELL_DEG)
            nbrs: list[tuple[str, float]] = []
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    for cand_id in grid.get((cx + dx, cy + dy), ()):
                        if cand_id == sid or cand_id not in stop_to_patterns:
                            continue
                        cand = stops[cand_id]
                        dist_m = haversine_km(gs.lat, gs.lon, cand.lat, cand.lon) * 1000.0
                        if dist_m <= MAX_TRANSFER_WALK_M:
                            nbrs.append((cand_id, dist_m))
            if nbrs:
                nbrs.sort(key=lambda x: x[1])
                walk_neighbors[sid] = nbrs[:6]

        self._stops = stops
        self._stop_list = stop_list
        self._grid = grid
        self._routes = routes
        self._patterns = patterns
        self._stop_to_patterns = stop_to_patterns
        self._stop_to_route_shorts = stop_to_route_shorts
        self._route_to_patterns = route_to_patterns
        self._route_short_to_ids = short_to_ids
        self._walk_neighbors_250m = walk_neighbors
        self._loaded = True

        elapsed = time.perf_counter() - t0
        logger.info(
            "GTFS graph cached in %.2fs: stops=%d patterns=%d routes=%d",
            elapsed,
            len(stops),
            len(patterns),
            len(routes),
        )
        return {
            "stops": len(stops),
            "patterns": len(patterns),
            "routes": len(routes),
        }

    def find_stops_near(
        self,
        lat: float,
        lon: float,
        max_meters: float = DEFAULT_WALK_RADIUS_M,
        limit: int = 8,
    ) -> list[StopSearchOut]:
        """Return real GTFS stops within max_meters sorted by distance (with serving routes)."""
        cx = int(lat / GRID_CELL_DEG)
        cy = int(lon / GRID_CELL_DEG)
        span = max(1, int(math.ceil((max_meters / 111000.0) / GRID_CELL_DEG)) + 1)
        candidates: list[tuple[float, GraphStop]] = []
        for dx in range(-span, span + 1):
            for dy in range(-span, span + 1):
                for sid in self._grid.get((cx + dx, cy + dy), ()):
                    if sid not in self._stop_to_patterns:
                        continue
                    gs = self._stops[sid]
                    dist_m = haversine_km(lat, lon, gs.lat, gs.lon) * 1000.0
                    if dist_m <= max_meters:
                        candidates.append((dist_m, gs))

        candidates.sort(key=lambda item: item[0])
        out: list[StopSearchOut] = []
        seen_names: set[str] = set()
        for dist_m, gs in candidates:
            if gs.compact_name in seen_names:
                continue
            seen_names.add(gs.compact_name)
            out.append(
                StopSearchOut(
                    id=gs.stop_id,
                    name=gs.name,
                    lat=gs.lat,
                    lng=gs.lon,
                    area=gs.area,
                    routes=self._stop_to_route_shorts.get(gs.stop_id, [])[:10],
                    distanceKm=round(dist_m / 1000.0, 2),
                )
            )
            if len(out) >= limit:
                break
        return out

    def search_real_stops(
        self,
        query: str,
        limit: int = 8,
        near_lat: float | None = None,
        near_lon: float | None = None,
    ) -> list[StopSearchOut]:
        """Search ONLY real GTFS stops in smartbus.db, enriched with area and serving routes."""
        raw = (query or "").strip()
        if not raw:
            if near_lat is not None and near_lon is not None:
                return self.find_stops_near(near_lat, near_lon, max_meters=750.0, limit=limit)
            return []

        norm_q = normalize_text(raw)
        comp_q = compact_text(raw)
        if not norm_q:
            return []

        scored: list[tuple[tuple[int, int, int, str], GraphStop]] = []
        for gs in self._stop_list:
            # Prefer stops that actually serve at least 1 route
            has_routes = 0 if gs.stop_id in self._stop_to_patterns else 1
            if gs.compact_name == comp_q or gs.norm_name == norm_q:
                rank = 0
            elif gs.norm_name.startswith(norm_q) or gs.compact_name.startswith(comp_q):
                rank = 1
            elif norm_q in gs.norm_name or (len(comp_q) >= 3 and comp_q in gs.compact_name):
                rank = 2
            else:
                continue
            route_count_inv = -len(self._stop_to_route_shorts.get(gs.stop_id, []))
            scored.append(((has_routes, rank, route_count_inv, gs.name), gs))

        if not scored and len(comp_q) >= 4:
            # Gentle fuzzy match strictly across real GTFS stop names
            for gs in self._stop_list:
                if gs.stop_id not in self._stop_to_patterns:
                    continue
                ratio = difflib.SequenceMatcher(None, comp_q, compact_text(gs.area)).ratio()
                if ratio >= 0.72:
                    scored.append(((0, 3, -int(ratio * 100), gs.name), gs))

        scored.sort(key=lambda item: item[0])

        out: list[StopSearchOut] = []
        seen_stop_ids: set[str] = set()
        for _key, gs in scored:
            if gs.stop_id in seen_stop_ids:
                continue
            seen_stop_ids.add(gs.stop_id)
            dist_km: float | None = None
            if near_lat is not None and near_lon is not None:
                dist_km = round(haversine_km(near_lat, near_lon, gs.lat, gs.lon), 2)
            out.append(
                StopSearchOut(
                    id=gs.stop_id,
                    name=gs.name,
                    lat=gs.lat,
                    lng=gs.lon,
                    area=gs.area,
                    routes=self._stop_to_route_shorts.get(gs.stop_id, [])[:10],
                    distanceKm=dist_km,
                )
            )
            if len(out) >= limit:
                break
        return out

    def _next_scheduled_departure_sec(
        self, pat: RoutePattern, board_idx: int, min_dep_sec: int
    ) -> int | None:
        offset = pat.offsets_sec[board_idx]
        for s_sec in pat.start_times_sec:
            dep = s_sec + offset
            if dep >= min_dep_sec:
                return dep
        if pat.start_times_sec:
            # Wrap to tomorrow's earliest departure (+86400s)
            return pat.start_times_sec[0] + offset + 86400
        return None

    def _find_live_bus_for_leg(
        self,
        pat: RoutePattern,
        board_stop: GraphStop,
        buses: list[BusTelemetryOut],
    ) -> tuple[BusTelemetryOut, int] | None:
        best: tuple[BusTelemetryOut, int] | None = None
        for b in buses:
            if (b.routeId and b.routeId == pat.route_id) or (
                b.routeNumber.upper() == pat.route_short.upper()
            ):
                dist_km = haversine_km(b.lat, b.lng, board_stop.lat, board_stop.lon)
                if dist_km > 12.0:
                    continue
                spd = b.speedKmh if b.speedKmh >= 8.0 else 20.0
                eta_min = max(1, int(round((dist_km / spd) * 60.0)))
                if best is None or eta_min < best[1]:
                    best = (b, eta_min)
        return best

    def _build_leg_out(
        self,
        leg_index: int,
        pat: RoutePattern,
        board_idx: int,
        alight_idx: int,
        min_dep_sec: int,
        now_sec: int,
        walk_before_mins: int,
        walk_after_mins: int,
        live_buses: list[BusTelemetryOut],
        allow_live: bool,
    ) -> tuple[JourneyLegOut, int, int, int] | None:
        """Build a leg returning (JourneyLegOut, dep_sec, arr_sec, wait_mins) or None."""
        board_stop = self._stops[pat.stop_ids[board_idx]]
        alight_stop = self._stops[pat.stop_ids[alight_idx]]
        ride_sec = max(60, pat.offsets_sec[alight_idx] - pat.offsets_sec[board_idx])
        ride_mins = max(1, int(round(ride_sec / 60.0)))

        live_hit = (
            self._find_live_bus_for_leg(pat, board_stop, live_buses)
            if allow_live
            else None
        )
        dep_sec: int
        source: str
        bus_id: str | None = None

        sched_dep = self._next_scheduled_departure_sec(pat, board_idx, min_dep_sec)
        if live_hit is not None:
            bus_obj, eta_min = live_hit
            live_dep = now_sec + eta_min * 60
            if live_dep >= min_dep_sec - 30:
                dep_sec = max(min_dep_sec, live_dep)
                source = "live"
                bus_id = bus_obj.id
            elif sched_dep is not None:
                dep_sec = sched_dep
                source = "scheduled"
            else:
                return None
        elif sched_dep is not None:
            dep_sec = sched_dep
            source = "scheduled"
        else:
            return None

        wait_mins = max(0, int(round((dep_sec - min_dep_sec) / 60.0)))
        arr_sec = dep_sec + ride_sec

        leg_stops: list[BusStopOut] = []
        leg_path: list[LatLngOut] = []
        for idx in range(board_idx, alight_idx + 1):
            st = self._stops[pat.stop_ids[idx]]
            st_offset = pat.offsets_sec[idx] - pat.offsets_sec[board_idx]
            st_eta = max(0, int(round((dep_sec + st_offset - now_sec) / 60.0)))
            leg_stops.append(
                BusStopOut(
                    id=st.stop_id,
                    name=st.name,
                    lat=round(st.lat, 6),
                    lng=round(st.lon, 6),
                    etaMinutes=st_eta,
                )
            )
            leg_path.append(LatLngOut(lat=round(st.lat, 6), lng=round(st.lon, 6)))

        leg_out = JourneyLegOut(
            legIndex=leg_index,
            routeId=pat.route_id,
            routeNumber=pat.route_short,
            routeName=pat.route_long,
            busId=bus_id,
            source="live" if source == "live" else "scheduled",
            boardStopId=board_stop.stop_id,
            boardStopName=board_stop.name,
            boardLat=round(board_stop.lat, 6),
            boardLng=round(board_stop.lon, 6),
            alightStopId=alight_stop.stop_id,
            alightStopName=alight_stop.name,
            alightLat=round(alight_stop.lat, 6),
            alightLng=round(alight_stop.lon, 6),
            stopCount=max(1, alight_idx - board_idx),
            boardTimeIST=format_ist_12h(dep_sec),
            arriveTimeIST=format_ist_12h(arr_sec),
            waitMins=wait_mins,
            rideMins=ride_mins,
            walkBeforeMins=walk_before_mins,
            walkAfterMins=walk_after_mins,
            path=leg_path,
            stops=leg_stops,
        )
        return leg_out, dep_sec, arr_sec, wait_mins

    def _transfer_options_from_stop(
        self, alight_sid: str
    ) -> list[tuple[str, int]]:
        """Return (board_stop_id, walk_mins) including exact stop & <=250m walk neighbors."""
        opts: list[tuple[str, int]] = [(alight_sid, 0)]
        for nbr_sid, dist_m in self._walk_neighbors_250m.get(alight_sid, []):
            walk_m = max(1, int(math.ceil(dist_m / WALK_SPEED_M_PER_MIN)))
            opts.append((nbr_sid, walk_m))
        return opts

    def plan_journeys(
        self,
        from_query: str,
        to_query: str,
        buses: list[BusTelemetryOut],
        from_lat: float | None = None,
        from_lon: float | None = None,
        now_ist_sec: int | None = None,
        max_transfers: int = 2,
        limit: int = 5,
    ) -> tuple[
        StopSearchOut | None,
        StopSearchOut | None,
        list[JourneyOptionOut],
        list[StopSearchOut],
    ]:
        """Plan Direct, 1-transfer, and up to 2-transfer journeys in <1s with >=3-min transfer buffer."""
        now_sec = now_ist_sec if now_ist_sec is not None else _now_ist_seconds()

        norm_from = normalize_text(from_query)
        origin_candidates: list[StopSearchOut]
        if (
            norm_from in ("", "current location", "my location", "here")
            and from_lat is not None
            and from_lon is not None
        ):
            origin_candidates = self.find_stops_near(
                from_lat, from_lon, max_meters=DEFAULT_WALK_RADIUS_M, limit=8
            )
            if not origin_candidates:
                origin_candidates = self.find_stops_near(
                    from_lat, from_lon, max_meters=1500.0, limit=5
                )
        else:
            origin_candidates = self.search_real_stops(from_query, limit=6)

        dest_candidates = self.search_real_stops(to_query, limit=6)
        primary_orig = origin_candidates[0] if origin_candidates else None
        primary_dest = dest_candidates[0] if dest_candidates else None

        if not origin_candidates or not dest_candidates:
            suggestions: list[StopSearchOut] = []
            if from_lat is not None and from_lon is not None:
                suggestions = self.find_stops_near(from_lat, from_lon, max_meters=1500.0, limit=5)
            elif primary_dest:
                suggestions = self.find_stops_near(
                    primary_dest.lat, primary_dest.lng, max_meters=1500.0, limit=5
                )
            return primary_orig, primary_dest, [], suggestions

        orig_id_set = {o.id for o in origin_candidates}
        dest_id_set = {d.id for d in dest_candidates}
        # Include 250m walk options near dest
        dest_walk_map: dict[str, int] = {d.id: 0 for d in dest_candidates}
        for d in dest_candidates:
            for nbr_id, dist_m in self._walk_neighbors_250m.get(d.id, []):
                if nbr_id not in dest_walk_map:
                    dest_walk_map[nbr_id] = max(1, int(math.ceil(dist_m / WALK_SPEED_M_PER_MIN)))

        raw_journeys: list[JourneyOptionOut] = []
        seen_signatures: set[str] = set()

        # --- Tier 0: Direct (0 transfers) ---
        for o in origin_candidates[:4]:
            o_walk = (
                max(1, int(math.ceil((o.distanceKm * 1000.0) / WALK_SPEED_M_PER_MIN)))
                if o.distanceKm and from_lat is not None
                else 0
            )
            for p_idx, o_idx in self._stop_to_patterns.get(o.id, []):
                pat = self._patterns[p_idx]
                best_d_idx: int | None = None
                for d_idx in range(o_idx + 1, len(pat.stop_ids)):
                    if pat.stop_ids[d_idx] in dest_walk_map:
                        best_d_idx = d_idx
                        break
                if best_d_idx is None:
                    continue
                d_sid = pat.stop_ids[best_d_idx]
                walk_after = dest_walk_map[d_sid]
                built = self._build_leg_out(
                    leg_index=1,
                    pat=pat,
                    board_idx=o_idx,
                    alight_idx=best_d_idx,
                    min_dep_sec=now_sec + o_walk * 60,
                    now_sec=now_sec,
                    walk_before_mins=o_walk,
                    walk_after_mins=walk_after,
                    live_buses=buses,
                    allow_live=True,
                )
                if built is None:
                    continue
                leg1, _dep1, arr1, wait1 = built
                sig = f"D:{pat.route_short}:{leg1.boardStopId}->{leg1.alightStopId}"
                if sig in seen_signatures:
                    continue
                seen_signatures.add(sig)
                total_mins = max(1, int(round((arr1 - now_sec) / 60.0)) + walk_after)
                if total_mins > 240:
                    continue
                raw_journeys.append(
                    JourneyOptionOut(
                        id=f"j-direct-{p_idx}-{o_idx}-{best_d_idx}",
                        transfers=0,
                        totalMins=total_mins,
                        waitMins=wait1,
                        rideMins=leg1.rideMins,
                        transferWaitMins=0,
                        walkMins=o_walk + walk_after,
                        summaryLabel=f"{total_mins} min • Direct",
                        legs=[leg1],
                    )
                )

        # Build reverse pattern index for destination stops -> [(p_idx, dest_idx, walk_after)]
        dest_reaching: list[tuple[int, int, int]] = []
        seen_dest_p: set[int] = set()
        for d_sid, walk_after in dest_walk_map.items():
            for p_idx, d_idx in self._stop_to_patterns.get(d_sid, []):
                if p_idx not in seen_dest_p and d_idx > 0:
                    seen_dest_p.add(p_idx)
                    dest_reaching.append((p_idx, d_idx, walk_after))

        dest_by_stop: dict[str, list[tuple[int, int, int, int]]] = defaultdict(list)
        for p_idx, d_idx, walk_after in dest_reaching:
            pat = self._patterns[p_idx]
            for b_idx in range(d_idx):
                sid = pat.stop_ids[b_idx]
                if sid in orig_id_set or sid in dest_id_set:
                    continue
                ride_sec = pat.offsets_sec[d_idx] - pat.offsets_sec[b_idx]
                dest_by_stop[sid].append((p_idx, b_idx, d_idx, ride_sec))

        # --- Tier 1: 1-Transfer Journeys (max_transfers >= 1) ---
        if max_transfers >= 1:
            one_transfer_count = 0
            for o in origin_candidates[:3]:
                o_walk = (
                    max(1, int(math.ceil((o.distanceKm * 1000.0) / WALK_SPEED_M_PER_MIN)))
                    if o.distanceKm and from_lat is not None
                    else 0
                )
                for p1_idx, o_idx in self._stop_to_patterns.get(o.id, []):
                    pat1 = self._patterns[p1_idx]
                    # Cap intermediate search along pat1 stops cleanly for <1s guarantees
                    for t1_idx in range(o_idx + 1, min(len(pat1.stop_ids), o_idx + 40)):
                        t1_sid = pat1.stop_ids[t1_idx]
                        for xfer_board_sid, walk_xfer in self._transfer_options_from_stop(t1_sid):
                            leg2_cands = dest_by_stop.get(xfer_board_sid)
                            if not leg2_cands:
                                continue
                            # Pick fastest ride candidates per route to avoid combinatorial blowup
                            for p2_idx, b2_idx, d2_idx, _rsec in leg2_cands[:4]:
                                pat2 = self._patterns[p2_idx]
                                if pat2.route_id == pat1.route_id:
                                    continue
                                sig = f"T1:{pat1.route_short}:{pat2.route_short}"
                                if sig in seen_signatures:
                                    continue
                                built1 = self._build_leg_out(
                                    leg_index=1,
                                    pat=pat1,
                                    board_idx=o_idx,
                                    alight_idx=t1_idx,
                                    min_dep_sec=now_sec + o_walk * 60,
                                    now_sec=now_sec,
                                    walk_before_mins=o_walk,
                                    walk_after_mins=0,
                                    live_buses=buses,
                                    allow_live=True,
                                )
                                if built1 is None:
                                    continue
                                leg1, _d1, arr1, wait1 = built1
                                # Enforce >= 3 min transfer buffer (+ walk_xfer if walking <=250m)
                                min_leg2_dep = arr1 + TRANSFER_BUFFER_SEC + walk_xfer * 60
                                built2 = self._build_leg_out(
                                    leg_index=2,
                                    pat=pat2,
                                    board_idx=b2_idx,
                                    alight_idx=d2_idx,
                                    min_dep_sec=min_leg2_dep,
                                    now_sec=now_sec,
                                    walk_before_mins=walk_xfer,
                                    walk_after_mins=dest_walk_map.get(pat2.stop_ids[d2_idx], 0),
                                    live_buses=buses,
                                    allow_live=False,
                                )
                                if built2 is None:
                                    continue
                                leg2, dep2, arr2, _w2 = built2
                                xfer_wait_mins = max(
                                    3, int(round((dep2 - arr1) / 60.0))
                                )
                                walk_after = dest_walk_map.get(pat2.stop_ids[d2_idx], 0)
                                total_mins = max(
                                    1, int(round((arr2 - now_sec) / 60.0)) + walk_after
                                )
                                if total_mins > 240:
                                    continue
                                seen_signatures.add(sig)
                                one_transfer_count += 1
                                raw_journeys.append(
                                    JourneyOptionOut(
                                        id=f"j-1x-{p1_idx}-{p2_idx}-{t1_sid}",
                                        transfers=1,
                                        totalMins=total_mins,
                                        waitMins=wait1,
                                        rideMins=leg1.rideMins + leg2.rideMins,
                                        transferWaitMins=xfer_wait_mins,
                                        walkMins=o_walk + walk_xfer + walk_after,
                                        summaryLabel=f"{total_mins} min • 1 change",
                                        legs=[leg1, leg2],
                                    )
                                )
                                if one_transfer_count >= 24:
                                    break
                            if one_transfer_count >= 24:
                                break
                        if one_transfer_count >= 24:
                            break

        # --- Tier 2: 2-Transfer Journeys only if direct + 1-transfer yield < 2 options ---
        if max_transfers >= 2 and len(raw_journeys) < 2 and origin_candidates and dest_by_stop:
            # Find stops reachable in 2 hops via top patterns from origin
            two_xfer_found = 0
            o = origin_candidates[0]
            for p1_idx, o_idx in self._stop_to_patterns.get(o.id, [])[:8]:
                pat1 = self._patterns[p1_idx]
                for t1_idx in range(o_idx + 1, min(len(pat1.stop_ids), o_idx + 25), 2):
                    t1_sid = pat1.stop_ids[t1_idx]
                    for p2_idx, b2_idx in self._stop_to_patterns.get(t1_sid, [])[:8]:
                        pat2 = self._patterns[p2_idx]
                        if pat2.route_id == pat1.route_id:
                            continue
                        for t2_idx in range(b2_idx + 1, min(len(pat2.stop_ids), b2_idx + 25), 2):
                            t2_sid = pat2.stop_ids[t2_idx]
                            leg3_cands = dest_by_stop.get(t2_sid)
                            if not leg3_cands:
                                continue
                            p3_idx, b3_idx, d3_idx, _ = leg3_cands[0]
                            pat3 = self._patterns[p3_idx]
                            if pat3.route_id in (pat1.route_id, pat2.route_id):
                                continue
                            built1 = self._build_leg_out(
                                1, pat1, o_idx, t1_idx, now_sec, now_sec, 0, 0, buses, True
                            )
                            if built1 is None:
                                continue
                            leg1, _, arr1, wait1 = built1
                            built2 = self._build_leg_out(
                                2, pat2, b2_idx, t2_idx, arr1 + TRANSFER_BUFFER_SEC, now_sec, 0, 0, buses, False
                            )
                            if built2 is None:
                                continue
                            leg2, dep2, arr2, _ = built2
                            built3 = self._build_leg_out(
                                3, pat3, b3_idx, d3_idx, arr2 + TRANSFER_BUFFER_SEC, now_sec, 0, 0, buses, False
                            )
                            if built3 is None:
                                continue
                            leg3, dep3, arr3, _ = built3
                            total_mins = max(1, int(round((arr3 - now_sec) / 60.0)))
                            if total_mins > 240:
                                continue
                            sig = f"T2:{pat1.route_short}:{pat2.route_short}:{pat3.route_short}"
                            if sig in seen_signatures:
                                continue
                            seen_signatures.add(sig)
                            xfer_wait = max(3, int(round((dep2 - arr1) / 60.0))) + max(
                                3, int(round((dep3 - arr2) / 60.0))
                            )
                            raw_journeys.append(
                                JourneyOptionOut(
                                    id=f"j-2x-{p1_idx}-{p2_idx}-{p3_idx}",
                                    transfers=2,
                                    totalMins=total_mins,
                                    waitMins=wait1,
                                    rideMins=leg1.rideMins + leg2.rideMins + leg3.rideMins,
                                    transferWaitMins=xfer_wait,
                                    walkMins=0,
                                    summaryLabel=f"{total_mins} min • 2 changes",
                                    legs=[leg1, leg2, leg3],
                                )
                            )
                            two_xfer_found += 1
                            if two_xfer_found >= 4:
                                break
                        if two_xfer_found >= 4:
                            break
                    if two_xfer_found >= 4:
                        break
                if two_xfer_found >= 4:
                    break

        # Rank strictly by totalMins = wait + ride + transfer wait + walk, keeping best transfer stop per route pair
        raw_journeys.sort(key=lambda j: (j.totalMins, j.transfers, j.waitMins))
        deduped: list[JourneyOptionOut] = []
        seen_route_combos: set[tuple[str, ...]] = set()
        for j in raw_journeys:
            combo = tuple(leg.routeNumber for leg in j.legs)
            if combo in seen_route_combos:
                continue
            seen_route_combos.add(combo)
            deduped.append(j)
            if len(deduped) >= limit:
                break
        best_journeys = deduped

        suggested: list[StopSearchOut] = []
        if not best_journeys:
            ref_lat = primary_orig.lat if primary_orig else (from_lat or 17.4375)
            ref_lon = primary_orig.lng if primary_orig else (from_lon or 78.4483)
            suggested = self.find_stops_near(ref_lat, ref_lon, max_meters=1500.0, limit=5)

        return primary_orig, primary_dest, best_journeys, suggested

    def get_route_schedule(
        self, route_id_or_short: str, now_ist_sec: int | None = None
    ) -> RouteScheduleOut | None:
        """Return ordered GTFS stops, path, and upcoming IST departures for a route."""
        key = (route_id_or_short or "").strip()
        if not key:
            return None

        rid: str | None = None
        if key in self._routes:
            rid = key
        else:
            candidates = self._route_short_to_ids.get(key.upper(), [])
            for cid in candidates:
                if cid in self._route_to_patterns:
                    rid = cid
                    break
            if rid is None and candidates:
                rid = candidates[0]

        if not rid or rid not in self._routes:
            return None

        rshort, rlong, orig, dest = self._routes[rid]
        p_indices = self._route_to_patterns.get(rid, [])
        if not p_indices:
            return None

        # Choose longest canonical pattern on this route
        best_pat = max(
            (self._patterns[i] for i in p_indices),
            key=lambda p: len(p.stop_ids),
        )
        now_sec = now_ist_sec if now_ist_sec is not None else _now_ist_seconds()
        stops_out: list[BusStopOut] = []
        path_out: list[LatLngOut] = []
        for idx, sid in enumerate(best_pat.stop_ids):
            gs = self._stops.get(sid)
            if not gs:
                continue
            stops_out.append(
                BusStopOut(
                    id=gs.stop_id,
                    name=gs.name,
                    lat=round(gs.lat, 6),
                    lng=round(gs.lon, 6),
                    etaMinutes=max(0, int(round(best_pat.offsets_sec[idx] / 60.0))),
                )
            )
            path_out.append(LatLngOut(lat=round(gs.lat, 6), lng=round(gs.lon, 6)))

        all_starts = sorted({s for i in p_indices for s in self._patterns[i].start_times_sec})
        upcoming = [format_ist_12h(s) for s in all_starts if s >= now_sec][:8]
        if not upcoming and all_starts:
            upcoming = [f"Tomorrow {format_ist_12h(s)}" for s in all_starts[:5]]

        return RouteScheduleOut(
            routeId=rid,
            routeNumber=rshort,
            routeName=f"{orig} → {dest}" if orig and dest else rlong,
            origin=orig or "Hyderabad",
            destination=dest or rshort,
            stops=stops_out,
            path=path_out,
            upcomingDeparturesIST=upcoming,
            firstBusTime=format_ist_12h(all_starts[0]) if all_starts else None,
            lastBusTime=format_ist_12h(all_starts[-1]) if all_starts else None,
            status="scheduled",
        )


gtfs_graph_planner = GtfsGraphPlanner()
