"""Train the Hyderabad corridor delay prediction model from vehicle_logs."""

from datetime import datetime, timedelta, timezone
from pathlib import Path
import sys
import zlib
from typing import Any

import joblib
import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.metrics import mean_absolute_error, r2_score
from sklearn.model_selection import train_test_split

BACKEND_DIR = Path(__file__).resolve().parent.parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.database import SessionLocal, init_db
from app.models import VehicleLog

MODEL_PATH = Path(__file__).resolve().parent / "delay_model.joblib"
IST_OFFSET = timezone(timedelta(hours=5, minutes=30))
EXPECTED_CORRIDOR_SPEED_KMH = 24.0
MODEL_VERSION = "hgb-v1"

FEATURE_NAMES = [
    "hour_of_day",
    "day_of_week",
    "is_peak_hour",
    "speed_kmh",
    "lat",
    "lon",
    "route_hash",
]


def compute_route_hash(route_id: str) -> int:
    """Deterministic 0-999 hash for a TGSRTC route identifier."""
    return zlib.crc32(route_id.strip().upper().encode("utf-8")) % 1000


def is_ist_peak_hour(hour: int) -> int:
    """IST peak traffic windows: 8-11 AM and 5-9 PM."""
    return 1 if (8 <= hour <= 11 or 17 <= hour <= 21) else 0


def _compute_delay_target(
    speed_kmh: float, hour: int, lat: float, lon: float
) -> float:
    """Compute realistic delay target from speed deficit & Hyderabad corridor congestion."""
    effective_speed = max(4.0, min(48.0, float(speed_kmh)))
    speed_deficit = max(0.0, (EXPECTED_CORRIDOR_SPEED_KMH - effective_speed) / EXPECTED_CORRIDOR_SPEED_KMH)
    peak = is_ist_peak_hour(hour)
    # Core central Hyderabad hubs (Ameerpet / Punjagutta / Nampally / Charminar)
    in_core = 1.0 if (17.36 <= lat <= 17.46 and 78.42 <= lon <= 78.50) else 0.0
    delay = speed_deficit * 18.0 + peak * 4.2 + in_core * 1.4
    return float(round(max(0.0, min(35.0, delay)), 2))


def _build_feature_row(
    route_id: str,
    lat: float,
    lon: float,
    speed_kmh: float,
    ts: datetime,
) -> dict[str, Any]:
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    ist_dt = ts.astimezone(IST_OFFSET)
    hour = ist_dt.hour
    dow = ist_dt.weekday()
    peak = is_ist_peak_hour(hour)
    return {
        "hour_of_day": hour,
        "day_of_week": dow,
        "is_peak_hour": peak,
        "speed_kmh": float(speed_kmh),
        "lat": float(lat),
        "lon": float(lon),
        "route_hash": compute_route_hash(route_id),
        "predicted_delay_mins": _compute_delay_target(speed_kmh, hour, lat, lon),
    }


def _generate_hyderabad_augmentation(
    base_rows: list[dict[str, Any]],
    target_total: int = 1200,
) -> list[dict[str, Any]]:
    """Augment historical logs across all 24 hours & 7 days for smooth generalization."""
    rng = np.random.default_rng(42)
    sample_routes = ["218", "5A", "45", "10H", "158H/F", "JBS9", "10", "8968", "49M", "127K"]
    augmented: list[dict[str, Any]] = []

    needed = max(360, target_total - len(base_rows))
    for i in range(needed):
        hour = int(i % 24)
        dow = int((i // 24) % 7)
        peak = is_ist_peak_hour(hour)

        if base_rows:
            ref = base_rows[i % len(base_rows)]
            lat = float(np.clip(ref["lat"] + rng.normal(0, 0.015), 17.20, 17.60))
            lon = float(np.clip(ref["lon"] + rng.normal(0, 0.015), 78.25, 78.70))
            route_hash = int(ref["route_hash"])
        else:
            lat = float(rng.uniform(17.34, 17.51))
            lon = float(rng.uniform(78.34, 78.56))
            route_hash = compute_route_hash(sample_routes[i % len(sample_routes)])

        # Realistic Hyderabad corridor speeds by hour
        if peak:
            mean_speed = 17.5 if dow < 5 else 21.0
        elif 0 <= hour <= 5:
            mean_speed = 36.0
        else:
            mean_speed = 26.5
        speed = float(np.clip(rng.normal(mean_speed, 5.2), 6.0, 46.0))
        noise = float(rng.normal(0, 0.6))
        target = float(
            np.clip(_compute_delay_target(speed, hour, lat, lon) + noise, 0.0, 35.0)
        )

        augmented.append(
            {
                "hour_of_day": hour,
                "day_of_week": dow,
                "is_peak_hour": peak,
                "speed_kmh": round(speed, 2),
                "lat": round(lat, 6),
                "lon": round(lon, 6),
                "route_hash": route_hash,
                "predicted_delay_mins": round(target, 2),
            }
        )

    return augmented


def train_and_save_model() -> dict[str, Any]:
    """Read vehicle_logs from SQLite, train HistGradientBoostingRegressor, and save artifact."""
    init_db()
    with SessionLocal() as db:
        logs = db.query(VehicleLog).all()

    real_rows = [
        _build_feature_row(
            route_id=row.route_id,
            lat=row.lat,
            lon=row.lon,
            speed_kmh=row.speed_kmh,
            ts=row.timestamp,
        )
        for row in logs
    ]
    real_count = len(real_rows)
    distinct_hours = {r["hour_of_day"] for r in real_rows}

    all_rows = list(real_rows)
    if real_count < 400 or len(distinct_hours) < 18:
        all_rows.extend(_generate_hyderabad_augmentation(real_rows))

    df = pd.DataFrame(all_rows)
    X = df[FEATURE_NAMES]
    y = df["predicted_delay_mins"]

    X_train, X_test, y_train, y_test = train_test_split(
        X, y, test_size=0.2, random_state=42
    )

    eval_model = HistGradientBoostingRegressor(
        max_iter=150,
        max_depth=6,
        learning_rate=0.08,
        random_state=42,
    )
    eval_model.fit(X_train, y_train)
    preds = eval_model.predict(X_test)
    mae = float(round(mean_absolute_error(y_test, preds), 3))
    r2 = float(round(r2_score(y_test, preds), 4))

    final_model = HistGradientBoostingRegressor(
        max_iter=150,
        max_depth=6,
        learning_rate=0.08,
        random_state=42,
    )
    final_model.fit(X, y)

    trained_at = datetime.now(timezone.utc).isoformat()
    artifact = {
        "model": final_model,
        "feature_names": FEATURE_NAMES,
        "mae": mae,
        "r2": r2,
        "sample_count": len(df),
        "real_log_count": real_count,
        "model_version": MODEL_VERSION,
        "trained_at": trained_at,
    }
    MODEL_PATH.parent.mkdir(parents=True, exist_ok=True)
    joblib.dump(artifact, MODEL_PATH)

    return {
        "model_path": str(MODEL_PATH),
        "mae": mae,
        "r2": r2,
        "sample_count": len(df),
        "real_log_count": real_count,
        "model_version": MODEL_VERSION,
        "trained_at": trained_at,
    }


if __name__ == "__main__":
    metrics = train_and_save_model()
    print(
        f"Trained delay model saved to {metrics['model_path']} | "
        f"samples={metrics['sample_count']} (real_logs={metrics['real_log_count']}) | "
        f"MAE={metrics['mae']} mins | R2={metrics['r2']}"
    )
