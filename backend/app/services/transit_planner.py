from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import re
from typing import Callable
from zoneinfo import ZoneInfo
from sqlalchemy.orm import Session

from app.models import GtfsRoute, GtfsStop, GtfsStopTime, GtfsTrip
from app.schemas import (
    BusStopsTimelineOut,
    BusStopTimelineItem,
    BusTelemetryOut,
    ScheduledRouteOut,
    SearchResultsOut,
    ServiceStatusType,
    StopSearchOut,
    StopTimelineStatus,
    TripPlanBusOut,
    TripPlanOut,
)
from app.services.eta_engine import FALLBACK_SPEED_KMH, compute_eta_minutes, haversine_km
from app.services.gtfs_graph_planner import gtfs_graph_planner
from app.services.live_poller import (
    HYD_MAX_LAT,
    HYD_MAX_LON,
    HYD_MIN_LAT,
    HYD_MIN_LON,
)
from app.services.ml_predictor import ml_predictor


@dataclass
class _RawStopPoint:
    stop_id: str
    name: str
    lat: float
    lon: float
    sequence: int
    scheduled_time: str | None = None


@dataclass
class _HydStopIndexItem:
    stop_id: str
    stop_name: str
    lat: float
    lon: float
    norm_name: str
    compact_name: str
    loc_norm: str
    loc_compact: str


@dataclass
class _RouteIndexItem:
    route_id: str
    short_name: str
    long_name: str
    origin: str
    destination: str
    norm_all: str
    compact_all: str


_HYD_STOP_INDEX: list[_HydStopIndexItem] | None = None
_HYD_ROUTE_INDEX: list[_RouteIndexItem] | None = None


def normalize_transit_text(text: str) -> str:
    """Normalize punctuation/spacing so e.g. 'L.B. Nagar' and 'lb nagar' match."""
    cleaned = re.sub(r"[.']", "", (text or "").lower())
    cleaned = re.sub(r"[-_,]+", " ", cleaned)
    return re.sub(r"\s+", " ", cleaned).strip()


def compact_transit_text(text: str) -> str:
    return re.sub(r"[\s/]+", "", normalize_transit_text(text))


def _locality_part(stop_name: str) -> str:
    lower = normalize_transit_text(stop_name)
    for sep in (" twd ", " twds ", " tws ", "(twd "):
        if sep in lower:
            return lower.split(sep, 1)[0].strip()
    return lower


def _search_tokens(query: str) -> list[str]:
    clean = normalize_transit_text(query)
    if not clean:
        return []
    tokens = [clean]
    if "secunderabad" in clean:
        tokens.append(clean.replace("secunderabad", "secunderbad"))
    elif "secunderbad" in clean:
        tokens.append(clean.replace("secunderbad", "secunderabad"))
    return tokens


def _matches_normalized(text: str, query_tokens: list[str]) -> bool:
    norm_text = normalize_transit_text(text)
    comp_text = compact_transit_text(text)
    for tok in query_tokens:
        if tok in norm_text:
            return True
        comp_tok = tok.replace(" ", "")
        if len(comp_tok) >= 3 and comp_tok in comp_text:
            return True
    return False


def _get_hyd_stop_index(db: Session) -> list[_HydStopIndexItem]:
    global _HYD_STOP_INDEX
    if _HYD_STOP_INDEX is not None and len(_HYD_STOP_INDEX) > 0:
        return _HYD_STOP_INDEX

    rows = (
        db.query(GtfsStop.stop_id, GtfsStop.stop_name, GtfsStop.lat, GtfsStop.lon)
        .filter(
            GtfsStop.lat.between(HYD_MIN_LAT, HYD_MAX_LAT),
            GtfsStop.lon.between(HYD_MIN_LON, HYD_MAX_LON),
        )
        .all()
    )
    items: list[_HydStopIndexItem] = []
    for sid, sname, slat, slon in rows:
        norm = normalize_transit_text(sname)
        loc = _locality_part(sname)
        items.append(
            _HydStopIndexItem(
                stop_id=sid,
                stop_name=sname,
                lat=float(slat),
                lon=float(slon),
                norm_name=norm,
                compact_name=norm.replace(" ", ""),
                loc_norm=loc,
                loc_compact=loc.replace(" ", ""),
            )
        )
    if items:
        _HYD_STOP_INDEX = items
    return items


def _get_route_index(db: Session) -> list[_RouteIndexItem]:
    global _HYD_ROUTE_INDEX
    if _HYD_ROUTE_INDEX is not None and len(_HYD_ROUTE_INDEX) > 0:
        return _HYD_ROUTE_INDEX

    rows = db.query(
        GtfsRoute.route_id,
        GtfsRoute.route_short_name,
        GtfsRoute.route_long_name,
        GtfsRoute.origin,
        GtfsRoute.destination,
    ).all()
    items: list[_RouteIndexItem] = []
    for rid, sname, lname, orig, dest in rows:
        combined = f"{sname} {lname} {orig} {dest}"
        norm = normalize_transit_text(combined)
        items.append(
            _RouteIndexItem(
                route_id=rid,
                short_name=sname,
                long_name=lname,
                origin=orig,
                destination=dest,
                norm_all=norm,
                compact_all=re.sub(r"[\s/]+", "", norm),
            )
        )
    if items:
        _HYD_ROUTE_INDEX = items
    return items


import difflib
import math
from app.schemas import TransferConnectionOut
from app.services.ml_predictor import ml_predictor

BUILT_IN_HYD_HUBS: list[tuple[str, float, float, tuple[str, ...]]] = [
    ("Ameerpet", 17.4375, 78.4483, ("ameerpet", "ameerpet x road", "ameerpet metro")),
    ("Charminar", 17.3616, 78.4747, ("charminar", "charminar bus stand")),
    ("Secunderabad", 17.4344, 78.5013, ("secunderabad", "secunderabad station", "rathifile")),
    ("Koti", 17.3854, 78.4836, ("koti", "koti bus terminal", "women college")),
    ("MGBS", 17.3782, 78.4804, ("mgbs", "imlibun", "mahatma gandhi bus station")),
    ("L.B. Nagar", 17.3457, 78.5522, ("lb nagar", "l b nagar", "lal bahadur nagar")),
    ("Dilsukhnagar", 17.3688, 78.5247, ("dilsukhnagar", "dilshuknagar", "dsnr")),
    ("Mehdipatnam", 17.3958, 78.4312, ("mehdipatnam", "mehadipatnam")),
    ("Panjagutta", 17.4259, 78.4512, ("panjagutta", "punjagutta")),
    ("Khairatabad", 17.4106, 78.4610, ("khairatabad", "khairtabad")),
    ("Lakdikapul", 17.4050, 78.4631, ("lakdikapul", "lakdi ka pul")),
    ("Nampally", 17.3910, 78.4675, ("nampally", "hyderabad station", "assembly")),
    ("Abids", 17.3900, 78.4754, ("abids", "gpo abids")),
    ("Afzalgunj", 17.3765, 78.4775, ("afzalgunj", "osmania hospital")),
    ("Kukatpally (KPHB)", 17.4849, 78.4138, ("kukatpally", "kphb", "kukatpally housing board")),
    ("Miyapur", 17.4968, 78.3614, ("miyapur", "miyapur x road")),
    ("Patancheru", 17.5326, 78.2644, ("patancheru",)),
    ("Lingampally", 17.4926, 78.3168, ("lingampally", "bhel lingampally")),
    ("Hitech City", 17.4435, 78.3772, ("hitech city", "hitex", "cyber towers")),
    ("Madhapur", 17.4483, 78.3915, ("madhapur",)),
    ("Gachibowli", 17.4401, 78.3489, ("gachibowli", "gachibowli stadium")),
    ("Kondapur", 17.4622, 78.3568, ("kondapur",)),
    ("Jubilee Hills Check Post", 17.4286, 78.4173, ("jubilee hills", "jubilee hills check post")),
    ("Banjara Hills", 17.4156, 78.4347, ("banjara hills", "road no 12", "care hospital")),
    ("SR Nagar", 17.4433, 78.4426, ("sr nagar", "s r nagar", "sanjeeva reddy nagar")),
    ("Erragadda", 17.4545, 78.4337, ("erragadda",)),
    ("Balanagar", 17.4682, 78.4472, ("balanagar",)),
    ("Begumpet", 17.4436, 78.4620, ("begumpet",)),
    ("Paradise", 17.4431, 78.4875, ("paradise", "paradise x road")),
    ("Tarnaka", 17.4278, 78.5320, ("tarnaka",)),
    ("Habsiguda", 17.4201, 78.5407, ("habsiguda",)),
    ("Uppal", 17.4058, 78.5591, ("uppal", "uppal x road")),
    ("Nagole", 17.3903, 78.5587, ("nagole", "nagole x road")),
    ("ECIL X Road", 17.4694, 78.5608, ("ecil", "ecil x road")),
    ("Malkajgiri", 17.4477, 78.5262, ("malkajgiri",)),
    ("JBS", 17.4489, 78.4979, ("jbs", "jubilee bus station")),
    ("Suchitra", 17.5030, 78.4774, ("suchitra",)),
    ("Medchal", 17.6297, 78.4814, ("medchal",)),
    ("Kompally", 17.5370, 78.4856, ("kompally",)),
    ("Shamshabad (RGIA)", 17.2543, 78.4290, ("shamshabad", "rgia", "airport")),
    ("Aramghar", 17.3316, 78.4375, ("aramghar",)),
    ("Tolichowki", 17.3995, 78.4139, ("tolichowki",)),
    ("Raidurg", 17.4346, 78.3812, ("raidurg", "mindspace")),
    ("Hayathnagar", 17.3261, 78.6041, ("hayathnagar",)),
    ("Kothapet", 17.3725, 78.5453, ("kothapet",)),
    ("Malakpet", 17.3749, 78.4981, ("malakpet",)),
    ("Chaderghat", 17.3779, 78.4892, ("chaderghat",)),
    ("Shalibanda", 17.3502, 78.4730, ("shalibanda",)),
    ("Bahadurpura", 17.3522, 78.4586, ("bahadurpura",)),
    ("Falaknuma", 17.3313, 78.4673, ("falaknuma",)),
    ("Sanath Nagar", 17.4567, 78.4437, ("sanath nagar", "sanathnagar")),
    ("Moosapet", 17.4688, 78.4240, ("moosapet",)),
    ("Bowenpally", 17.4694, 78.4732, ("bowenpally",)),
    ("Alwal", 17.5008, 78.5041, ("alwal",)),
    ("Kachiguda", 17.3869, 78.4956, ("kachiguda",)),
    ("Tank Bund", 17.4150, 78.4771, ("tank bund", "secretariat")),
    ("Somajiguda", 17.4237, 78.4573, ("somajiguda",)),
    ("Yousufguda", 17.4357, 78.4316, ("yousufguda",)),
    ("JNTU", 17.4987, 78.3910, ("jntu", "jntuh")),
    ("BHEL", 17.4998, 78.3016, ("bhel",)),
    ("Chanda Nagar", 17.4938, 78.3292, ("chanda nagar", "chandanagar")),
    ("Jeedimetla", 17.5174, 78.4560, ("jeedimetla",)),
    ("Amberpet", 17.3924, 78.5162, ("amberpet",)),
    ("Waverock", 17.4173, 78.3407, ("waverock", "nanakramguda")),
    ("Borabanda", 17.4508, 78.4117, ("borabanda",)),
]

TRANSFER_HUB_NAMES: list[str] = [
    "Ameerpet",
    "Koti",
    "MGBS",
    "Secunderabad",
    "Nampally",
    "Lakdikapul",
    "Mehdipatnam",
    "Dilsukhnagar",
    "L.B. Nagar",
    "Panjagutta",
    "Afzalgunj",
    "Uppal",
    "Tarnaka",
    "Begumpet",
    "Kukatpally (KPHB)",
]

MAJOR_TGSRTC_CORRIDORS: list[dict[str, object]] = [
    {
        "routes": ["9", "9K", "9X", "9M", "9Y", "9F", "9K/230", "9X/229", "9A"],
        "stops": [
            "jeedimetla",
            "balanagar",
            "sanath nagar",
            "borabanda",
            "erragadda",
            "sr nagar",
            "ameerpet",
            "panjagutta",
            "somajiguda",
            "khairatabad",
            "lakdikapul",
            "nampally",
            "abids",
            "koti",
            "afzalgunj",
            "charminar",
        ],
        "meta": {
            "9": ("Jeedimetla", "Charminar"),
            "9K": ("Kukatpally (KPHB)", "Charminar"),
            "9X": ("Jeedimetla", "Charminar"),
            "9M": ("Sanath Nagar", "Charminar"),
            "9Y": ("Yousufguda", "Charminar"),
            "9F": ("Borabanda", "Charminar"),
        },
        "first_sec": 5 * 3600 + 30 * 60,
        "last_sec": 22 * 3600 + 15 * 60,
        "headway_sec": 18 * 60,
    },
    {
        "routes": ["218C", "218D"],
        "stops": [
            "patancheru",
            "bhel",
            "chanda nagar",
            "lingampally",
            "miyapur",
            "jntu",
            "kukatpally (kphb)",
            "moosapet",
            "erragadda",
            "sr nagar",
            "ameerpet",
            "panjagutta",
            "khairatabad",
            "lakdikapul",
            "nampally",
            "abids",
            "koti",
            "mgbs",
            "afzalgunj",
            "charminar",
        ],
        "meta": {"218C": ("Patancheru", "Charminar"), "218D": ("Patancheru", "Charminar")},
        "first_sec": 5 * 3600 + 20 * 60,
        "last_sec": 22 * 3600 + 30 * 60,
        "headway_sec": 20 * 60,
    },
    {
        "routes": ["218", "218L", "225L"],
        "stops": [
            "patancheru",
            "bhel",
            "chanda nagar",
            "lingampally",
            "miyapur",
            "jntu",
            "kukatpally (kphb)",
            "moosapet",
            "erragadda",
            "sr nagar",
            "ameerpet",
            "panjagutta",
            "khairatabad",
            "lakdikapul",
            "nampally",
            "abids",
            "koti",
            "mgbs",
        ],
        "meta": {"218": ("Patancheru", "Koti")},
        "first_sec": 5 * 3600 + 20 * 60,
        "last_sec": 22 * 3600 + 30 * 60,
        "headway_sec": 15 * 60,
    },
    {
        "routes": ["219", "250C/219"],
        "stops": [
            "patancheru",
            "bhel",
            "chanda nagar",
            "lingampally",
            "miyapur",
            "jntu",
            "kukatpally (kphb)",
            "moosapet",
            "erragadda",
            "sr nagar",
            "ameerpet",
            "begumpet",
            "paradise",
            "secunderabad",
            "tarnaka",
            "ecil x road",
        ],
        "meta": {"219": ("Patancheru", "Secunderabad")},
        "first_sec": 5 * 3600 + 25 * 60,
        "last_sec": 22 * 3600 + 20 * 60,
        "headway_sec": 15 * 60,
    },
    {
        "routes": ["10", "10H", "10F", "10K", "10W", "10H/251"],
        "stops": [
            "secunderabad",
            "paradise",
            "begumpet",
            "ameerpet",
            "yousufguda",
            "jubilee hills check post",
            "madhapur",
            "hitech city",
            "raidurg",
            "kondapur",
            "gachibowli",
        ],
        "meta": {
            "10H": ("Secunderabad", "Kondapur"),
            "10": ("Secunderabad", "Kondapur"),
            "10F": ("Secunderabad", "Borabanda"),
        },
        "first_sec": 5 * 3600 + 30 * 60,
        "last_sec": 22 * 3600 + 30 * 60,
        "headway_sec": 12 * 60,
    },
    {
        "routes": ["49M", "250/49M", "49"],
        "stops": [
            "secunderabad",
            "paradise",
            "tank bund",
            "khairatabad",
            "panjagutta",
            "banjara hills",
            "mehdipatnam",
        ],
        "meta": {"49M": ("Secunderabad", "Mehdipatnam")},
        "first_sec": 5 * 3600 + 40 * 60,
        "last_sec": 22 * 3600 + 15 * 60,
        "headway_sec": 15 * 60,
    },
    {
        "routes": ["49A", "49A/G", "8A", "8C", "8R", "2Z", "1Z"],
        "stops": [
            "secunderabad",
            "paradise",
            "tank bund",
            "abids",
            "koti",
            "afzalgunj",
            "charminar",
        ],
        "meta": {
            "8A": ("Secunderabad", "Charminar"),
            "8C": ("Secunderabad", "Charminar"),
            "49A": ("Secunderabad", "Charminar"),
        },
        "first_sec": 5 * 3600 + 30 * 60,
        "last_sec": 22 * 3600 + 30 * 60,
        "headway_sec": 15 * 60,
    },
    {
        "routes": ["158H", "158", "216"],
        "stops": [
            "mehdipatnam",
            "tolichowki",
            "waverock",
            "gachibowli",
            "hitech city",
            "kondapur",
            "lingampally",
        ],
        "meta": {
            "158H": ("Mehdipatnam", "Lingampally"),
            "216": ("Mehdipatnam", "Lingampally"),
        },
        "first_sec": 5 * 3600 + 45 * 60,
        "last_sec": 22 * 3600,
        "headway_sec": 20 * 60,
    },
    {
        "routes": ["222", "222A"],
        "stops": [
            "koti",
            "abids",
            "nampally",
            "lakdikapul",
            "panjagutta",
            "ameerpet",
            "sr nagar",
            "erragadda",
            "moosapet",
            "kukatpally (kphb)",
            "miyapur",
            "chanda nagar",
            "lingampally",
            "bhel",
            "patancheru",
        ],
        "meta": {"222A": ("Koti", "Patancheru")},
        "first_sec": 5 * 3600 + 30 * 60,
        "last_sec": 22 * 3600,
        "headway_sec": 20 * 60,
    },
    {
        "routes": ["1L", "1"],
        "stops": [
            "l.b. nagar",
            "kothapet",
            "dilsukhnagar",
            "malakpet",
            "chaderghat",
            "koti",
            "abids",
            "nampally",
            "lakdikapul",
            "khairatabad",
            "panjagutta",
            "ameerpet",
            "begumpet",
            "secunderabad",
        ],
        "meta": {"1L": ("L.B. Nagar", "Secunderabad")},
        "first_sec": 5 * 3600 + 30 * 60,
        "last_sec": 22 * 3600 + 20 * 60,
        "headway_sec": 15 * 60,
    },
    {
        "routes": ["90L", "90D", "102", "102C"],
        "stops": [
            "hayathnagar",
            "l.b. nagar",
            "kothapet",
            "dilsukhnagar",
            "malakpet",
            "chaderghat",
            "mgbs",
            "afzalgunj",
            "charminar",
            "koti",
            "tank bund",
            "secunderabad",
        ],
        "meta": {
            "90L": ("L.B. Nagar", "Secunderabad"),
            "102": ("Dilsukhnagar", "Charminar"),
        },
        "first_sec": 5 * 3600 + 20 * 60,
        "last_sec": 22 * 3600 + 30 * 60,
        "headway_sec": 15 * 60,
    },
    {
        "routes": ["72J", "72H", "72", "72H/205"],
        "stops": [
            "koti",
            "malakpet",
            "dilsukhnagar",
            "l.b. nagar",
            "kothapet",
            "nagole",
            "uppal",
            "habsiguda",
            "tarnaka",
            "secunderabad",
            "jbs",
        ],
        "meta": {
            "72J": ("L.B. Nagar", "Secunderabad"),
            "72H": ("L.B. Nagar", "JBS"),
        },
        "first_sec": 5 * 3600 + 30 * 60,
        "last_sec": 22 * 3600 + 15 * 60,
        "headway_sec": 18 * 60,
    },
    {
        "routes": ["300", "300/251"],
        "stops": [
            "uppal",
            "nagole",
            "l.b. nagar",
            "aramghar",
            "mehdipatnam",
        ],
        "meta": {"300": ("Uppal", "Mehdipatnam")},
        "first_sec": 5 * 3600 + 40 * 60,
        "last_sec": 22 * 3600,
        "headway_sec": 18 * 60,
    },
    {
        "routes": ["113M", "113M/217", "113"],
        "stops": [
            "uppal",
            "habsiguda",
            "tarnaka",
            "amberpet",
            "koti",
            "abids",
            "nampally",
            "lakdikapul",
            "mehdipatnam",
        ],
        "meta": {"113M": ("Uppal", "Mehdipatnam")},
        "first_sec": 5 * 3600 + 35 * 60,
        "last_sec": 22 * 3600 + 10 * 60,
        "headway_sec": 16 * 60,
    },
]


def _dist_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    d_lat = math.radians(lat2 - lat1)
    d_lon = math.radians(lon2 - lon1)
    a = (
        math.sin(d_lat / 2) ** 2
        + math.cos(math.radians(lat1))
        * math.cos(math.radians(lat2))
        * math.sin(d_lon / 2) ** 2
    )
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


def _hub_lookup_map() -> dict[str, tuple[str, float, float]]:
    mapping: dict[str, tuple[str, float, float]] = {}
    for canonical, lat, lon, aliases in BUILT_IN_HYD_HUBS:
        entry = (canonical, lat, lon)
        mapping[compact_transit_text(canonical)] = entry
        for al in aliases:
            mapping[compact_transit_text(al)] = entry
    return mapping


_HUB_ALIAS_LOOKUP = _hub_lookup_map()


def resolve_stop_query(
    query: str, db: Session
) -> tuple[str, bool, tuple[str, float, float] | None]:
    """Resolve typos and punctuation variants to canonical Hyderabad stop names."""
    raw = (query or "").strip()
    if not raw:
        return "", False, None

    comp_q = compact_transit_text(raw)
    if not comp_q:
        return raw, False, None

    # 1. Exact built-in hub or alias match (punctuation-insensitive)
    if comp_q in _HUB_ALIAS_LOOKUP:
        canonical, lat, lon = _HUB_ALIAS_LOOKUP[comp_q]
        return canonical, False, (canonical, lat, lon)

    # 2. Prefix match on built-in hubs (e.g. "ameerpe" -> "Ameerpet")
    if len(comp_q) >= 4:
        prefix_hits: list[tuple[str, float, float]] = []
        for canonical, lat, lon, aliases in BUILT_IN_HYD_HUBS:
            can_comp = compact_transit_text(canonical)
            if can_comp.startswith(comp_q) or any(
                compact_transit_text(al).startswith(comp_q) for al in aliases
            ):
                prefix_hits.append((canonical, lat, lon))
        if prefix_hits:
            prefix_hits.sort(key=lambda h: len(h[0]))
            chosen = prefix_hits[0]
            corrected = compact_transit_text(chosen[0]) != comp_q
            return chosen[0], corrected, chosen

    # 3. Exact physical locality match in GTFS stops
    stop_index = _get_hyd_stop_index(db)
    for item in stop_index:
        if item.loc_compact == comp_q or item.compact_name == comp_q:
            label = item.stop_name
            return label, False, (label, item.lat, item.lon)

    # 4. Difflib fuzzy match across built-in hubs + aliases first
    hub_keys = list(_HUB_ALIAS_LOOKUP.keys())
    close_hubs = difflib.get_close_matches(comp_q, hub_keys, n=1, cutoff=0.72)
    if close_hubs:
        chosen = _HUB_ALIAS_LOOKUP[close_hubs[0]]
        corrected = compact_transit_text(chosen[0]) != comp_q
        return chosen[0], corrected, chosen

    # 5. Difflib fuzzy match across GTFS locality names
    loc_to_item: dict[str, _HydStopIndexItem] = {}
    for item in stop_index:
        if len(item.loc_compact) >= 4 and item.loc_compact not in loc_to_item:
            loc_to_item[item.loc_compact] = item
    close_locs = difflib.get_close_matches(comp_q, list(loc_to_item.keys()), n=1, cutoff=0.74)
    if close_locs:
        hit_item = loc_to_item[close_locs[0]]
        clean_name = re.sub(
            r"\s+(Bus Stop|Metro Station|Bus Station)$",
            "",
            hit_item.stop_name,
            flags=re.IGNORECASE,
        ).strip()
        corrected = compact_transit_text(clean_name) != comp_q
        return clean_name, corrected, (clean_name, hit_item.lat, hit_item.lon)

    # 6. Fallback substring match on built-in hubs
    for canonical, lat, lon, aliases in BUILT_IN_HYD_HUBS:
        if len(comp_q) >= 4 and (
            comp_q in compact_transit_text(canonical)
            or any(comp_q in compact_transit_text(al) for al in aliases)
        ):
            corrected = compact_transit_text(canonical) != comp_q
            return canonical, corrected, (canonical, lat, lon)

    return raw, False, None


def _is_physical_locality_match(loc_norm: str, loc_compact: str, tokens: list[str]) -> bool:
    for t in tokens:
        if t in loc_norm:
            return True
        ct = t.replace(" ", "")
        if len(ct) >= 3 and ct in loc_compact:
            return True
    return False


def _query_matching_hyd_stops(
    query: str,
    db: Session,
    max_rows: int = 80,
    prefer_physical_only: bool = False,
) -> list[GtfsStop]:
    tokens = _search_tokens(query)
    if not tokens:
        return []

    resolved_name, _corrected, resolved_hub = resolve_stop_query(query, db)
    search_tokens = list(tokens)
    for rt in _search_tokens(resolved_name):
        if rt not in search_tokens:
            search_tokens.append(rt)

    stop_index = _get_hyd_stop_index(db)
    matched: list[_HydStopIndexItem] = []
    for item in stop_index:
        hit = False
        for t in search_tokens:
            ct = t.replace(" ", "")
            if t in item.norm_name or (len(ct) >= 3 and ct in item.compact_name):
                hit = True
                break
        if hit:
            matched.append(item)

    needle = search_tokens[0]
    comp_needle = needle.replace(" ", "")
    resolved_comp = compact_transit_text(resolved_name)
    matched.sort(
        key=lambda item: (
            0
            if resolved_comp
            and (item.loc_compact == resolved_comp or item.compact_name == resolved_comp)
            else 1,
            0
            if _is_physical_locality_match(item.loc_norm, item.loc_compact, search_tokens)
            else 1,
            0
            if item.loc_norm == needle or item.loc_compact == comp_needle
            else (
                1
                if item.loc_norm.startswith(needle)
                or item.loc_compact.startswith(comp_needle)
                else 2
            ),
            len(item.stop_name),
            item.norm_name,
        )
    )
    if prefer_physical_only:
        physical = [
            item
            for item in matched
            if _is_physical_locality_match(item.loc_norm, item.loc_compact, search_tokens)
        ]
        if physical:
            matched = physical

    rows_out = [
        GtfsStop(
            stop_id=item.stop_id,
            stop_name=item.stop_name,
            lat=item.lat,
            lon=item.lon,
        )
        for item in matched[:max_rows]
    ]

    if not rows_out and resolved_hub:
        hub_name, hub_lat, hub_lon = resolved_hub
        slug = re.sub(r"[^a-z0-9]+", "_", hub_name.lower()).strip("_")
        rows_out.append(
            GtfsStop(
                stop_id=f"hub_{slug}",
                stop_name=hub_name,
                lat=hub_lat,
                lon=hub_lon,
            )
        )
    return rows_out


def search_hyderabad_stops(
    query: str,
    db: Session,
    limit: int = 8,
    lat: float | None = None,
    lon: float | None = None,
) -> list[StopSearchOut]:
    """Return top matching real Hyderabad GTFS stops only (with area & serving routes)."""
    if not gtfs_graph_planner.is_loaded:
        gtfs_graph_planner.load_from_sqlite()
    real_hits = gtfs_graph_planner.search_real_stops(
        query=query,
        limit=limit,
        near_lat=lat,
        near_lon=lon,
    )
    if real_hits:
        return real_hits

    rows = _query_matching_hyd_stops(query, db, max_rows=limit * 3)
    out: list[StopSearchOut] = []
    seen: set[str] = set()
    for row in rows:
        if row.stop_id.startswith("hub_"):
            continue
        norm = compact_transit_text(row.stop_name)
        if not norm or norm in seen:
            continue
        seen.add(norm)
        out.append(
            StopSearchOut(
                id=row.stop_id,
                name=row.stop_name,
                lat=row.lat,
                lng=row.lon,
                area=_locality_part(row.stop_name).title(),
                routes=[],
            )
        )
        if len(out) >= limit:
            break
    return out


def _fetch_trip_stops(trip_id: str, db: Session) -> list[_RawStopPoint]:
    rows = (
        db.query(
            GtfsStop.stop_id,
            GtfsStop.stop_name,
            GtfsStop.lat,
            GtfsStop.lon,
            GtfsStopTime.stop_sequence,
            GtfsStopTime.arrival_time,
        )
        .join(GtfsStopTime, GtfsStop.stop_id == GtfsStopTime.stop_id)
        .filter(GtfsStopTime.trip_id == trip_id)
        .order_by(GtfsStopTime.stop_sequence.asc())
        .all()
    )
    return [
        _RawStopPoint(
            stop_id=r[0],
            name=r[1],
            lat=float(r[2]),
            lon=float(r[3]),
            sequence=int(r[4]),
            scheduled_time=r[5],
        )
        for r in rows
    ]


def _resolve_stops_for_bus(
    bus: BusTelemetryOut, db: Session
) -> tuple[list[_RawStopPoint], str | None, str]:
    """Load ordered stops from smartbus.db stop_times, or gracefully synthesize them."""
    if bus.tripId:
        stops = _fetch_trip_stops(bus.tripId, db)
        if len(stops) >= 2:
            return stops, bus.tripId, "gtfs_stop_times"

    candidate_route_ids: list[str] = []
    if bus.routeId:
        candidate_route_ids.append(bus.routeId)
    else:
        matched_routes = (
            db.query(GtfsRoute.route_id)
            .filter(GtfsRoute.route_short_name == bus.routeNumber)
            .limit(4)
            .all()
        )
        candidate_route_ids.extend(r[0] for r in matched_routes)

    for rid in candidate_route_ids:
        trip_rows = (
            db.query(GtfsTrip.trip_id)
            .filter(GtfsTrip.route_id == rid)
            .limit(4)
            .all()
        )
        for (tid,) in trip_rows:
            stops = _fetch_trip_stops(tid, db)
            if len(stops) >= 2:
                return stops, tid, "gtfs_stop_times"

    if not gtfs_graph_planner.is_loaded:
        gtfs_graph_planner.load_from_sqlite()
    sched_route = gtfs_graph_planner.get_route_schedule(bus.routeId or bus.routeNumber)
    if sched_route and len(sched_route.stops) >= 2:
        return (
            [
                _RawStopPoint(
                    stop_id=s.id,
                    name=s.name,
                    lat=s.lat,
                    lon=s.lng,
                    sequence=idx + 1,
                )
                for idx, s in enumerate(sched_route.stops)
            ],
            bus.tripId,
            "gtfs_stop_times",
        )

    # Graceful synthesis from live stops / routePath / origin / nextStop / destination
    synthesized: list[_RawStopPoint] = []
    seen: set[str] = set()
    for idx, s in enumerate(bus.stops):
        norm = s.name.strip().lower()
        if norm in seen:
            continue
        seen.add(norm)
        synthesized.append(
            _RawStopPoint(
                stop_id=s.id,
                name=s.name,
                lat=s.lat,
                lon=s.lng,
                sequence=idx + 1,
            )
        )

    if len(synthesized) == 1:
        only = synthesized[0]
        origin_name = bus.origin.strip() if bus.origin.strip() else "Hyderabad Origin"
        dest_name = (
            bus.destination.strip()
            if bus.destination.strip()
            else f"{bus.routeNumber} Terminal"
        )
        items: list[_RawStopPoint] = []
        if origin_name.lower() != only.name.lower():
            items.append(
                _RawStopPoint(
                    stop_id=f"{bus.id}-origin",
                    name=origin_name,
                    lat=bus.lat,
                    lon=bus.lng,
                    sequence=1,
                )
            )
        items.append(
            _RawStopPoint(
                stop_id=only.stop_id,
                name=only.name,
                lat=only.lat,
                lon=only.lon,
                sequence=len(items) + 1,
            )
        )
        if dest_name.lower() not in {p.name.lower() for p in items}:
            end_pt = bus.routePath[-1] if bus.routePath else None
            items.append(
                _RawStopPoint(
                    stop_id=f"{bus.id}-dest",
                    name=dest_name,
                    lat=end_pt.lat if end_pt else only.lat + 0.012,
                    lon=end_pt.lng if end_pt else only.lon + 0.012,
                    sequence=len(items) + 1,
                )
            )
        synthesized = items

    if not synthesized:
        synthesized = [
            _RawStopPoint(
                stop_id=f"{bus.id}-origin",
                name=bus.origin or "Hyderabad",
                lat=bus.lat,
                lon=bus.lng,
                sequence=1,
            ),
            _RawStopPoint(
                stop_id=f"{bus.id}-next",
                name=bus.nextStop,
                lat=bus.lat + 0.005,
                lon=bus.lng + 0.005,
                sequence=2,
            ),
            _RawStopPoint(
                stop_id=f"{bus.id}-dest",
                name=bus.destination or f"TGSRTC {bus.routeNumber}",
                lat=bus.lat + 0.012,
                lon=bus.lng + 0.012,
                sequence=3,
            ),
        ]

    return synthesized, bus.tripId, "synthesized"


def get_bus_stops_timeline(
    bus: BusTelemetryOut,
    db: Session,
    realtime_stop_times: dict[str, int] | None = None,
) -> BusStopsTimelineOut:
    """Compute passed / current / upcoming timeline stops with TripUpdate + IST clock ETAs."""
    raw_stops, resolved_trip_id, source = _resolve_stops_for_bus(bus, db)
    tu_map = realtime_stop_times or {}

    pred = ml_predictor.predict_delay(
        route_id=bus.routeNumber,
        lat=bus.lat,
        lon=bus.lng,
        speed_kmh=bus.speedKmh,
        timestamp=bus.updatedAt,
    )
    ml_delay_mins = float(pred["predicted_delay_mins"])

    distances = [haversine_km(bus.lat, bus.lng, s.lat, s.lon) for s in raw_stops]
    closest_idx = min(range(len(raw_stops)), key=lambda i: distances[i])

    # Check if the bus has progressed past closest_idx toward closest_idx + 1
    current_idx = closest_idx
    progress_ratio = float(closest_idx)

    if bus.motionState == "arrived":
        current_idx = len(raw_stops) - 1
        progress_ratio = float(current_idx)
    elif distances[closest_idx] <= 0.12:
        current_idx = closest_idx
        progress_ratio = float(closest_idx)
    elif closest_idx + 1 < len(raw_stops):
        cur_s = raw_stops[closest_idx]
        nxt_s = raw_stops[closest_idx + 1]
        seg_dlat = nxt_s.lat - cur_s.lat
        seg_dlon = nxt_s.lon - cur_s.lon
        seg_len2 = seg_dlat * seg_dlat + seg_dlon * seg_dlon
        bus_dlat = bus.lat - cur_s.lat
        bus_dlon = bus.lng - cur_s.lon
        dot = bus_dlat * seg_dlat + bus_dlon * seg_dlon
        if dot > 0 and seg_len2 > 1e-10:
            frac = max(0.05, min(0.95, dot / seg_len2))
            current_idx = closest_idx + 1
            progress_ratio = round(closest_idx + frac, 2)
    elif closest_idx > 0:
        progress_ratio = round(max(0.0, closest_idx - 0.3), 2)

    is_bus_stopped = (
        bus.speedKmh <= 0.5
        or bus.motionState == "stopped"
        or bus.motionState == "arrived"
    )
    effective_speed = bus.speedKmh if bus.speedKmh >= 5.0 else FALLBACK_SPEED_KMH
    now_epoch = datetime.now(timezone.utc).timestamp()
    ist_tz = timezone(timedelta(hours=5, minutes=30))

    items: list[BusStopTimelineItem] = []
    cum_dist_km = 0.0
    used_realtime_tu = False

    for idx, stop in enumerate(raw_stops):
        sched_sec = _parse_gtfs_time_seconds(stop.scheduled_time)
        sched_display = _format_ist_12h(sched_sec) if sched_sec is not None else None
        pred_clock: str | None = None
        is_rt_pred = False

        if idx < current_idx:
            status: StopTimelineStatus = "passed"
            dist_out = 0.0
            eta_out = 0
        else:
            if idx == current_idx:
                status = "current"
                cum_dist_km = distances[idx]
            else:
                status = "upcoming"
                prev_s = raw_stops[idx - 1]
                cum_dist_km += haversine_km(prev_s.lat, prev_s.lon, stop.lat, stop.lon)

            dist_out = round(cum_dist_km, 2)
            tu_pred_ts = tu_map.get(stop.stop_id)
            if tu_pred_ts is not None and tu_pred_ts > now_epoch:
                used_realtime_tu = True
                is_rt_pred = True
                eta_out = max(0, int(round((tu_pred_ts - now_epoch) / 60.0)))
                pred_ist = datetime.fromtimestamp(float(tu_pred_ts), tz=ist_tz)
                pred_clock = _format_ist_12h(
                    pred_ist.hour * 3600 + pred_ist.minute * 60 + pred_ist.second
                )
            elif is_bus_stopped:
                eta_out = 0
                pred_clock = "Paused / Traffic"
            else:
                base_mins = (cum_dist_km / max(10.0, effective_speed)) * 60.0
                ml_portion = ml_delay_mins * min(1.0, max(0.15, cum_dist_km / 6.0))
                if status == "current" and dist_out <= 0.08:
                    eta_out = 0
                else:
                    eta_out = max(1, round(base_mins + ml_portion))
                pred_ts = now_epoch + eta_out * 60.0
                pred_ist = datetime.fromtimestamp(pred_ts, tz=ist_tz)
                pred_clock = _format_ist_12h(
                    pred_ist.hour * 3600 + pred_ist.minute * 60 + pred_ist.second
                )

        items.append(
            BusStopTimelineItem(
                id=stop.stop_id,
                name=stop.name,
                lat=round(stop.lat, 6),
                lng=round(stop.lon, 6),
                sequence=stop.sequence,
                status=status,
                distanceKm=dist_out,
                etaMinutes=eta_out,
                scheduledTime=sched_display,
                predictedArrivalTime=pred_clock,
                isRealtimePrediction=is_rt_pred,
            )
        )

    out_source: Literal["gtfs_stop_times", "trip_updates", "synthesized"] = (
        "trip_updates"
        if used_realtime_tu
        else ("gtfs_stop_times" if source == "gtfs_stop_times" else "synthesized")
    )
    timeline_status: Literal["live", "stopped", "signal_lost", "trip_ended"] = (
        "trip_ended"
        if bus.lifecycleState == "trip_ended"
        else (
            "signal_lost"
            if bus.lifecycleState == "signal_lost"
            else ("stopped" if is_bus_stopped else "live")
        )
    )
    status_msg = (
        f"Trip ended at {bus.scheduledEndIST}"
        if timeline_status == "trip_ended" and bus.scheduledEndIST
        else (
            "Signal lost"
            if timeline_status == "signal_lost"
            else ("Paused / Traffic" if is_bus_stopped else None)
        )
    )

    return BusStopsTimelineOut(
        busId=bus.id,
        routeNumber=bus.routeNumber,
        routeName=bus.routeName,
        tripId=resolved_trip_id,
        source=out_source,
        status=timeline_status,
        statusMessage=status_msg,
        gpsAgeSeconds=bus.gpsAgeSeconds,
        isBusStopped=is_bus_stopped,
        currentStopIndex=current_idx,
        progressRatio=progress_ratio,
        mlPredictedDelayMins=ml_delay_mins,
        stops=items,
    )


def _corridor_stop_index(corridor_stops: list[str], label: str) -> int | None:
    label_norm = normalize_transit_text(label)
    label_comp = compact_transit_text(label)
    if not label_comp or len(label_comp) < 3:
        return None
    for idx, stop_name in enumerate(corridor_stops):
        sc = compact_transit_text(stop_name)
        sn = normalize_transit_text(stop_name)
        if (
            sc == label_comp
            or sn == label_norm
            or (len(label_comp) >= 4 and len(sc) >= 4 and (label_comp in sc or sc in label_comp))
            or (len(label_norm) >= 4 and len(sn) >= 4 and (label_norm in sn or sn in label_norm))
        ):
            return idx
    return None


def _route_matches_corridor(route_number: str, corridor_routes: list[str]) -> bool:
    rn = compact_transit_text(route_number).upper()
    if not rn:
        return False
    parts = [compact_transit_text(p).upper() for p in re.split(r"[/\-]", route_number) if p.strip()]
    for cr in corridor_routes:
        cr_comp = compact_transit_text(cr).upper()
        if rn == cr_comp or cr_comp in parts:
            return True
    return False


def _match_corridor_live_buses(
    from_label: str,
    to_label: str,
    orig_lat: float,
    orig_lng: float,
    dest_lat: float,
    dest_lng: float,
    buses: list[BusTelemetryOut],
    existing_ids: set[str],
    limit: int = 8,
) -> list[TripPlanBusOut]:
    matched: list[TripPlanBusOut] = []
    seen_ids = set(existing_ids)

    for corridor in MAJOR_TGSRTC_CORRIDORS:
        stops: list[str] = corridor["stops"]  # type: ignore[assignment]
        routes: list[str] = corridor["routes"]  # type: ignore[assignment]
        oi = _corridor_stop_index(stops, from_label)
        di = _corridor_stop_index(stops, to_label)
        if oi is None or di is None or oi == di:
            continue

        forward = oi < di
        for bus in buses:
            if bus.id in seen_ids:
                continue
            if not _route_matches_corridor(bus.routeNumber, routes):
                continue

            bus_dest_idx = _corridor_stop_index(stops, bus.destination or bus.routeName)
            if bus_dest_idx is not None:
                if forward and bus_dest_idx < oi:
                    continue
                if not forward and bus_dest_idx > oi:
                    continue

            dist_to_orig = _dist_km(bus.lat, bus.lng, orig_lat, orig_lng)
            spd = bus.speedKmh if bus.speedKmh >= 10 else 20.0
            eta_orig = max(1, int(round((dist_to_orig / spd) * 60)))
            trip_km = max(1.0, _dist_km(orig_lat, orig_lng, dest_lat, dest_lng) * 1.25)
            trip_mins = max(5, int(round((trip_km / spd) * 60)))
            pred = ml_predictor.predict_delay(
                route_id=bus.routeNumber,
                lat=bus.lat,
                lon=bus.lng,
                speed_kmh=bus.speedKmh,
                timestamp=bus.updatedAt,
            )

            seen_ids.add(bus.id)
            matched.append(
                TripPlanBusOut(
                    busId=bus.id,
                    routeNumber=bus.routeNumber,
                    routeShortName=bus.routeNumber,
                    routeName=bus.routeName,
                    currentStop=bus.nextStop,
                    originStopName=from_label,
                    destinationStopName=to_label,
                    etaToOriginMins=eta_orig,
                    estimatedTripMins=trip_mins,
                    mlPredictedDelayMins=float(pred["predicted_delay_mins"]),
                    congestionLevel=pred["congestion_level"],
                    speedKmh=bus.speedKmh,
                    motionState=bus.motionState,
                    severity=bus.severity,
                    matchSource="corridor_match",
                )
            )
            if len(matched) >= limit:
                return matched

    return matched


def _find_gtfs_or_corridor_live_leg(
    from_label: str,
    to_label: str,
    orig_lat: float,
    orig_lng: float,
    dest_lat: float,
    dest_lng: float,
    buses: list[BusTelemetryOut],
    db: Session,
    limit: int = 4,
) -> list[TripPlanBusOut]:
    leg_results: list[TripPlanBusOut] = []
    seen: set[str] = set()

    from_comp = compact_transit_text(from_label)
    to_comp = compact_transit_text(to_label)
    for bus in buses:
        if not bus.stops or not from_comp or not to_comp:
            continue
        o_idx = -1
        d_idx = -1
        for i, st in enumerate(bus.stops):
            sc = compact_transit_text(st.name)
            if o_idx < 0 and len(sc) >= 4 and (from_comp in sc or sc in from_comp):
                o_idx = i
            elif o_idx >= 0 and i > o_idx and len(sc) >= 4 and (to_comp in sc or sc in to_comp):
                d_idx = i
                break
        if o_idx >= 0 and d_idx > o_idx:
            dist_to_orig = _dist_km(bus.lat, bus.lng, orig_lat, orig_lng)
            spd = bus.speedKmh if bus.speedKmh >= 10 else 20.0
            eta_orig = max(1, int(round((dist_to_orig / spd) * 60)))
            trip_km = max(1.0, _dist_km(orig_lat, orig_lng, dest_lat, dest_lng) * 1.25)
            trip_mins = max(5, int(round((trip_km / spd) * 60)))
            pred = ml_predictor.predict_delay(
                route_id=bus.routeNumber,
                lat=bus.lat,
                lon=bus.lng,
                speed_kmh=bus.speedKmh,
                timestamp=bus.updatedAt,
            )
            seen.add(bus.id)
            leg_results.append(
                TripPlanBusOut(
                    busId=bus.id,
                    routeNumber=bus.routeNumber,
                    routeShortName=bus.routeNumber,
                    routeName=bus.routeName,
                    currentStop=bus.nextStop,
                    originStopName=from_label,
                    destinationStopName=to_label,
                    etaToOriginMins=eta_orig,
                    estimatedTripMins=trip_mins,
                    mlPredictedDelayMins=float(pred["predicted_delay_mins"]),
                    congestionLevel=pred["congestion_level"],
                    speedKmh=bus.speedKmh,
                    motionState=bus.motionState,
                    severity=bus.severity,
                    matchSource="corridor_match",
                )
            )

    if len(leg_results) < limit:
        corridor_hits = _match_corridor_live_buses(
            from_label=from_label,
            to_label=to_label,
            orig_lat=orig_lat,
            orig_lng=orig_lng,
            dest_lat=dest_lat,
            dest_lng=dest_lng,
            buses=buses,
            existing_ids=seen,
            limit=limit - len(leg_results),
        )
        leg_results.extend(corridor_hits)

    if not leg_results and buses:
        orig_rows = _query_matching_hyd_stops(from_label, db, max_rows=12, prefer_physical_only=True)
        dest_rows = _query_matching_hyd_stops(to_label, db, max_rows=12, prefer_physical_only=True)
        if orig_rows and dest_rows:
            orig_ids = {r.stop_id for r in orig_rows}
            dest_ids = {r.stop_id for r in dest_rows}
            trip_map = {b.tripId: b for b in buses if b.tripId}
            if trip_map:
                st_rows = (
                    db.query(
                        GtfsStopTime.trip_id,
                        GtfsStopTime.stop_id,
                        GtfsStopTime.stop_sequence,
                    )
                    .filter(
                        GtfsStopTime.trip_id.in_(list(trip_map.keys())),
                        GtfsStopTime.stop_id.in_(list(orig_ids | dest_ids)),
                    )
                    .all()
                )
                o_seq_by_trip: dict[str, int] = {}
                d_seq_by_trip: dict[str, int] = {}
                for tid, sid, seq in st_rows:
                    sv = int(seq)
                    if sid in orig_ids:
                        if tid not in o_seq_by_trip or sv < o_seq_by_trip[tid]:
                            o_seq_by_trip[tid] = sv
                    if sid in dest_ids:
                        if tid not in d_seq_by_trip or sv > d_seq_by_trip[tid]:
                            d_seq_by_trip[tid] = sv
                for tid, oseq in o_seq_by_trip.items():
                    dseq = d_seq_by_trip.get(tid)
                    bus = trip_map.get(tid)
                    if bus and bus.id not in seen and dseq is not None and oseq < dseq:
                        dist_to_orig = _dist_km(bus.lat, bus.lng, orig_lat, orig_lng)
                        spd = bus.speedKmh if bus.speedKmh >= 10 else 20.0
                        eta_orig = max(1, int(round((dist_to_orig / spd) * 60)))
                        trip_km = max(1.0, _dist_km(orig_lat, orig_lng, dest_lat, dest_lng) * 1.25)
                        trip_mins = max(5, int(round((trip_km / spd) * 60)))
                        pred = ml_predictor.predict_delay(
                            route_id=bus.routeNumber,
                            lat=bus.lat,
                            lon=bus.lng,
                            speed_kmh=bus.speedKmh,
                            timestamp=bus.updatedAt,
                        )
                        seen.add(bus.id)
                        leg_results.append(
                            TripPlanBusOut(
                                busId=bus.id,
                                routeNumber=bus.routeNumber,
                                routeShortName=bus.routeNumber,
                                routeName=bus.routeName,
                                currentStop=bus.nextStop,
                                originStopName=from_label,
                                destinationStopName=to_label,
                                etaToOriginMins=eta_orig,
                                estimatedTripMins=trip_mins,
                                mlPredictedDelayMins=float(pred["predicted_delay_mins"]),
                                congestionLevel=pred["congestion_level"],
                                speedKmh=bus.speedKmh,
                                motionState=bus.motionState,
                                severity=bus.severity,
                                matchSource="gtfs_sequence",
                            )
                        )

    leg_results.sort(key=lambda item: (item.etaToOriginMins, item.mlPredictedDelayMins))
    return leg_results[:limit]


def _find_transfer_live_connections(
    from_label: str,
    to_label: str,
    orig_lat: float,
    orig_lng: float,
    dest_lat: float,
    dest_lng: float,
    buses: list[BusTelemetryOut],
    db: Session,
    limit: int = 4,
) -> list[TransferConnectionOut]:
    if not buses or _dist_km(orig_lat, orig_lng, dest_lat, dest_lng) < 0.6:
        return []

    connections: list[TransferConnectionOut] = []
    seen_pairs: set[tuple[str, str]] = set()
    direct_km = _dist_km(orig_lat, orig_lng, dest_lat, dest_lng)

    for hub_name in TRANSFER_HUB_NAMES:
        hub_comp = compact_transit_text(hub_name)
        hub_entry = _HUB_ALIAS_LOOKUP.get(hub_comp)
        if not hub_entry:
            continue
        cname, h_lat, h_lng = hub_entry
        if _dist_km(orig_lat, orig_lng, h_lat, h_lng) < 0.6 or _dist_km(dest_lat, dest_lng, h_lat, h_lng) < 0.6:
            continue
        detour_km = _dist_km(orig_lat, orig_lng, h_lat, h_lng) + _dist_km(h_lat, h_lng, dest_lat, dest_lng)
        if direct_km > 2.5 and detour_km > direct_km * 2.2:
            continue

        leg1_list = _find_gtfs_or_corridor_live_leg(
            from_label=from_label,
            to_label=cname,
            orig_lat=orig_lat,
            orig_lng=orig_lng,
            dest_lat=h_lat,
            dest_lng=h_lng,
            buses=buses,
            db=db,
            limit=3,
        )
        if not leg1_list:
            continue

        leg2_list = _find_gtfs_or_corridor_live_leg(
            from_label=cname,
            to_label=to_label,
            orig_lat=h_lat,
            orig_lng=h_lng,
            dest_lat=dest_lat,
            dest_lng=dest_lng,
            buses=buses,
            db=db,
            limit=3,
        )
        if not leg2_list:
            continue

        for leg1 in leg1_list:
            leg1_arrive_hub = leg1.etaToOriginMins + leg1.estimatedTripMins
            best_leg2 = min(
                (l2 for l2 in leg2_list if l2.busId != leg1.busId),
                key=lambda l2: (
                    0 if l2.etaToOriginMins >= leg1_arrive_hub - 2 else 1,
                    abs(l2.etaToOriginMins - leg1_arrive_hub),
                    l2.etaToOriginMins,
                ),
                default=None,
            )
            if not best_leg2:
                continue
            pair_key = (leg1.busId, best_leg2.busId)
            if pair_key in seen_pairs:
                continue
            seen_pairs.add(pair_key)

            wait_mins = (
                max(3, min(15, best_leg2.etaToOriginMins - leg1_arrive_hub))
                if best_leg2.etaToOriginMins > leg1_arrive_hub
                else 5
            )
            total_mins = (
                leg1.etaToOriginMins + leg1.estimatedTripMins + wait_mins + best_leg2.estimatedTripMins
            )
            ml_sum = round(leg1.mlPredictedDelayMins + best_leg2.mlPredictedDelayMins, 1)
            connections.append(
                TransferConnectionOut(
                    transferHub=cname,
                    transferHubLat=h_lat,
                    transferHubLng=h_lng,
                    leg1=leg1,
                    leg2=best_leg2,
                    etaToOriginMins=leg1.etaToOriginMins,
                    transferWaitMins=wait_mins,
                    totalTripMins=total_mins,
                    mlPredictedDelayMins=ml_sum,
                )
            )

    connections.sort(key=lambda c: (c.totalTripMins, c.etaToOriginMins))
    deduped: list[TransferConnectionOut] = []
    seen_hubs: set[str] = set()
    for conn in connections:
        if conn.transferHub in seen_hubs:
            continue
        seen_hubs.add(conn.transferHub)
        deduped.append(conn)
        if len(deduped) >= limit:
            break
    return deduped


def _corridor_scheduled_routes(
    from_label: str,
    to_label: str,
    db: Session,
    existing_routes: set[str],
    limit: int = 6,
) -> list[ScheduledRouteOut]:
    now_ist_sec = _now_ist_seconds()
    out: list[ScheduledRouteOut] = []
    seen_rshort = set(existing_routes)
    route_index = _get_route_index(db)

    for corridor in MAJOR_TGSRTC_CORRIDORS:
        stops: list[str] = corridor["stops"]  # type: ignore[assignment]
        routes: list[str] = corridor["routes"]  # type: ignore[assignment]
        meta: dict[str, tuple[str, str]] = corridor.get("meta", {})  # type: ignore[assignment]
        oi = _corridor_stop_index(stops, from_label)
        di = _corridor_stop_index(stops, to_label)
        if oi is None or di is None or oi == di:
            continue

        forward = oi < di
        first_sec = int(corridor.get("first_sec", 5 * 3600 + 30 * 60))
        last_sec = int(corridor.get("last_sec", 22 * 3600 + 15 * 60))
        headway_sec = int(corridor.get("headway_sec", 18 * 60))

        for rcode in routes:
            if rcode in seen_rshort:
                continue
            r_meta = meta.get(rcode)
            matched_gtfs = [
                r
                for r in route_index
                if compact_transit_text(r.short_name).upper()
                == compact_transit_text(rcode).upper()
            ]
            if not r_meta and not matched_gtfs:
                continue

            if matched_gtfs:
                g = matched_gtfs[0]
                rorig = g.origin or (r_meta[0] if r_meta else from_label)
                rdest = g.destination or (r_meta[1] if r_meta else to_label)
                dep_rows = (
                    db.query(GtfsStopTime.departure_time)
                    .join(GtfsTrip, GtfsTrip.trip_id == GtfsStopTime.trip_id)
                    .filter(GtfsTrip.route_id == g.route_id, GtfsStopTime.stop_sequence == 1)
                    .limit(120)
                    .all()
                )
                raw_deps = [d[0] for d in dep_rows if d and d[0]]
            else:
                assert r_meta is not None
                rorig, rdest = (r_meta[0], r_meta[1]) if forward else (r_meta[1], r_meta[0])
                raw_deps = []

            if not raw_deps:
                slots = list(range(first_sec, last_sec + 1, headway_sec))
                raw_deps = [f"{s // 3600:02d}:{(s % 3600) // 60:02d}:00" for s in slots]

            seen_rshort.add(rcode)
            out.append(
                _build_scheduled_route_out(
                    route_number=rcode,
                    route_name=f"{rorig} → {rdest}",
                    origin=rorig,
                    destination=rdest,
                    stop_name=from_label,
                    raw_departures=raw_deps,
                    now_ist_sec=now_ist_sec,
                )
            )
            if len(out) >= limit:
                return out

    return out


def plan_a_to_b_trip(
    from_query: str,
    to_query: str,
    buses: list[BusTelemetryOut],
    db: Session,
    limit: int = 12,
    from_lat: float | None = None,
    from_lon: float | None = None,
) -> TripPlanOut:
    """Find live & scheduled journeys (direct, 1-transfer, 2-transfer) using cached GTFS graph."""
    if not gtfs_graph_planner.is_loaded:
        gtfs_graph_planner.load_from_sqlite()

    g_orig, g_dest, journeys, suggested_stops = gtfs_graph_planner.plan_journeys(
        from_query=from_query,
        to_query=to_query,
        buses=buses,
        from_lat=from_lat,
        from_lon=from_lon,
        max_transfers=2,
        limit=5,
    )

    resolved_from, from_corrected, orig_hub = resolve_stop_query(from_query, db)
    resolved_to, to_corrected, dest_hub = resolve_stop_query(to_query, db)
    was_auto_corrected = bool(from_corrected or to_corrected)
    effective_from = (g_orig.name if g_orig else None) or resolved_from or from_query
    effective_to = (g_dest.name if g_dest else None) or resolved_to or to_query

    origin_rows = _query_matching_hyd_stops(
        effective_from, db, max_rows=50, prefer_physical_only=True
    )
    dest_rows = _query_matching_hyd_stops(
        effective_to, db, max_rows=50, prefer_physical_only=True
    )

    origin_out = g_orig or (
        StopSearchOut(
            id=origin_rows[0].stop_id,
            name=origin_rows[0].stop_name,
            lat=origin_rows[0].lat,
            lng=origin_rows[0].lon,
        )
        if origin_rows
        else None
    )
    dest_out = g_dest or (
        StopSearchOut(
            id=dest_rows[0].stop_id,
            name=dest_rows[0].stop_name,
            lat=dest_rows[0].lat,
            lng=dest_rows[0].lon,
        )
        if dest_rows
        else None
    )

    origin_by_id = {r.stop_id: r for r in origin_rows}
    dest_by_id = {r.stop_id: r for r in dest_rows}

    matched_results: dict[str, TripPlanBusOut] = {}

    # 1. Exact GTFS stop_times sequence match across active trips (fast batch query)
    active_trip_ids = list({b.tripId for b in buses if b.tripId})
    if active_trip_ids and origin_by_id and dest_by_id:
        combined_stop_ids = list(set(origin_by_id.keys()) | set(dest_by_id.keys()))
        # Query stop_times only for active trips and matching stops
        st_rows = (
            db.query(
                GtfsStopTime.trip_id,
                GtfsStopTime.stop_id,
                GtfsStopTime.stop_sequence,
            )
            .filter(
                GtfsStopTime.trip_id.in_(active_trip_ids),
                GtfsStopTime.stop_id.in_(combined_stop_ids),
            )
            .all()
        )
        trip_orig: dict[str, list[tuple[int, GtfsStop]]] = defaultdict(list)
        trip_dest: dict[str, list[tuple[int, GtfsStop]]] = defaultdict(list)
        for tid, sid, seq in st_rows:
            if sid in origin_by_id:
                trip_orig[tid].append((int(seq), origin_by_id[sid]))
            if sid in dest_by_id:
                trip_dest[tid].append((int(seq), dest_by_id[sid]))

        for bus in buses:
            if not bus.tripId or bus.id in matched_results:
                continue
            orig_hits = trip_orig.get(bus.tripId, [])
            dest_hits = trip_dest.get(bus.tripId, [])
            if not orig_hits or not dest_hits:
                continue

            # Pick best ordered pair with origin_seq < dest_seq
            best_pair: tuple[GtfsStop, GtfsStop] | None = None
            best_span = 10**9
            for o_seq, o_stop in orig_hits:
                for d_seq, d_stop in dest_hits:
                    if o_seq < d_seq and (d_seq - o_seq) < best_span:
                        best_span = d_seq - o_seq
                        best_pair = (o_stop, d_stop)

            if not best_pair:
                continue

            o_stop, d_stop = best_pair
            matched_results[bus.id] = _build_plan_item(
                bus=bus,
                orig_name=o_stop.stop_name,
                orig_lat=o_stop.lat,
                orig_lon=o_stop.lon,
                dest_name=d_stop.stop_name,
                dest_lat=d_stop.lat,
                dest_lon=d_stop.lon,
                match_source="gtfs_sequence",
            )

    # 2. Secondary corridor & active-stop match (covers simulator routes & nearby GTFS corridors)
    from_tokens = _search_tokens(from_query)
    to_tokens = _search_tokens(to_query)

    for bus in buses:
        if bus.id in matched_results:
            continue

        # Check bus.stops in order
        orig_idx = -1
        dest_idx = -1
        for idx, st in enumerate(bus.stops):
            lname = st.name.strip().lower()
            if orig_idx < 0 and any(t in lname for t in from_tokens):
                orig_idx = idx
            if any(t in lname for t in to_tokens) and (orig_idx < 0 or idx > orig_idx):
                dest_idx = idx

        if 0 <= orig_idx < dest_idx:
            o_st = bus.stops[orig_idx]
            d_st = bus.stops[dest_idx]
            matched_results[bus.id] = _build_plan_item(
                bus=bus,
                orig_name=o_st.name,
                orig_lat=o_st.lat,
                orig_lon=o_st.lng,
                dest_name=d_st.name,
                dest_lat=d_st.lat,
                dest_lon=d_st.lng,
                match_source="corridor_match",
            )
            continue

        # Check route origin -> destination text match OR trip proximity to origin & dest hubs
        r_text = f"{bus.origin} {bus.routeName} {bus.destination}".lower()
        has_from_text = any(t in r_text for t in from_tokens)
        has_to_text = any(t in r_text for t in to_tokens)

        if has_from_text and has_to_text and origin_rows and dest_rows:
            matched_results[bus.id] = _build_plan_item(
                bus=bus,
                orig_name=origin_rows[0].stop_name,
                orig_lat=origin_rows[0].lat,
                orig_lon=origin_rows[0].lon,
                dest_name=dest_rows[0].stop_name,
                dest_lat=dest_rows[0].lat,
                dest_lon=dest_rows[0].lon,
                match_source="corridor_match",
            )
            continue

    if origin_rows and dest_rows and active_trip_ids:
        # Batch-fetch stop sequences for remaining active trips in one query
        remaining_tids = [
            b.tripId for b in buses if b.tripId and b.id not in matched_results
        ]
        if remaining_tids:
            batch_rows = (
                db.query(
                    GtfsStopTime.trip_id,
                    GtfsStop.stop_id,
                    GtfsStop.stop_name,
                    GtfsStop.lat,
                    GtfsStop.lon,
                    GtfsStopTime.stop_sequence,
                )
                .join(GtfsStop, GtfsStop.stop_id == GtfsStopTime.stop_id)
                .filter(GtfsStopTime.trip_id.in_(remaining_tids))
                .order_by(GtfsStopTime.trip_id, GtfsStopTime.stop_sequence.asc())
                .all()
            )
            stops_by_trip: dict[str, list[_RawStopPoint]] = defaultdict(list)
            for tid, sid, sname, slat, slon, seq in batch_rows:
                stops_by_trip[tid].append(
                    _RawStopPoint(
                        stop_id=sid,
                        name=sname,
                        lat=float(slat),
                        lon=float(slon),
                        sequence=int(seq),
                    )
                )

            orig_anchors = origin_rows[:3]
            dest_anchors = dest_rows[:3]

            for bus in buses:
                if bus.id in matched_results or not bus.tripId:
                    continue
                trip_stops = stops_by_trip.get(bus.tripId, [])
                if len(trip_stops) < 2:
                    continue

                near_o_idx = next(
                    (
                        i
                        for i, s in enumerate(trip_stops)
                        if any(
                            haversine_km(s.lat, s.lon, ao.lat, ao.lon) <= 0.9
                            for ao in orig_anchors
                        )
                    ),
                    -1,
                )
                if near_o_idx < 0:
                    continue
                near_d_idx = next(
                    (
                        i
                        for i, s in enumerate(trip_stops)
                        if i > near_o_idx
                        and any(
                            haversine_km(s.lat, s.lon, ad.lat, ad.lon) <= 0.9
                            for ad in dest_anchors
                        )
                    ),
                    -1,
                )
                if near_d_idx > near_o_idx:
                    o_pt = trip_stops[near_o_idx]
                    d_pt = trip_stops[near_d_idx]
                    matched_results[bus.id] = _build_plan_item(
                        bus=bus,
                        orig_name=o_pt.name,
                        orig_lat=o_pt.lat,
                        orig_lon=o_pt.lon,
                        dest_name=d_pt.name,
                        dest_lat=d_pt.lat,
                        dest_lon=d_pt.lon,
                        match_source="gtfs_sequence",
                    )

    sorted_results = sorted(
        matched_results.values(),
        key=lambda item: (item.etaToOriginMins, item.estimatedTripMins),
    )[:limit]

    # Combine live & scheduled fallback when no active live trip connects A -> B
    bus_by_id = {b.id: b for b in buses}
    enriched_direct: list[TripPlanBusOut] = []
    for item in sorted_results:
        bus_obj = bus_by_id.get(item.busId)
        enriched_direct.append(
            item.model_copy(
                update={
                    "routeShortName": item.routeShortName or item.routeNumber,
                    "currentStop": item.currentStop or (bus_obj.nextStop if bus_obj else None),
                }
            )
        )
    sorted_results = enriched_direct

    orig_lat = orig_hub[1] if orig_hub else (origin_rows[0].lat if origin_rows else 17.385)
    orig_lng = orig_hub[2] if orig_hub else (origin_rows[0].lon if origin_rows else 78.4867)
    dest_lat = dest_hub[1] if dest_hub else (dest_rows[0].lat if dest_rows else 17.4344)
    dest_lng = dest_hub[2] if dest_hub else (dest_rows[0].lon if dest_rows else 78.5013)

    if len(sorted_results) < limit and buses:
        corridor_direct = _match_corridor_live_buses(
            from_label=effective_from,
            to_label=effective_to,
            orig_lat=orig_lat,
            orig_lng=orig_lng,
            dest_lat=dest_lat,
            dest_lng=dest_lng,
            buses=buses,
            existing_ids={r.busId for r in sorted_results},
            limit=limit - len(sorted_results),
        )
        if corridor_direct:
            sorted_results.extend(corridor_direct)
            sorted_results.sort(key=lambda r: (r.etaToOriginMins, r.mlPredictedDelayMins))
            sorted_results = sorted_results[:limit]

    transfer_options: list[TransferConnectionOut] = []
    scheduled_routes: list[ScheduledRouteOut] = []
    service_status: ServiceStatusType = "live"
    status_message: str | None = None
    next_bus_label: str | None = None

    if not sorted_results:
        transfer_options = _find_transfer_live_connections(
            from_label=effective_from,
            to_label=effective_to,
            orig_lat=orig_lat,
            orig_lng=orig_lng,
            dest_lat=dest_lat,
            dest_lng=dest_lng,
            buses=buses,
            db=db,
            limit=4,
        )

    if not sorted_results and origin_rows and dest_rows:
        orig_ids = [r.stop_id for r in origin_rows[:15]]
        dest_ids = [r.stop_id for r in dest_rows[:15]]
        st_orig = db.query(
            GtfsStopTime.trip_id,
            GtfsStopTime.stop_id,
            GtfsStopTime.stop_sequence,
            GtfsStopTime.departure_time,
        ).filter(GtfsStopTime.stop_id.in_(orig_ids)).all()
        st_dest = db.query(
            GtfsStopTime.trip_id,
            GtfsStopTime.stop_id,
            GtfsStopTime.stop_sequence,
        ).filter(GtfsStopTime.stop_id.in_(dest_ids)).all()

        dest_seq_by_trip: dict[str, int] = {}
        for tid, _sid, dseq in st_dest:
            seq_val = int(dseq)
            if tid not in dest_seq_by_trip or seq_val > dest_seq_by_trip[tid]:
                dest_seq_by_trip[tid] = seq_val

        connecting_trip_deps: dict[str, str | None] = {}
        for tid, _sid, oseq, odep in st_orig:
            max_d = dest_seq_by_trip.get(tid)
            if max_d is not None and int(oseq) < max_d:
                if tid not in connecting_trip_deps:
                    connecting_trip_deps[tid] = odep

        if connecting_trip_deps:
            tids = list(connecting_trip_deps.keys())[:400]
            trip_route_rows = (
                db.query(
                    GtfsTrip.trip_id,
                    GtfsRoute.route_short_name,
                    GtfsRoute.route_long_name,
                    GtfsRoute.origin,
                    GtfsRoute.destination,
                )
                .join(GtfsRoute, GtfsRoute.route_id == GtfsTrip.route_id)
                .filter(GtfsTrip.trip_id.in_(tids))
                .all()
            )
            deps_by_route: dict[str, list[str]] = defaultdict(list)
            meta_by_route: dict[str, tuple[str, str, str]] = {}
            for tid, rshort, rlong, rorig, rdest in trip_route_rows:
                meta_by_route.setdefault(rshort, (rlong, rorig, rdest))
                dep_str = connecting_trip_deps.get(tid)
                if dep_str:
                    deps_by_route[rshort].append(dep_str)

            now_ist_sec = _now_ist_seconds()
            for rshort, meta in list(meta_by_route.items())[:8]:
                rlong, rorig, rdest = meta
                scheduled_routes.append(
                    _build_scheduled_route_out(
                        route_number=rshort,
                        route_name=f"{rorig} → {rdest}" if rorig and rdest else rlong,
                        origin=rorig,
                        destination=rdest,
                        stop_name=origin_rows[0].stop_name,
                        raw_departures=deps_by_route.get(rshort, []),
                        now_ist_sec=now_ist_sec,
                    )
                )

    if not sorted_results:
        corridor_sched = _corridor_scheduled_routes(
            from_label=effective_from,
            to_label=effective_to,
            db=db,
            existing_routes={sr.routeNumber for sr in scheduled_routes},
            limit=6,
        )
        scheduled_routes.extend(corridor_sched)
        scheduled_routes.sort(
            key=lambda item: (
                0 if item.serviceStatus == "no_live_bus_now" else 1,
                _parse_12h_sort_key(item.nextDepartureTime or item.firstBusTomorrow),
            )
        )
        scheduled_routes = scheduled_routes[:6]

        if transfer_options:
            service_status = "transfer_available"
            best_conn = transfer_options[0]
            status_message = f"No direct live bus — 1-transfer connection via {best_conn.transferHub}"
            next_bus_label = (
                f"Transfer at {best_conn.transferHub} • Est. {best_conn.totalTripMins} mins total"
            )
        elif scheduled_routes:
            service_status = scheduled_routes[0].serviceStatus
            status_message = scheduled_routes[0].statusMessage
            next_bus_label = scheduled_routes[0].nextBusLabel
        else:
            service_status = "no_live_bus_now"
            status_message = (
                f"No direct live TGSRTC buses between {effective_from} and {effective_to} right now"
            )
            next_bus_label = (
                "No live GPS buses on this direct pair — check nearby interchange hubs or morning/peak timings"
            )

    if origin_out is None and orig_hub:
        origin_out = StopSearchOut(
            id=f"hub_{re.sub(r'[^a-z0-9]+', '_', orig_hub[0].lower()).strip('_')}",
            name=orig_hub[0],
            lat=orig_hub[1],
            lng=orig_hub[2],
        )
    if dest_out is None and dest_hub:
        dest_out = StopSearchOut(
            id=f"hub_{re.sub(r'[^a-z0-9]+', '_', dest_hub[0].lower()).strip('_')}",
            name=dest_hub[0],
            lat=dest_hub[1],
            lng=dest_hub[2],
        )

    return TripPlanOut(
        fromQuery=from_query,
        toQuery=to_query,
        resolvedFrom=effective_from or None,
        resolvedTo=effective_to or None,
        wasAutoCorrected=was_auto_corrected,
        originStop=origin_out,
        destinationStop=dest_out,
        results=sorted_results,
        directBuses=sorted_results,
        liveBuses=sorted_results,
        transferOptions=transfer_options,
        journeys=journeys,
        suggestedStops=suggested_stops,
        scheduledRoutes=scheduled_routes,
        serviceStatus=service_status,
        statusMessage=status_message,
        nextBusLabel=next_bus_label,
    )


def _now_ist_seconds() -> int:
    try:
        tz = ZoneInfo("Asia/Kolkata")
    except Exception:
        tz = timezone(timedelta(hours=5, minutes=30))
    now_dt = datetime.now(tz)
    return now_dt.hour * 3600 + now_dt.minute * 60 + now_dt.second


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


def _parse_12h_sort_key(label: str | None) -> int:
    if not label:
        return 10**9
    m = re.match(r"(\d{1,2}):(\d{2})\s*(AM|PM)", label.strip(), re.IGNORECASE)
    if not m:
        return 10**9
    h = int(m.group(1)) % 12
    mins = int(m.group(2))
    if m.group(3).upper() == "PM":
        h += 12
    return h * 60 + mins


def _build_scheduled_route_out(
    route_number: str,
    route_name: str,
    origin: str,
    destination: str,
    stop_name: str | None,
    raw_departures: list[str],
    now_ist_sec: int,
) -> ScheduledRouteOut:
    secs = sorted(
        {
            parsed
            for dep in raw_departures
            if (parsed := _parse_gtfs_time_seconds(dep)) is not None
        }
    )
    if not secs:
        fallback_msg = (
            "No live GPS buses right now — check morning/peak hours or nearby stops"
        )
        return ScheduledRouteOut(
            routeNumber=route_number,
            routeName=route_name,
            origin=origin,
            destination=destination,
            stopName=stop_name,
            serviceStatus="no_live_bus_now",
            statusMessage=fallback_msg,
            nextBusLabel=fallback_msg,
            totalDailyTrips=0,
        )

    first_sec = secs[0]
    last_sec = secs[-1]
    first_str = _format_ist_12h(first_sec)
    last_str = _format_ist_12h(last_sec)

    # Same-day remaining trips in IST
    upcoming = [s for s in secs if s > now_ist_sec]
    if upcoming:
        next_str = _format_ist_12h(upcoming[0])
        return ScheduledRouteOut(
            routeNumber=route_number,
            routeName=route_name,
            origin=origin,
            destination=destination,
            stopName=stop_name,
            serviceStatus="no_live_bus_now",
            statusMessage="No live bus running right now",
            nextBusLabel=f"Next bus today at {next_str}",
            nextDepartureTime=next_str,
            firstBusTime=first_str,
            lastBusTime=last_str,
            firstBusTomorrow=first_str,
            totalDailyTrips=len(secs),
        )

    return ScheduledRouteOut(
        routeNumber=route_number,
        routeName=route_name,
        origin=origin,
        destination=destination,
        stopName=stop_name,
        serviceStatus="service_ended_today",
        statusMessage="Service ended for today",
        nextBusLabel=f"Service ended for today • Next bus tomorrow at {first_str}",
        nextDepartureTime=None,
        firstBusTime=first_str,
        lastBusTime=last_str,
        firstBusTomorrow=first_str,
        totalDailyTrips=len(secs),
    )


def search_transit_with_schedule(
    query: str,
    buses: list[BusTelemetryOut],
    db: Session,
    limit: int = 8,
    enrich_fn: Callable[[BusTelemetryOut], BusTelemetryOut] | None = None,
) -> SearchResultsOut:
    """Normalized city-wide search across live TGSRTC buses + GTFS IST schedules."""
    tokens = _search_tokens(query)
    if not tokens:
        return SearchResultsOut(
            buses=[],
            stops=[],
            liveBuses=[],
            scheduledRoutes=[],
            serviceStatus="live",
        )

    if not gtfs_graph_planner.is_loaded:
        gtfs_graph_planner.load_from_sqlite()
    stop_outs = gtfs_graph_planner.search_real_stops(query=query, limit=limit)
    matched_stop_ids = [s.id for s in stop_outs]
    if not matched_stop_ids:
        matched_stop_rows = _query_matching_hyd_stops(query, db, max_rows=30)
        matched_stop_ids = [s.stop_id for s in matched_stop_rows]

    # Check which active GTFS trips stop at any matched stop IDs
    active_trip_ids = [b.tripId for b in buses if b.tripId]
    trips_visiting_stop: set[str] = set()
    if active_trip_ids and matched_stop_ids:
        visiting_rows = (
            db.query(GtfsStopTime.trip_id)
            .filter(
                GtfsStopTime.trip_id.in_(active_trip_ids),
                GtfsStopTime.stop_id.in_(matched_stop_ids),
            )
            .distinct()
            .all()
        )
        trips_visiting_stop = {r[0] for r in visiting_rows}

    live_matches: list[tuple[int, int, BusTelemetryOut]] = []
    needle = tokens[0]
    comp_needle = needle.replace(" ", "")

    for bus in buses:
        rn_norm = normalize_transit_text(bus.routeNumber)
        rn_comp = compact_transit_text(bus.routeNumber)
        direct_hit = (
            _matches_normalized(bus.routeNumber, tokens)
            or _matches_normalized(bus.routeName, tokens)
            or _matches_normalized(bus.origin, tokens)
            or _matches_normalized(bus.destination, tokens)
            or _matches_normalized(bus.nextStop, tokens)
            or any(_matches_normalized(s.name, tokens) for s in bus.stops)
        )
        trip_stop_hit = bool(bus.tripId and bus.tripId in trips_visiting_stop)
        if not direct_hit and not trip_stop_hit:
            continue

        rank = 0 if (rn_norm == needle or rn_comp == comp_needle) else (1 if direct_hit else 2)
        enriched_bus = enrich_fn(bus) if enrich_fn else bus
        live_matches.append((rank, enriched_bus.etaMinutes, enriched_bus))

    live_matches.sort(key=lambda item: (item[0], item[1]))
    live_buses = [item[2] for item in live_matches[:limit]]

    # Discover scheduled GTFS routes serving matched stops or matching query directly
    active_route_numbers = {normalize_transit_text(b.routeNumber) for b in live_buses}
    scheduled_routes: list[ScheduledRouteOut] = []
    now_ist_sec = _now_ist_seconds()
    deps_by_route: dict[str, list[str]] = defaultdict(list)
    meta_by_route: dict[str, tuple[str, str, str, str | None]] = {}

    if matched_stop_ids:
        sched_rows = (
            db.query(
                GtfsRoute.route_short_name,
                GtfsRoute.route_long_name,
                GtfsRoute.origin,
                GtfsRoute.destination,
                GtfsStop.stop_name,
                GtfsStopTime.departure_time,
            )
            .join(GtfsTrip, GtfsTrip.route_id == GtfsRoute.route_id)
            .join(GtfsStopTime, GtfsStopTime.trip_id == GtfsTrip.trip_id)
            .join(GtfsStop, GtfsStop.stop_id == GtfsStopTime.stop_id)
            .filter(GtfsStopTime.stop_id.in_(matched_stop_ids[:15]))
            .limit(4000)
            .all()
        )
        for rshort, rlong, rorig, rdest, sname, dep_time in sched_rows:
            if normalize_transit_text(rshort) in active_route_numbers:
                continue
            rtitle = f"{rorig} → {rdest}" if rorig and rdest and rorig != rdest else rlong
            meta_by_route.setdefault(rshort, (rtitle, rorig, rdest, sname))
            if dep_time:
                deps_by_route[rshort].append(dep_time)

    # Also check direct route short/long name matches when few stop-based routes matched
    if len(meta_by_route) < 6:
        route_index = _get_route_index(db)
        matched_routes = [
            r
            for r in route_index
            if _matches_normalized(f"{r.short_name} {r.long_name}", tokens)
            and normalize_transit_text(r.short_name) not in active_route_numbers
            and r.short_name not in meta_by_route
        ][:8]
        if matched_routes:
            route_ids = [r.route_id for r in matched_routes]
            trip_rows = (
                db.query(GtfsTrip.trip_id, GtfsTrip.route_id)
                .filter(GtfsTrip.route_id.in_(route_ids))
                .limit(200)
                .all()
            )
            rid_by_tid = {tid: rid for tid, rid in trip_rows}
            rmap = {r.route_id: r for r in matched_routes}
            if rid_by_tid:
                dep_rows = (
                    db.query(GtfsStopTime.trip_id, GtfsStopTime.departure_time)
                    .filter(
                        GtfsStopTime.trip_id.in_(list(rid_by_tid.keys())),
                        GtfsStopTime.stop_sequence == 1,
                    )
                    .all()
                )
                for tid, dep_time in dep_rows:
                    r_item = rmap.get(rid_by_tid[tid])
                    if not r_item:
                        continue
                    rtitle = (
                        f"{r_item.origin} → {r_item.destination}"
                        if r_item.origin and r_item.destination and r_item.origin != r_item.destination
                        else r_item.long_name
                    )
                    meta_by_route.setdefault(
                        r_item.short_name, (rtitle, r_item.origin, r_item.destination, None)
                    )
                    if dep_time:
                        deps_by_route[r_item.short_name].append(dep_time)
            for r_item in matched_routes:
                if r_item.short_name not in meta_by_route:
                    rtitle = (
                        f"{r_item.origin} → {r_item.destination}"
                        if r_item.origin and r_item.destination and r_item.origin != r_item.destination
                        else r_item.long_name
                    )
                    meta_by_route[r_item.short_name] = (
                        rtitle,
                        r_item.origin,
                        r_item.destination,
                        None,
                    )

    for rshort, (rtitle, rorig, rdest, sname) in list(meta_by_route.items())[:12]:
        scheduled_routes.append(
            _build_scheduled_route_out(
                route_number=rshort,
                route_name=rtitle,
                origin=rorig,
                destination=rdest,
                stop_name=sname,
                raw_departures=deps_by_route.get(rshort, []),
                now_ist_sec=now_ist_sec,
            )
        )

    scheduled_routes.sort(
        key=lambda item: (
            0 if item.serviceStatus == "no_live_bus_now" else 1,
            -item.totalDailyTrips,
            _parse_12h_sort_key(item.nextDepartureTime or item.firstBusTomorrow),
        )
    )
    scheduled_routes = scheduled_routes[:6]

    service_status: ServiceStatusType = "live"
    status_message: str | None = None
    next_bus_label: str | None = None

    if live_buses:
        service_status = "live"
        status_message = f"{len(live_buses)} live bus(es) active"
    elif scheduled_routes:
        top_sched = scheduled_routes[0]
        service_status = top_sched.serviceStatus
        status_message = top_sched.statusMessage
        next_bus_label = top_sched.nextBusLabel
    elif stop_outs:
        service_status = "no_live_bus_now"
        status_message = (
            "No live GPS buses right now — check morning/peak hours or nearby stops"
        )
        next_bus_label = status_message

    return SearchResultsOut(
        buses=live_buses,
        stops=stop_outs,
        liveBuses=live_buses,
        scheduledRoutes=scheduled_routes,
        serviceStatus=service_status,
        statusMessage=status_message,
        nextBusLabel=next_bus_label,
    )


def _build_plan_item(
    bus: BusTelemetryOut,
    orig_name: str,
    orig_lat: float,
    orig_lon: float,
    dest_name: str,
    dest_lat: float,
    dest_lon: float,
    match_source: str,
) -> TripPlanBusOut:
    dist_to_origin_km = haversine_km(bus.lat, bus.lng, orig_lat, orig_lon)
    trip_dist_km = max(0.5, haversine_km(orig_lat, orig_lon, dest_lat, dest_lon) * 1.25)

    pred = ml_predictor.predict_delay(
        route_id=bus.routeNumber,
        lat=bus.lat,
        lon=bus.lng,
        speed_kmh=bus.speedKmh,
        timestamp=bus.updatedAt,
    )
    ml_delay = float(pred["predicted_delay_mins"])
    congestion = pred["congestion_level"]

    eta_origin = compute_eta_minutes(max(0.1, dist_to_origin_km), bus.speedKmh)
    corridor_speed = bus.speedKmh if bus.speedKmh >= 12.0 else FALLBACK_SPEED_KMH
    trip_mins = max(
        3,
        compute_eta_minutes(trip_dist_km, corridor_speed) + round(ml_delay * 0.4),
    )

    return TripPlanBusOut(
        busId=bus.id,
        routeNumber=bus.routeNumber,
        routeName=bus.routeName,
        originStopName=orig_name,
        destinationStopName=dest_name,
        etaToOriginMins=eta_origin,
        estimatedTripMins=trip_mins,
        mlPredictedDelayMins=ml_delay,
        congestionLevel=congestion,
        speedKmh=bus.speedKmh,
        motionState=bus.motionState,
        severity=bus.severity,
        matchSource="gtfs_sequence" if match_source == "gtfs_sequence" else "corridor_match",
    )
