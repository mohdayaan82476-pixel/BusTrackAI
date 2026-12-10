from typing import Literal
from pydantic import BaseModel, Field


BusStatusSeverity = Literal["on_time", "minor_delay", "heavy_delay"]
MotionState = Literal["moving", "slow_traffic", "stopped", "arrived"]
VoiceLanguage = Literal["EN", "TE", "HI"]
ReportIssueType = Literal["overcrowded", "breakdown", "ac_issue", "delay"]
OccupancyLevel = Literal["Low", "Moderate", "Crowded"]


class LatLngOut(BaseModel):
    lat: float
    lng: float


class BusStopOut(BaseModel):
    id: str
    name: str
    lat: float
    lng: float
    etaMinutes: int | None = None


class BusTelemetryOut(BaseModel):
    """Matches frontend/src/types/transit.ts BusTelemetry interface."""

    id: str
    routeNumber: str
    routeName: str
    origin: str
    destination: str
    corridor: str
    lat: float
    lng: float
    bearing: float
    speedKmh: float
    motionState: MotionState = "moving"
    distanceKm: float
    etaMinutes: int
    delayMinutes: int
    statusLabel: str
    severity: BusStatusSeverity
    nextStop: str
    occupancy: OccupancyLevel
    vehiclePlate: str
    routePath: list[LatLngOut]
    stops: list[BusStopOut]
    pathProgress: float = 0.0
    updatedAt: str
    mlPredictedDelayMins: float | None = None
    congestionLevel: Literal["Low", "Moderate", "High"] | None = None
    mlConfidence: float | None = None


class HealthOut(BaseModel):
    status: str = "ok"
    source: Literal["live_tgsrtc", "simulator"]
    active_buses: int
    last_poll_at: str | None
    gtfs_routes_loaded: int = 0
    vehicle_logs_count: int = 0


class CrowdReportCreate(BaseModel):
    busId: str = Field(..., min_length=1, max_length=64)
    routeNumber: str = Field(..., min_length=1, max_length=64)
    issueType: ReportIssueType
    comment: str | None = Field(default=None, max_length=500)
    lat: float | None = None
    lng: float | None = None


class CrowdReportOut(BaseModel):
    id: str
    busId: str
    routeNumber: str
    issueType: ReportIssueType
    comment: str | None = None
    lat: float | None = None
    lng: float | None = None
    createdAt: str


class VoiceQueryRequest(BaseModel):
    query: str = Field(..., min_length=1, max_length=400)
    language: VoiceLanguage = "EN"
    lat: float | None = None
    lng: float | None = None


class VoiceQueryResponse(BaseModel):
    response: str
    language: VoiceLanguage
    intent: str
    matchedBus: BusTelemetryOut | None = None


class StopSearchOut(BaseModel):
    id: str
    name: str
    lat: float
    lng: float


class SearchResultsOut(BaseModel):
    buses: list[BusTelemetryOut]
    stops: list[StopSearchOut]


class HourlyTrendPoint(BaseModel):
    hour: int
    label: str
    avg_speed_kmh: float
    predicted_delay_mins: float
    is_peak: bool


class RouteCongestionOut(BaseModel):
    busId: str
    routeNumber: str
    routeName: str
    predictedDelayMins: float
    avgSpeedKmh: float
    congestionLevel: Literal["Low", "Moderate", "High"]


class FastCorridorOut(BaseModel):
    busId: str
    routeNumber: str
    routeName: str
    speedKmh: float
    predictedDelayMins: float


class AnalyticsOverviewOut(BaseModel):
    active_buses: int
    avg_speed_kmh: float
    on_time_pct: float
    delayed_pct: float
    total_logged_snapshots: int
    model_mae: float
    model_r2: float
    model_version: str
    hourly_trend: list[HourlyTrendPoint]
    top_delayed_routes: list[RouteCongestionOut]
    top_fastest_corridors: list[FastCorridorOut]


class RetrainOut(BaseModel):
    status: str
    sample_count: int
    real_log_count: int
    mae: float
    r2: float
    model_version: str
    trained_at: str


class RouteGeometryOut(BaseModel):
    provider: Literal["tomtom", "osrm", "fallback"]
    points: list[LatLngOut]
