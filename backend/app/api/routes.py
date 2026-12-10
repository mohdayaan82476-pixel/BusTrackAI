from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import desc, func
from sqlalchemy.orm import Session

from app.database import get_db
from app.ml.train_delay_model import IST_OFFSET, is_ist_peak_hour
from app.models import BusReport, GtfsRoute, GtfsStop, VehicleLog
from app.schemas import (
    AnalyticsOverviewOut,
    BusTelemetryOut,
    CrowdReportCreate,
    CrowdReportOut,
    FastCorridorOut,
    HealthOut,
    HourlyTrendPoint,
    RetrainOut,
    RouteCongestionOut,
    RouteGeometryOut,
    SearchResultsOut,
    StopSearchOut,
    VoiceQueryRequest,
    VoiceQueryResponse,
)
from app.services.ml_predictor import ml_predictor
from app.services.routing_service import get_road_geometry
from app.services.live_poller import (
    HYD_DEFAULT_LAT,
    HYD_DEFAULT_LON,
    HYD_MAX_LAT,
    HYD_MAX_LON,
    HYD_MIN_LAT,
    HYD_MIN_LON,
    live_poller,
)
from app.services.voice_service import handle_voice_query

router = APIRouter(prefix="/api/v1", tags=["SmartBus AI"])


def _report_to_out(row: BusReport) -> CrowdReportOut:
    return CrowdReportOut(
        id=f"rep-{row.id}",
        busId=row.bus_id,
        routeNumber=row.route_number,
        issueType=row.issue_type,  # type: ignore[arg-type]
        comment=row.comment,
        lat=row.lat,
        lng=row.lon,
        createdAt=row.created_at.isoformat()
        if row.created_at
        else datetime.now(timezone.utc).isoformat(),
    )


@router.get("/health", response_model=HealthOut)
def get_health(db: Session = Depends(get_db)) -> HealthOut:
    """Return active feed source (live_tgsrtc | simulator), bus count, and poll time."""
    buses = live_poller.get_active_buses()
    gtfs_count = db.query(func.count(GtfsRoute.route_id)).scalar() or 0
    logs_count = db.query(func.count(VehicleLog.id)).scalar() or 0
    return HealthOut(
        status="ok",
        source=live_poller.source,
        active_buses=len(buses),
        last_poll_at=live_poller.last_poll_at,
        gtfs_routes_loaded=int(gtfs_count),
        vehicle_logs_count=int(logs_count),
    )


@router.get("/buses/nearby", response_model=list[BusTelemetryOut])
def get_nearby_buses(
    lat: float = Query(default=HYD_DEFAULT_LAT),
    lon: float = Query(default=HYD_DEFAULT_LON),
    radius_km: float = Query(default=8.0, ge=0.5, le=50.0),
    limit: int = Query(default=20, ge=1, le=50),
) -> list[BusTelemetryOut]:
    """Return nearby live Hyderabad buses sorted by ETA."""
    return live_poller.get_nearby_buses(
        lat=lat, lon=lon, radius_km=radius_km, limit=limit
    )


@router.get("/search", response_model=SearchResultsOut)
def search_transit(
    q: str = Query(..., min_length=1, max_length=100),
    limit: int = Query(default=6, ge=1, le=15),
    db: Session = Depends(get_db),
) -> SearchResultsOut:
    """Search live Hyderabad buses and GTFS stops for search bar suggestions."""
    needle = q.strip().lower()
    active_buses = live_poller.get_active_buses()

    matched_buses: list[BusTelemetryOut] = []
    for bus in active_buses:
        if (
            needle in bus.routeNumber.lower()
            or needle in bus.routeName.lower()
            or needle in bus.origin.lower()
            or needle in bus.destination.lower()
            or needle in bus.nextStop.lower()
            or any(needle in s.name.lower() for s in bus.stops)
        ):
            matched_buses.append(bus)
            if len(matched_buses) >= limit:
                break

    stop_rows = (
        db.query(GtfsStop)
        .filter(
            GtfsStop.lat.between(HYD_MIN_LAT, HYD_MAX_LAT),
            GtfsStop.lon.between(HYD_MIN_LON, HYD_MAX_LON),
            GtfsStop.stop_name.ilike(f"%{q.strip()}%"),
        )
        .limit(limit * 3)
        .all()
    )

    seen_names: set[str] = set()
    matched_stops: list[StopSearchOut] = []
    for row in stop_rows:
        norm = row.stop_name.strip().lower()
        if norm in seen_names:
            continue
        seen_names.add(norm)
        matched_stops.append(
            StopSearchOut(
                id=row.stop_id,
                name=row.stop_name,
                lat=row.lat,
                lng=row.lon,
            )
        )
        if len(matched_stops) >= limit:
            break

    return SearchResultsOut(buses=matched_buses, stops=matched_stops)


@router.get("/route/geometry", response_model=RouteGeometryOut)
async def route_geometry(
    coords: str = Query(
        ...,
        description="Semicolon-separated lat,lon pairs (e.g. 17.4486,78.4983;17.4344,78.5013)",
    )
) -> RouteGeometryOut:
    """Return road-snapped driving geometry from TomTom or OSRM with 10-min cache."""
    try:
        return await get_road_geometry(coords)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/buses/{bus_id}", response_model=BusTelemetryOut)
def get_bus_details(bus_id: str) -> BusTelemetryOut:
    """Return full live telemetry, next stop, ETA, delay status, and route path."""
    bus = live_poller.get_bus(bus_id)
    if not bus:
        raise HTTPException(status_code=404, detail=f"Bus '{bus_id}' not found")
    return bus


@router.post("/reports", response_model=CrowdReportOut, status_code=201)
def create_report(
    payload: CrowdReportCreate, db: Session = Depends(get_db)
) -> CrowdReportOut:
    """Save a crowdsourced bus health report in SQLite."""
    row = BusReport(
        bus_id=payload.busId,
        route_number=payload.routeNumber,
        issue_type=payload.issueType,
        comment=payload.comment,
        lat=payload.lat,
        lon=payload.lng,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return _report_to_out(row)


@router.get("/reports", response_model=list[CrowdReportOut])
def list_recent_reports(
    limit: int = Query(default=20, ge=1, le=100),
    db: Session = Depends(get_db),
) -> list[CrowdReportOut]:
    """List most recent crowdsourced reports across all buses."""
    rows = (
        db.query(BusReport)
        .order_by(desc(BusReport.created_at), desc(BusReport.id))
        .limit(limit)
        .all()
    )
    return [_report_to_out(r) for r in rows]


@router.get("/reports/{bus_id}", response_model=list[CrowdReportOut])
def get_reports_for_bus(
    bus_id: str, db: Session = Depends(get_db)
) -> list[CrowdReportOut]:
    """Fetch crowdsourced bus health reports for a specific bus ID or route number."""
    rows = (
        db.query(BusReport)
        .filter((BusReport.bus_id == bus_id) | (BusReport.route_number == bus_id))
        .order_by(desc(BusReport.created_at), desc(BusReport.id))
        .limit(50)
        .all()
    )
    return [_report_to_out(r) for r in rows]


@router.post("/voice/query", response_model=VoiceQueryResponse)
async def voice_query(payload: VoiceQueryRequest) -> VoiceQueryResponse:
    """Parse multilingual (EN/TE/HI) transit query and return matching live bus."""
    lat = payload.lat if payload.lat is not None else HYD_DEFAULT_LAT
    lon = payload.lng if payload.lng is not None else HYD_DEFAULT_LON
    candidates = live_poller.get_nearby_buses(lat=lat, lon=lon, radius_km=15.0, limit=25)
    return await handle_voice_query(
        query=payload.query,
        language=payload.language,
        buses=candidates,
    )


@router.get("/analytics/overview", response_model=AnalyticsOverviewOut)
def get_analytics_overview(db: Session = Depends(get_db)) -> AnalyticsOverviewOut:
    """Return live Hyderabad fleet KPIs, 24h speed/delay trend, and top routes."""
    raw_buses = live_poller.get_active_buses()
    enriched = [live_poller._enrich_with_ml(b) for b in raw_buses]
    total_active = len(enriched)

    if total_active > 0:
        avg_speed = round(sum(b.speedKmh for b in enriched) / total_active, 1)
        on_time_count = sum(1 for b in enriched if b.severity == "on_time")
        on_time_pct = round((on_time_count / total_active) * 100.0, 1)
        delayed_pct = round(100.0 - on_time_pct, 1)
    else:
        avg_speed = 24.0
        on_time_pct = 0.0
        delayed_pct = 0.0

    total_logs = int(db.query(func.count(VehicleLog.id)).scalar() or 0)

    # Aggregate vehicle_logs by IST hour for observed speed overlay
    recent_logs = (
        db.query(VehicleLog.timestamp, VehicleLog.speed_kmh)
        .order_by(desc(VehicleLog.id))
        .limit(2000)
        .all()
    )
    hourly_speeds: dict[int, list[float]] = {h: [] for h in range(24)}
    for ts, spd in recent_logs:
        if ts is None:
            continue
        dt = ts if ts.tzinfo else ts.replace(tzinfo=timezone.utc)
        h = dt.astimezone(IST_OFFSET).hour
        hourly_speeds[h].append(float(spd))

    now_ist = datetime.now(IST_OFFSET)
    hourly_trend: list[HourlyTrendPoint] = []
    for h in range(24):
        peak = bool(is_ist_peak_hour(h))
        if hourly_speeds[h]:
            h_speed = round(sum(hourly_speeds[h]) / len(hourly_speeds[h]), 1)
        elif peak:
            h_speed = 18.2
        elif 0 <= h <= 5:
            h_speed = 34.5
        else:
            h_speed = 25.8

        probe_dt = now_ist.replace(hour=h, minute=0, second=0, microsecond=0)
        pred = ml_predictor.predict_delay(
            route_id="218",
            lat=HYD_DEFAULT_LAT,
            lon=HYD_DEFAULT_LON,
            speed_kmh=h_speed,
            timestamp=probe_dt,
        )
        hourly_trend.append(
            HourlyTrendPoint(
                hour=h,
                label=f"{h:02d}:00",
                avg_speed_kmh=h_speed,
                predicted_delay_mins=pred["predicted_delay_mins"],
                is_peak=peak,
            )
        )

    # Deduplicate by routeNumber for clean Top 5 Delayed & Top 5 Fastest rankings
    by_route_delayed: dict[str, RouteCongestionOut] = {}
    for b in sorted(
        enriched,
        key=lambda x: (-(x.mlPredictedDelayMins or 0.0), x.speedKmh),
    ):
        if b.routeNumber in by_route_delayed:
            continue
        by_route_delayed[b.routeNumber] = RouteCongestionOut(
            busId=b.id,
            routeNumber=b.routeNumber,
            routeName=b.routeName,
            predictedDelayMins=float(b.mlPredictedDelayMins or 0.0),
            avgSpeedKmh=b.speedKmh,
            congestionLevel=b.congestionLevel or "Low",
        )
        if len(by_route_delayed) >= 5:
            break

    by_route_fast: dict[str, FastCorridorOut] = {}
    for b in sorted(enriched, key=lambda x: -x.speedKmh):
        if b.routeNumber in by_route_fast:
            continue
        by_route_fast[b.routeNumber] = FastCorridorOut(
            busId=b.id,
            routeNumber=b.routeNumber,
            routeName=b.routeName,
            speedKmh=b.speedKmh,
            predictedDelayMins=float(b.mlPredictedDelayMins or 0.0),
        )
        if len(by_route_fast) >= 5:
            break

    return AnalyticsOverviewOut(
        active_buses=total_active,
        avg_speed_kmh=avg_speed,
        on_time_pct=on_time_pct,
        delayed_pct=delayed_pct,
        total_logged_snapshots=total_logs,
        model_mae=ml_predictor.mae,
        model_r2=ml_predictor.r2,
        model_version=ml_predictor.model_version,
        hourly_trend=hourly_trend,
        top_delayed_routes=list(by_route_delayed.values()),
        top_fastest_corridors=list(by_route_fast.values()),
    )


@router.post("/ml/retrain", response_model=RetrainOut)
def retrain_delay_model() -> RetrainOut:
    """Retrain delay_model.joblib on the latest vehicle_logs and return metrics."""
    res = ml_predictor.retrain()
    return RetrainOut(**res)
