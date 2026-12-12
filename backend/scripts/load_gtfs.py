"""Download and parse TGSRTC static GTFS (routes.txt, stops.txt, trips.txt) into SQLite."""

import csv
import io
import os
import sys
import zipfile
from pathlib import Path

import httpx

# Allow running directly as `python scripts/load_gtfs.py` from backend/
BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.config import settings
from app.database import SessionLocal, engine, init_db
from app.models import GtfsRoute, GtfsShapePoint, GtfsStop, GtfsStopTime, GtfsTrip


def _parse_origin_destination(long_name: str) -> tuple[str, str]:
    """Extract clean origin and destination from TGSRTC route_long_name."""
    cleaned = long_name
    if " - " in cleaned:
        cleaned = cleaned.split(" - ", 1)[1]
    if " to " in cleaned.lower():
        idx = cleaned.lower().index(" to ")
        origin = cleaned[:idx].strip().title()
        dest = cleaned[idx + 4 :].strip().title()
        return (origin[:120] or "Hyderabad", dest[:120] or "Hyderabad")
    return ("Hyderabad", cleaned.strip().title()[:120] or "Hyderabad")


def load_gtfs_from_zip(zip_bytes: bytes) -> dict[str, int]:
    """Parse GTFS zip bytes and upsert routes, stops, and trips into SQLite."""
    init_db()
    counts = {"routes": 0, "stops": 0, "trips": 0, "stop_times": 0, "shapes": 0}

    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf, SessionLocal() as db:
        if "routes.txt" in zf.namelist():
            db.query(GtfsRoute).delete()
            reader = csv.DictReader(
                io.TextIOWrapper(zf.open("routes.txt"), encoding="utf-8-sig")
            )
            batch: list[GtfsRoute] = []
            for row in reader:
                rid = (row.get("route_id") or "").strip()
                if not rid:
                    continue
                short_name = (row.get("route_short_name") or rid).strip()
                long_name = (row.get("route_long_name") or short_name).strip()
                origin, dest = _parse_origin_destination(long_name)
                batch.append(
                    GtfsRoute(
                        route_id=rid,
                        route_short_name=short_name[:64],
                        route_long_name=long_name[:256],
                        origin=origin,
                        destination=dest,
                    )
                )
            db.bulk_save_objects(batch)
            counts["routes"] = len(batch)

        if "stops.txt" in zf.namelist():
            db.query(GtfsStop).delete()
            reader = csv.DictReader(
                io.TextIOWrapper(zf.open("stops.txt"), encoding="utf-8-sig")
            )
            batch_stops: list[GtfsStop] = []
            for row in reader:
                sid = (row.get("stop_id") or "").strip()
                if not sid:
                    continue
                try:
                    lat = float(row.get("stop_lat") or 0)
                    lon = float(row.get("stop_lon") or 0)
                except ValueError:
                    continue
                batch_stops.append(
                    GtfsStop(
                        stop_id=sid,
                        stop_name=(row.get("stop_name") or sid).strip()[:160],
                        lat=lat,
                        lon=lon,
                    )
                )
            db.bulk_save_objects(batch_stops)
            counts["stops"] = len(batch_stops)

        if "trips.txt" in zf.namelist():
            db.query(GtfsTrip).delete()
            reader = csv.DictReader(
                io.TextIOWrapper(zf.open("trips.txt"), encoding="utf-8-sig")
            )
            batch_trips: list[GtfsTrip] = []
            for row in reader:
                tid = (row.get("trip_id") or "").strip()
                rid = (row.get("route_id") or "").strip()
                if not tid or not rid:
                    continue
                batch_trips.append(
                    GtfsTrip(
                        trip_id=tid,
                        route_id=rid,
                        shape_id=(row.get("shape_id") or "").strip() or None,
                        trip_short_name=(row.get("trip_short_name") or "").strip()[:256]
                        or None,
                    )
                )
            # Chunk bulk insert for SQLite parameter comfort
            for i in range(0, len(batch_trips), 5000):
                db.bulk_save_objects(batch_trips[i : i + 5000])
            counts["trips"] = len(batch_trips)

        db.commit()

        if "stop_times.txt" in zf.namelist():
            db.query(GtfsStopTime).delete()
            db.commit()
            reader = csv.DictReader(
                io.TextIOWrapper(zf.open("stop_times.txt"), encoding="utf-8-sig")
            )
            raw_conn = engine.raw_connection()
            try:
                cur = raw_conn.cursor()
                batch_st: list[tuple[str, str, int, str | None, str | None, float | None]] = []
                total_st = 0
                for row in reader:
                    tid = (row.get("trip_id") or "").strip()
                    sid = (row.get("stop_id") or "").strip()
                    if not tid or not sid:
                        continue
                    try:
                        seq = int(row.get("stop_sequence") or 0)
                    except ValueError:
                        continue
                    arr = (row.get("arrival_time") or "").strip()[:16] or None
                    dep = (row.get("departure_time") or "").strip()[:16] or None
                    raw_dist = (row.get("shape_dist_traveled") or "").strip()
                    try:
                        dist_km = float(raw_dist) if raw_dist else None
                    except ValueError:
                        dist_km = None
                    batch_st.append((tid[:64], sid[:64], seq, arr, dep, dist_km))
                    if len(batch_st) >= 25000:
                        cur.executemany(
                            "INSERT INTO stop_times (trip_id, stop_id, stop_sequence, arrival_time, departure_time, shape_dist_traveled) VALUES (?, ?, ?, ?, ?, ?)",
                            batch_st,
                        )
                        total_st += len(batch_st)
                        batch_st.clear()
                if batch_st:
                    cur.executemany(
                        "INSERT INTO stop_times (trip_id, stop_id, stop_sequence, arrival_time, departure_time, shape_dist_traveled) VALUES (?, ?, ?, ?, ?, ?)",
                        batch_st,
                    )
                    total_st += len(batch_st)
                raw_conn.commit()
                counts["stop_times"] = total_st
            finally:
                raw_conn.close()

        if "shapes.txt" in zf.namelist():
            db.query(GtfsShapePoint).delete()
            db.commit()
            reader = csv.DictReader(
                io.TextIOWrapper(zf.open("shapes.txt"), encoding="utf-8-sig")
            )
            raw_conn = engine.raw_connection()
            try:
                cur = raw_conn.cursor()
                batch_sh: list[tuple[str, int, float, float, float]] = []
                total_sh = 0
                prev_by_shape: dict[str, tuple[float, float, float]] = {}
                from app.services.eta_engine import haversine_km

                for row in reader:
                    sh_id = (row.get("shape_id") or "").strip()
                    if not sh_id:
                        continue
                    try:
                        seq = int(row.get("shape_pt_sequence") or 0)
                        lat = float(row.get("shape_pt_lat") or 0)
                        lon = float(row.get("shape_pt_lon") or 0)
                    except ValueError:
                        continue
                    prev = prev_by_shape.get(sh_id)
                    if prev is None:
                        cum = 0.0
                    else:
                        cum = prev[2] + haversine_km(prev[0], prev[1], lat, lon)
                    prev_by_shape[sh_id] = (lat, lon, cum)
                    batch_sh.append((sh_id[:64], seq, lat, lon, round(cum, 4)))
                    if len(batch_sh) >= 25000:
                        cur.executemany(
                            "INSERT INTO gtfs_shapes (shape_id, seq, lat, lon, cum_dist_km) VALUES (?, ?, ?, ?, ?)",
                            batch_sh,
                        )
                        total_sh += len(batch_sh)
                        batch_sh.clear()
                if batch_sh:
                    cur.executemany(
                        "INSERT INTO gtfs_shapes (shape_id, seq, lat, lon, cum_dist_km) VALUES (?, ?, ?, ?, ?)",
                        batch_sh,
                    )
                    total_sh += len(batch_sh)
                raw_conn.commit()
                counts["shapes"] = total_sh
            finally:
                raw_conn.close()

    return counts


def main() -> None:
    os.chdir(BACKEND_DIR)
    url = settings.tgsrtc_gtfs_zip_url
    print(f"Downloading TGSRTC static GTFS from {url} ...")
    with httpx.Client(
        timeout=30.0, headers={"User-Agent": "SmartBusAI/1.0"}
    ) as client:
        resp = client.get(url)
        resp.raise_for_status()
        counts = load_gtfs_from_zip(resp.content)
    print(
        f"Loaded GTFS into SQLite: {counts['routes']} routes, "
        f"{counts['stops']} stops, {counts['trips']} trips, "
        f"{counts['stop_times']} stop_times."
    )


if __name__ == "__main__":
    main()
