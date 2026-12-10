import logging
import os
from pathlib import Path
import time
from typing import Literal

import httpx

from app.config import settings
from app.schemas import LatLngOut, RouteGeometryOut

logger = logging.getLogger("smartbus.routing")

CACHE_TTL_SECONDS = 600.0  # 10 minutes
_geometry_cache: dict[str, tuple[float, RouteGeometryOut]] = {}


def _resolve_tomtom_api_key() -> str:
    """Read TOMTOM_API_KEY from backend settings/env or frontend/.env.local."""
    key = (settings.tomtom_api_key or os.getenv("NEXT_PUBLIC_TOMTOM_API_KEY", "")).strip()
    if key and "your_" not in key.lower():
        return key

    env_local = Path(__file__).resolve().parents[3] / "frontend" / ".env.local"
    if env_local.exists():
        try:
            for line in env_local.read_text(encoding="utf-8").splitlines():
                stripped = line.strip()
                if stripped.startswith("NEXT_PUBLIC_TOMTOM_API_KEY="):
                    val = stripped.split("=", 1)[1].strip().strip('"').strip("'")
                    if val and "your_" not in val.lower():
                        return val
        except OSError:
            pass
    return ""


def parse_coords_param(coords: str) -> list[tuple[float, float]]:
    """Parse 'lat1,lon1;lat2,lon2;...' into [(lat, lon), ...]."""
    points: list[tuple[float, float]] = []
    for raw_pair in coords.split(";"):
        pair = raw_pair.strip()
        if not pair:
            continue
        parts = [p.strip() for p in pair.split(",")]
        if len(parts) != 2:
            raise ValueError(f"Invalid coordinate pair: '{pair}'")
        lat = float(parts[0])
        lon = float(parts[1])
        if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
            raise ValueError(f"Coordinate out of bounds: '{pair}'")
        points.append((lat, lon))
        if len(points) >= 12:
            break

    if len(points) < 2:
        raise ValueError("At least 2 coordinate pairs are required")
    return points


async def _fetch_tomtom_route(
    waypoints: list[tuple[float, float]], api_key: str
) -> list[LatLngOut] | None:
    loc_str = ":".join(f"{lat:.6f},{lon:.6f}" for lat, lon in waypoints)
    url = (
        f"https://api.tomtom.com/routing/1/calculateRoute/{loc_str}/json"
        f"?key={api_key}&routeType=fastest&travelMode=bus"
    )
    try:
        async with httpx.AsyncClient(
            timeout=6.0, headers={"User-Agent": "SmartBusAI/1.0"}
        ) as client:
            resp = await client.get(url)
        if resp.status_code != 200:
            return None
        data = resp.json()
        legs = data.get("routes", [{}])[0].get("legs", [])
        pts: list[LatLngOut] = []
        for leg in legs:
            for p in leg.get("points", []):
                pts.append(
                    LatLngOut(lat=float(p["latitude"]), lng=float(p["longitude"]))
                )
        return pts if len(pts) >= 2 else None
    except Exception as exc:
        logger.debug("TomTom routing error: %s", exc)
        return None


async def _fetch_osrm_route(
    waypoints: list[tuple[float, float]]
) -> list[LatLngOut] | None:
    # OSRM strictly expects lon,lat order
    coord_str = ";".join(f"{lon:.6f},{lat:.6f}" for lat, lon in waypoints)
    url = (
        f"https://router.project-osrm.org/route/v1/driving/{coord_str}"
        "?overview=full&geometries=geojson"
    )
    try:
        async with httpx.AsyncClient(
            timeout=6.0, headers={"User-Agent": "SmartBusAI/1.0"}
        ) as client:
            resp = await client.get(url)
        if resp.status_code != 200:
            return None
        data = resp.json()
        if data.get("code") != "Ok":
            return None
        coords = data.get("routes", [{}])[0].get("geometry", {}).get("coordinates", [])
        pts = [LatLngOut(lat=float(c[1]), lng=float(c[0])) for c in coords if len(c) >= 2]
        return pts if len(pts) >= 2 else None
    except Exception as exc:
        logger.debug("OSRM routing error: %s", exc)
        return None


async def get_road_geometry(coords: str) -> RouteGeometryOut:
    """Resolve road-snapped polyline with 10-minute in-memory coordinate cache."""
    waypoints = parse_coords_param(coords)
    cache_key = ";".join(f"{lat:.4f},{lon:.4f}" for lat, lon in waypoints)
    now_mono = time.monotonic()

    cached = _geometry_cache.get(cache_key)
    if cached and now_mono < cached[0]:
        return cached[1]

    provider: Literal["tomtom", "osrm", "fallback"] = "fallback"
    points: list[LatLngOut] | None = None

    tomtom_key = _resolve_tomtom_api_key()
    if tomtom_key:
        points = await _fetch_tomtom_route(waypoints, tomtom_key)
        if points:
            provider = "tomtom"

    if not points:
        points = await _fetch_osrm_route(waypoints)
        if points:
            provider = "osrm"

    if not points:
        points = [LatLngOut(lat=lat, lng=lon) for lat, lon in waypoints]
        result = RouteGeometryOut(provider="fallback", points=points)
        return result

    result = RouteGeometryOut(provider=provider, points=points)
    _geometry_cache[cache_key] = (now_mono + CACHE_TTL_SECONDS, result)
    return result
