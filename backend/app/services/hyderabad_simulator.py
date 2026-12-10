from datetime import datetime, timezone
import math
import time
from typing import Any

from app.schemas import BusStopOut, BusTelemetryOut, LatLngOut
from app.services.eta_engine import (
    calculate_bearing,
    classify_delay,
    classify_motion_state,
    compute_eta_minutes,
    haversine_km,
)


def _utc_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


# 14 realistic Hyderabad TGSRTC corridors & active buses
SEED_BUSES: list[dict[str, Any]] = [
    {
        "id": "218",
        "routeNumber": "218",
        "routeName": "Secunderabad → Gachibowli",
        "origin": "Secunderabad",
        "destination": "Gachibowli",
        "corridor": "TGSRTC Metro Express",
        "speedKmh": 36.0,
        "delayMinutes": 0,
        "occupancy": "Moderate",
        "vehiclePlate": "TS 09 Z 4128",
        "pathProgress": 2.35,
        "stops": [
            ("Secunderabad Station", 17.4399, 78.5011),
            ("Paradise Circle", 17.4426, 78.4857),
            ("Begumpet", 17.4447, 78.4664),
            ("Ameerpet Metro", 17.4375, 78.4483),
            ("Jubilee Hills Checkpost", 17.4294, 78.4148),
            ("Madhapur", 17.4483, 78.3915),
            ("HITECH City", 17.4435, 78.3772),
            ("Gachibowli", 17.4401, 78.3489),
        ],
    },
    {
        "id": "5A",
        "routeNumber": "5A",
        "routeName": "Ameerpet → KPHB",
        "origin": "Ameerpet",
        "destination": "KPHB / Karimnagar Exp",
        "corridor": "TGSRTC Live Corridor",
        "speedKmh": 42.0,
        "delayMinutes": 10,
        "occupancy": "Crowded",
        "vehiclePlate": "TS 08 UB 7742",
        "pathProgress": 5.45,
        "stops": [
            ("Ameerpet", 17.4375, 78.4483),
            ("SR Nagar", 17.4436, 78.4419),
            ("Erragadda", 17.4539, 78.4316),
            ("Bharat Nagar", 17.4658, 78.4225),
            ("Moosapet", 17.4743, 78.4139),
            ("Kukatpally", 17.4849, 78.4018),
            ("JNTU College", 17.4914, 78.3905),
            ("KPHB Colony", 17.4948, 78.3821),
            ("Miyapur X Roads", 17.4981, 78.3585),
        ],
    },
    {
        "id": "45",
        "routeNumber": "45",
        "routeName": "Charminar → Mehdipatnam",
        "origin": "Charminar",
        "destination": "Mehdipatnam",
        "corridor": "Old City Express",
        "speedKmh": 19.0,
        "delayMinutes": 18,
        "occupancy": "Crowded",
        "vehiclePlate": "TS 11 Z 1904",
        "pathProgress": 2.2,
        "stops": [
            ("Charminar", 17.3616, 78.4747),
            ("Afzalgunj", 17.3746, 78.4785),
            ("Nampally", 17.3911, 78.4666),
            ("Lakdikapul", 17.4039, 78.4586),
            ("Masab Tank", 17.4008, 78.4508),
            ("Mehdipatnam", 17.3958, 78.4312),
        ],
    },
    {
        "id": "10H",
        "routeNumber": "10H",
        "routeName": "Secunderabad → Kondapur",
        "origin": "Secunderabad",
        "destination": "Kondapur",
        "corridor": "IT Corridor Express",
        "speedKmh": 38.0,
        "delayMinutes": 0,
        "occupancy": "Moderate",
        "vehiclePlate": "TS 09 UA 6621",
        "pathProgress": 3.1,
        "stops": [
            ("Secunderabad", 17.4399, 78.5011),
            ("Begumpet", 17.4447, 78.4664),
            ("Punjagutta", 17.4352, 78.4358),
            ("Jubilee Hills Rd 36", 17.4294, 78.4148),
            ("HITECH City", 17.4435, 78.3772),
            ("Kondapur", 17.4622, 78.3568),
        ],
    },
    {
        "id": "49M",
        "routeNumber": "49M",
        "routeName": "Secunderabad → Mehdipatnam",
        "origin": "Secunderabad",
        "destination": "Mehdipatnam",
        "corridor": "Tank Bund Ring",
        "speedKmh": 29.0,
        "delayMinutes": 6,
        "occupancy": "Low",
        "vehiclePlate": "TS 10 Z 3309",
        "pathProgress": 2.4,
        "stops": [
            ("Secunderabad", 17.4399, 78.5011),
            ("Tank Bund", 17.4285, 78.4865),
            ("Khairatabad", 17.4126, 78.4692),
            ("Masab Tank", 17.4008, 78.4508),
            ("Mehdipatnam", 17.3958, 78.4312),
        ],
    },
    {
        "id": "127K",
        "routeNumber": "127K",
        "routeName": "Koti → Kondapur",
        "origin": "Koti",
        "destination": "Kondapur",
        "corridor": "Banjara Hills Link",
        "speedKmh": 33.0,
        "delayMinutes": 0,
        "occupancy": "Moderate",
        "vehiclePlate": "TS 09 Z 8824",
        "pathProgress": 2.1,
        "stops": [
            ("Koti Bus Terminal", 17.385, 78.4867),
            ("Lakdikapul", 17.4039, 78.4586),
            ("Banjara Hills Rd 12", 17.4156, 78.4347),
            ("Madhapur", 17.4483, 78.3915),
            ("Kondapur", 17.4622, 78.3568),
        ],
    },
    {
        "id": "222A",
        "routeNumber": "222A",
        "routeName": "Koti → Lingampally",
        "origin": "Koti",
        "destination": "Lingampally",
        "corridor": "NH65 Express",
        "speedKmh": 40.0,
        "delayMinutes": 0,
        "occupancy": "Moderate",
        "vehiclePlate": "TS 08 Z 5510",
        "pathProgress": 2.7,
        "stops": [
            ("Koti", 17.385, 78.4867),
            ("Nampally", 17.3911, 78.4666),
            ("Ameerpet", 17.4375, 78.4483),
            ("KPHB", 17.4948, 78.3821),
            ("Miyapur", 17.4981, 78.3585),
            ("Lingampally", 17.4904, 78.3173),
        ],
    },
    {
        "id": "290U",
        "routeNumber": "290U",
        "routeName": "Uppal → Mehdipatnam",
        "origin": "Uppal",
        "destination": "Mehdipatnam",
        "corridor": "East-West Metro Link",
        "speedKmh": 31.0,
        "delayMinutes": 5,
        "occupancy": "Moderate",
        "vehiclePlate": "TS 07 UA 2241",
        "pathProgress": 1.8,
        "stops": [
            ("Uppal X Road", 17.4018, 78.5602),
            ("Tarnaka", 17.4278, 78.5326),
            ("RTC X Roads", 17.4071, 78.4966),
            ("Lakdikapul", 17.4039, 78.4586),
            ("Mehdipatnam", 17.3958, 78.4312),
        ],
    },
    {
        "id": "219",
        "routeNumber": "219",
        "routeName": "Secunderabad → Patancheru",
        "origin": "Secunderabad",
        "destination": "Patancheru",
        "corridor": "North-West Highway",
        "speedKmh": 43.0,
        "delayMinutes": 0,
        "occupancy": "Low",
        "vehiclePlate": "TS 15 Z 7012",
        "pathProgress": 2.1,
        "stops": [
            ("Secunderabad", 17.4399, 78.5011),
            ("Bowenpally", 17.4697, 78.4733),
            ("Balanagar", 17.4728, 78.4483),
            ("Kukatpally", 17.4849, 78.4018),
            ("Patancheru", 17.5287, 78.2665),
        ],
    },
    {
        "id": "113M",
        "routeNumber": "113M",
        "routeName": "Uppal → Mehdipatnam",
        "origin": "Uppal",
        "destination": "Mehdipatnam",
        "corridor": "Amberpet Corridor",
        "speedKmh": 25.0,
        "delayMinutes": 8,
        "occupancy": "Crowded",
        "vehiclePlate": "TS 07 Z 9183",
        "pathProgress": 1.5,
        "stops": [
            ("Uppal", 17.4018, 78.5602),
            ("Ramanthapur", 17.3913, 78.5356),
            ("Amberpet", 17.3921, 78.5142),
            ("Koti", 17.385, 78.4867),
            ("Mehdipatnam", 17.3958, 78.4312),
        ],
    },
    {
        "id": "188",
        "routeNumber": "188",
        "routeName": "LB Nagar → Mehdipatnam",
        "origin": "LB Nagar",
        "destination": "Mehdipatnam",
        "corridor": "Outer Ring South",
        "speedKmh": 34.0,
        "delayMinutes": 0,
        "occupancy": "Moderate",
        "vehiclePlate": "TS 07 UB 4419",
        "pathProgress": 2.2,
        "stops": [
            ("LB Nagar", 17.3457, 78.5522),
            ("Dilsukhnagar", 17.3688, 78.5247),
            ("Malakpet", 17.3752, 78.4979),
            ("Koti", 17.385, 78.4867),
            ("Mehdipatnam", 17.3958, 78.4312),
        ],
    },
    {
        "id": "47L",
        "routeNumber": "47L",
        "routeName": "Secunderabad → Film Nagar",
        "origin": "Secunderabad",
        "destination": "Film Nagar",
        "corridor": "Jubilee Hills Line",
        "speedKmh": 27.0,
        "delayMinutes": 4,
        "occupancy": "Low",
        "vehiclePlate": "TS 09 Z 1152",
        "pathProgress": 2.0,
        "stops": [
            ("Secunderabad", 17.4399, 78.5011),
            ("Punjagutta", 17.4352, 78.4358),
            ("Banjara Hills", 17.4156, 78.4347),
            ("Jubilee Hills", 17.4294, 78.4148),
            ("Film Nagar", 17.4153, 78.4071),
        ],
    },
    {
        "id": "218D",
        "routeNumber": "218D",
        "routeName": "Gachibowli → Secunderabad",
        "origin": "Gachibowli",
        "destination": "Secunderabad",
        "corridor": "TGSRTC Metro Express",
        "speedKmh": 37.0,
        "delayMinutes": 0,
        "occupancy": "Moderate",
        "vehiclePlate": "TS 09 Z 4199",
        "pathProgress": 2.6,
        "stops": [
            ("Gachibowli", 17.4401, 78.3489),
            ("HITECH City", 17.4435, 78.3772),
            ("Madhapur", 17.4483, 78.3915),
            ("Ameerpet Metro", 17.4375, 78.4483),
            ("Begumpet", 17.4447, 78.4664),
            ("Secunderabad Station", 17.4399, 78.5011),
        ],
    },
    {
        "id": "300",
        "routeNumber": "300",
        "routeName": "Uppal → LB Nagar",
        "origin": "Uppal",
        "destination": "LB Nagar",
        "corridor": "Inner Ring East",
        "speedKmh": 32.0,
        "delayMinutes": 14,
        "occupancy": "Crowded",
        "vehiclePlate": "TS 07 Z 6034",
        "pathProgress": 1.4,
        "stops": [
            ("Uppal X Road", 17.4018, 78.5602),
            ("Nagole", 17.3759, 78.5593),
            ("Kothapet", 17.3728, 78.5416),
            ("LB Nagar", 17.3457, 78.5522),
        ],
    },
]


class HyderabadSimulator:
    """Maintains 14 smoothly moving Hyderabad TGSRTC buses."""

    def __init__(self) -> None:
        self._state: list[dict[str, Any]] = [
            {**bus, "stops": list(bus["stops"]), "arrived_until": None}
            for bus in SEED_BUSES
        ]

    def step(self) -> list[BusTelemetryOut]:
        """Advance each simulated bus smoothly along its Hyderabad corridor."""
        now = _utc_iso()
        now_mono = time.monotonic()
        results: list[BusTelemetryOut] = []

        for bus in self._state:
            stops = bus["stops"]
            max_idx = len(stops) - 1
            arrived_until = bus.get("arrived_until")
            motion_override: str | None = None

            if arrived_until is not None:
                if now_mono < arrived_until:
                    # Pause cleanly at destination for 10 seconds before starting new trip
                    progress = float(max_idx)
                    lat = stops[-1][1]
                    lon = stops[-1][2]
                    bearing = round(
                        calculate_bearing(
                            stops[-2][1], stops[-2][2], stops[-1][1], stops[-1][2]
                        ),
                        1,
                    )
                    speed_kmh = 0.0
                    motion_override = "arrived"
                else:
                    # Snap cleanly to origin for new trip instead of reversing
                    bus["arrived_until"] = None
                    progress = 0.0
                    bus["pathProgress"] = 0.0
                    lat = stops[0][1]
                    lon = stops[0][2]
                    bearing = round(
                        calculate_bearing(
                            stops[0][1], stops[0][2], stops[1][1], stops[1][2]
                        ),
                        1,
                    )
                    speed_kmh = round(float(bus["speedKmh"]), 1)
            else:
                speed_factor = bus["speedKmh"] / 35.0
                progress = bus["pathProgress"] + 0.045 * speed_factor
                if progress >= max_idx:
                    progress = float(max_idx)
                    bus["pathProgress"] = progress
                    bus["arrived_until"] = now_mono + 10.0
                    lat = stops[-1][1]
                    lon = stops[-1][2]
                    bearing = round(
                        calculate_bearing(
                            stops[-2][1], stops[-2][2], stops[-1][1], stops[-1][2]
                        ),
                        1,
                    )
                    speed_kmh = 0.0
                    motion_override = "arrived"
                else:
                    bus["pathProgress"] = progress
                    seg_idx = min(int(progress), max_idx - 1)
                    frac = progress - seg_idx
                    _, lat1, lon1 = stops[seg_idx]
                    _, lat2, lon2 = stops[seg_idx + 1]

                    lat = lat1 + (lat2 - lat1) * frac
                    lon = lon1 + (lon2 - lon1) * frac
                    bearing = round(calculate_bearing(lat1, lon1, lat2, lon2), 1)

                    base_speed = (
                        20.0
                        if bus["delayMinutes"] > 12
                        else (39.0 if bus["delayMinutes"] > 2 else 35.0)
                    )
                    jitter = math.sin(progress * 4.2) * 4.0
                    speed_kmh = round(max(18.0, min(45.0, base_speed + jitter)), 1)

            next_stop_idx = min(max_idx, max(1, math.ceil(progress)))
            next_name, next_lat, next_lon = stops[next_stop_idx]
            dist_km = round(max(0.0 if motion_override == "arrived" else 0.2, haversine_km(lat, lon, next_lat, next_lon)), 1)
            eta_mins = 0 if motion_override == "arrived" else compute_eta_minutes(dist_km, speed_kmh)
            status_label, severity = classify_delay(bus["delayMinutes"])
            motion_state = (
                "arrived"
                if motion_override == "arrived"
                else classify_motion_state(speed_kmh)
            )

            route_path = [LatLngOut(lat=s[1], lng=s[2]) for s in stops]
            stop_outs = [
                BusStopOut(
                    id=f"{bus['id']}-{idx + 1}",
                    name=s[0],
                    lat=s[1],
                    lng=s[2],
                    etaMinutes=(
                        eta_mins
                        if idx == next_stop_idx
                        else (eta_mins + (idx - next_stop_idx) * 5 if idx > next_stop_idx else None)
                    ),
                )
                for idx, s in enumerate(stops)
            ]

            results.append(
                BusTelemetryOut(
                    id=bus["id"],
                    routeNumber=bus["routeNumber"],
                    routeName=bus["routeName"],
                    origin=bus["origin"],
                    destination=bus["destination"],
                    corridor=bus["corridor"],
                    lat=round(lat, 6),
                    lng=round(lon, 6),
                    bearing=bearing,
                    speedKmh=speed_kmh,
                    motionState=motion_state,
                    distanceKm=dist_km,
                    etaMinutes=eta_mins,
                    delayMinutes=bus["delayMinutes"],
                    statusLabel=status_label,
                    severity=severity,
                    nextStop=next_name,
                    occupancy=bus["occupancy"],
                    vehiclePlate=bus["vehiclePlate"],
                    routePath=route_path,
                    stops=stop_outs,
                    pathProgress=round(progress, 3),
                    updatedAt=now,
                )
            )

        return results
