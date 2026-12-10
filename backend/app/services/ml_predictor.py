from datetime import datetime, timedelta, timezone
import logging
from typing import Any, Literal

import joblib
import pandas as pd

from app.ml.train_delay_model import (
    FEATURE_NAMES,
    IST_OFFSET,
    MODEL_PATH,
    MODEL_VERSION,
    compute_route_hash,
    is_ist_peak_hour,
    train_and_save_model,
)

logger = logging.getLogger("smartbus.ml")

CongestionLevel = Literal["Low", "Moderate", "High"]


class MLDelayPredictor:
    """Loads delay_model.joblib at startup and predicts corridor delay."""

    def __init__(self) -> None:
        self._artifact: dict[str, Any] | None = None

    def ensure_loaded(self) -> None:
        if self._artifact is not None:
            return
        if not MODEL_PATH.exists():
            logger.info("delay_model.joblib missing; training initial ML delay model...")
            train_and_save_model()
        self._artifact = joblib.load(MODEL_PATH)
        logger.info(
            "Loaded ML delay model %s (MAE=%.3f, R2=%.4f, samples=%s)",
            self.model_version,
            self.mae,
            self.r2,
            self.sample_count,
        )

    @property
    def mae(self) -> float:
        self.ensure_loaded()
        return float(self._artifact.get("mae", 0.5)) if self._artifact else 0.5

    @property
    def r2(self) -> float:
        self.ensure_loaded()
        return float(self._artifact.get("r2", 0.9)) if self._artifact else 0.9

    @property
    def sample_count(self) -> int:
        self.ensure_loaded()
        return int(self._artifact.get("sample_count", 0)) if self._artifact else 0

    @property
    def model_version(self) -> str:
        if self._artifact:
            return str(self._artifact.get("model_version", MODEL_VERSION))
        return MODEL_VERSION

    @property
    def trained_at(self) -> str | None:
        if self._artifact:
            return self._artifact.get("trained_at")
        return None

    def predict_delay(
        self,
        route_id: str,
        lat: float,
        lon: float,
        speed_kmh: float,
        timestamp: datetime | str | None = None,
    ) -> dict[str, Any]:
        """Predict delay minutes, confidence score, and congestion level."""
        self.ensure_loaded()
        assert self._artifact is not None

        if timestamp is None:
            dt = datetime.now(timezone.utc)
        elif isinstance(timestamp, str):
            try:
                dt = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
            except ValueError:
                dt = datetime.now(timezone.utc)
        else:
            dt = timestamp

        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        ist_dt = dt.astimezone(IST_OFFSET)
        hour = ist_dt.hour
        dow = ist_dt.weekday()
        peak = is_ist_peak_hour(hour)

        row_df = pd.DataFrame(
            [
                {
                    "hour_of_day": hour,
                    "day_of_week": dow,
                    "is_peak_hour": peak,
                    "speed_kmh": float(speed_kmh),
                    "lat": float(lat),
                    "lon": float(lon),
                    "route_hash": compute_route_hash(route_id),
                }
            ],
            columns=FEATURE_NAMES,
        )

        model = self._artifact["model"]
        raw_pred = float(model.predict(row_df)[0])
        predicted_mins = round(max(0.0, min(35.0, raw_pred)), 1)

        if predicted_mins < 4.0:
            congestion: CongestionLevel = "Low"
        elif predicted_mins < 10.0:
            congestion = "Moderate"
        else:
            congestion = "High"

        base_conf = 0.78 + max(0.0, min(1.0, self.r2)) * 0.18
        if speed_kmh <= 2.0:
            base_conf -= 0.05
        confidence = round(max(0.72, min(0.97, base_conf)), 2)

        return {
            "predicted_delay_mins": predicted_mins,
            "confidence": confidence,
            "congestion_level": congestion,
            "model_version": self.model_version,
        }

    def retrain(self) -> dict[str, Any]:
        """Retrain model on latest vehicle_logs and hot-reload artifact."""
        metrics = train_and_save_model()
        self._artifact = joblib.load(MODEL_PATH)
        return {
            "status": "retrained",
            "sample_count": metrics["sample_count"],
            "real_log_count": metrics["real_log_count"],
            "mae": metrics["mae"],
            "r2": metrics["r2"],
            "model_version": metrics["model_version"],
            "trained_at": metrics["trained_at"],
        }


ml_predictor = MLDelayPredictor()
