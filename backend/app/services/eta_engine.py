import math
from typing import Tuple

from app.schemas import BusStatusSeverity, MotionState


FALLBACK_SPEED_KMH = 22.0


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


def compute_eta_minutes(distance_km: float, speed_kmh: float) -> int:
    """Compute ETA in minutes using current speed (fallback 22 km/h if stopped)."""
    effective_speed = speed_kmh if speed_kmh >= 3.0 else FALLBACK_SPEED_KMH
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
