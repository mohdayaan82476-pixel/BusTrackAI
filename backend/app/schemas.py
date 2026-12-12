from typing import Literal
from pydantic import BaseModel, Field


BusStatusSeverity = Literal["on_time", "minor_delay", "heavy_delay"]
MotionState = Literal["moving", "slow_traffic", "stopped", "arrived"]
ServiceType = Literal["pushpak", "express", "ordinary"]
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
    serviceType: ServiceType = "ordinary"
    isNightService: bool = False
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
    gpsUpdatedAt: int | None = None
    gpsAgeSeconds: int | None = None
    scheduledStartIST: str | None = None
    scheduledEndIST: str | None = None
    hasTripUpdate: bool = False
    tripId: str | None = None
    routeId: str | None = None
    serverTimestampMs: int | None = None
    lifecycleState: Literal["live", "signal_lost", "trip_ended"] = "live"
    tripCompleted: bool = False
    actualDelayMins: int | None = None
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
    area: str | None = None
    routes: list[str] = Field(default_factory=list)
    distanceKm: float | None = None


ServiceStatusType = Literal[
    "live",
    "transfer_available",
    "no_live_bus_now",
    "service_ended_today",
]


class ScheduledRouteOut(BaseModel):
    routeId: str | None = None
    routeNumber: str
    routeName: str
    origin: str
    destination: str
    stopName: str | None = None
    serviceStatus: Literal["no_live_bus_now", "service_ended_today"]
    statusMessage: str
    nextBusLabel: str
    nextDepartureTime: str | None = None
    firstBusTime: str | None = None
    lastBusTime: str | None = None
    firstBusTomorrow: str | None = None
    totalDailyTrips: int = 0


class SearchResultsOut(BaseModel):
    buses: list[BusTelemetryOut]
    stops: list[StopSearchOut]
    liveBuses: list[BusTelemetryOut] = Field(default_factory=list)
    scheduledRoutes: list[ScheduledRouteOut] = Field(default_factory=list)
    serviceStatus: ServiceStatusType = "live"
    statusMessage: str | None = None
    nextBusLabel: str | None = None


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


StopTimelineStatus = Literal["passed", "current", "upcoming"]


class BusStopTimelineItem(BaseModel):
    id: str
    name: str
    lat: float
    lng: float
    sequence: int
    status: StopTimelineStatus
    distanceKm: float
    etaMinutes: int | None = None
    scheduledTime: str | None = None
    predictedArrivalTime: str | None = None
    isRealtimePrediction: bool = False
    delayMinutes: int | None = None
    isEstimated: bool = False
    shapeDistKm: float | None = None


class BusStopsTimelineOut(BaseModel):
    busId: str
    routeNumber: str
    routeName: str
    tripId: str | None = None
    source: Literal["gtfs_stop_times", "trip_updates", "synthesized"]
    status: Literal["live", "stopped", "signal_lost", "trip_ended"] = "live"
    statusMessage: str | None = None
    gpsAgeSeconds: int | None = None
    isBusStopped: bool = False
    smoothedSpeedKmh: float | None = None
    busShapeDistKm: float | None = None
    currentStopIndex: int
    progressRatio: float
    mlPredictedDelayMins: float
    stops: list[BusStopTimelineItem]


class FeedAuditOut(BaseModel):
    checkedAtIST: str
    feedHeaderAgeSec: float | None = None
    totalRawEntities: int
    inHyderabadBounds: int
    droppedMissingOrZeroGps: int
    droppedStaleGps: int
    droppedUnmappedRouteOrTrip: int
    droppedExpiredSchedule: int
    droppedEarlySchedule: int
    droppedParkedGhost: int
    verifiedLiveOnRoad: int
    allowSimulatorFallback: bool
    sampleVerified: list[dict[str, object]]


class TripPlanBusOut(BaseModel):
    busId: str
    routeNumber: str
    routeShortName: str | None = None
    routeName: str
    currentStop: str | None = None
    originStopName: str
    destinationStopName: str
    etaToOriginMins: int
    estimatedTripMins: int
    mlPredictedDelayMins: float
    congestionLevel: Literal["Low", "Moderate", "High"]
    speedKmh: float
    motionState: MotionState
    severity: BusStatusSeverity
    matchSource: Literal["gtfs_sequence", "corridor_match"]


class TransferConnectionOut(BaseModel):
    transferHub: str
    transferHubLat: float
    transferHubLng: float
    leg1: TripPlanBusOut
    leg2: TripPlanBusOut
    etaToOriginMins: int
    transferWaitMins: int = 5
    totalTripMins: int
    mlPredictedDelayMins: float


class JourneyLegOut(BaseModel):
    legIndex: int
    routeId: str
    routeNumber: str
    routeName: str
    busId: str | None = None
    source: Literal["live", "scheduled"] = "scheduled"
    boardStopId: str
    boardStopName: str
    boardLat: float
    boardLng: float
    alightStopId: str
    alightStopName: str
    alightLat: float
    alightLng: float
    stopCount: int
    boardTimeIST: str
    arriveTimeIST: str
    waitMins: int
    rideMins: int
    walkBeforeMins: int = 0
    walkAfterMins: int = 0
    path: list[LatLngOut] = Field(default_factory=list)
    stops: list[BusStopOut] = Field(default_factory=list)


class JourneyOptionOut(BaseModel):
    id: str
    transfers: int
    totalMins: int
    waitMins: int
    rideMins: int
    transferWaitMins: int
    walkMins: int
    summaryLabel: str
    legs: list[JourneyLegOut] = Field(default_factory=list)


class RouteScheduleOut(BaseModel):
    routeId: str
    routeNumber: str
    routeName: str
    origin: str
    destination: str
    stops: list[BusStopOut] = Field(default_factory=list)
    path: list[LatLngOut] = Field(default_factory=list)
    upcomingDeparturesIST: list[str] = Field(default_factory=list)
    firstBusTime: str | None = None
    lastBusTime: str | None = None
    status: Literal["scheduled"] = "scheduled"


class TripPlanOut(BaseModel):
    fromQuery: str
    toQuery: str
    resolvedFrom: str | None = None
    resolvedTo: str | None = None
    wasAutoCorrected: bool = False
    originStop: StopSearchOut | None = None
    destinationStop: StopSearchOut | None = None
    results: list[TripPlanBusOut]
    directBuses: list[TripPlanBusOut] = Field(default_factory=list)
    liveBuses: list[TripPlanBusOut] = Field(default_factory=list)
    transferOptions: list[TransferConnectionOut] = Field(default_factory=list)
    journeys: list[JourneyOptionOut] = Field(default_factory=list)
    suggestedStops: list[StopSearchOut] = Field(default_factory=list)
    scheduledRoutes: list[ScheduledRouteOut] = Field(default_factory=list)
    serviceStatus: ServiceStatusType = "live"
    statusMessage: str | None = None
    nextBusLabel: str | None = None
