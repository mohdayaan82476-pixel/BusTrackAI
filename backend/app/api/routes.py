from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import desc, func
from sqlalchemy.orm import Session

from app.database import get_db
from app.ml.train_delay_model import IST_OFFSET, is_ist_peak_hour
from app.models import BusReport, GtfsRoute, GtfsStop, VehicleLog
from app.schemas import (
    AnalyticsOverviewOut,
    BusStopsTimelineOut,
    BusTelemetryOut,
    CrowdReportCreate,
    CrowdReportOut,
    FastCorridorOut,
    FeedAuditOut,
    HealthOut,
    HourlyTrendPoint,
    RetrainOut,
    RouteCongestionOut,
    RouteGeometryOut,
    RouteScheduleOut,
    SearchResultsOut,
    ServiceType,
    StopSearchOut,
    TripPlanOut,
    VoiceQueryRequest,
    VoiceQueryResponse,
)
from app.services.gtfs_graph_planner import gtfs_graph_planner
from app.services.ml_predictor import ml_predictor
from app.services.routing_service import get_road_geometry
from app.services.transit_planner import (
    get_bus_stops_timeline,
    plan_a_to_b_trip,
    search_hyderabad_stops,
    search_transit_with_schedule,
)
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


@router.get("/debug/feed-audit", response_model=FeedAuditOut)
def get_feed_audit() -> FeedAuditOut:
    """Return strict 4-stage GTFS-RT verification breakdown & verified live vehicle sample."""
    return live_poller.get_feed_audit()


@router.get("/buses/nearby", response_model=list[BusTelemetryOut])
def get_nearby_buses(
    lat: float = Query(default=HYD_DEFAULT_LAT),
    lon: float = Query(default=HYD_DEFAULT_LON),
    radius_km: float = Query(default=8.0, ge=0.5, le=50.0),
    limit: int = Query(default=20, ge=1, le=50),
    service_type: ServiceType | None = Query(default=None),
) -> list[BusTelemetryOut]:
    """Return nearby live Hyderabad buses sorted by ETA (city-wide when service_type=pushpak)."""
    return live_poller.get_nearby_buses(
        lat=lat,
        lon=lon,
        radius_km=radius_km,
        limit=limit,
        service_type=service_type,
    )


@router.get("/buses/search", response_model=SearchResultsOut)
@router.get("/search", response_model=SearchResultsOut)
def search_transit(
    q: str = Query(..., min_length=1, max_length=100),
    limit: int = Query(default=8, ge=1, le=20),
    db: Session = Depends(get_db),
) -> SearchResultsOut:
    """Normalized city-wide search across live TGSRTC buses + IST scheduled fallback."""
    active_buses = live_poller.get_active_buses()
    return search_transit_with_schedule(
        query=q,
        buses=active_buses,
        db=db,
        limit=limit,
        enrich_fn=live_poller._enrich_with_ml,
    )


@router.get("/stops/nearby", response_model=list[StopSearchOut])
def get_nearby_stops(
    lat: float = Query(default=HYD_DEFAULT_LAT),
    lon: float = Query(default=HYD_DEFAULT_LON),
    radius_m: float = Query(default=500.0, ge=50.0, le=3000.0),
    limit: int = Query(default=6, ge=1, le=20),
) -> list[StopSearchOut]:
    """Return nearest real GTFS stops within walking distance (default 500m) with serving routes."""
    if not gtfs_graph_planner.is_loaded:
        gtfs_graph_planner.load_from_sqlite()
    return gtfs_graph_planner.find_stops_near(lat=lat, lon=lon, max_meters=radius_m, limit=limit)


@router.get("/stops/search", response_model=list[StopSearchOut])
def search_stops(
    q: str = Query(..., min_length=1, max_length=100),
    limit: int = Query(default=8, ge=1, le=20),
    lat: float | None = Query(default=None),
    lon: float | None = Query(default=None),
    db: Session = Depends(get_db),
) -> list[StopSearchOut]:
    """Return top matching real Hyderabad GTFS stops with area and serving routes."""
    return search_hyderabad_stops(query=q, db=db, limit=limit, lat=lat, lon=lon)


@router.get("/routes/{route_id:path}/schedule", response_model=RouteScheduleOut)
def get_route_schedule_endpoint(route_id: str) -> RouteScheduleOut:
    """Return full ordered GTFS stops, path coordinates, and upcoming IST departures."""
    if not gtfs_graph_planner.is_loaded:
        gtfs_graph_planner.load_from_sqlite()
    sched = gtfs_graph_planner.get_route_schedule(route_id)
    if not sched:
        raise HTTPException(status_code=404, detail=f"Route '{route_id}' not found")
    return sched


@router.get("/plan", response_model=TripPlanOut)
def plan_trip(
    from_stop: str = Query(..., alias="from", min_length=1, max_length=120),
    to_stop: str = Query(..., alias="to", min_length=1, max_length=120),
    from_lat: float | None = Query(default=None),
    from_lon: float | None = Query(default=None),
    limit: int = Query(default=12, ge=1, le=30),
    db: Session = Depends(get_db),
) -> TripPlanOut:
    """Plan A -> B transit trips (direct, 1-transfer, 2-transfer) using cached GTFS graph."""
    buses = live_poller.get_active_buses()
    return plan_a_to_b_trip(
        from_query=from_stop,
        to_query=to_stop,
        buses=buses,
        db=db,
        limit=limit,
        from_lat=from_lat,
        from_lon=from_lon,
    )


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


@router.get("/buses/{bus_id:path}/stops", response_model=BusStopsTimelineOut)
def get_bus_stops(bus_id: str, db: Session = Depends(get_db)) -> BusStopsTimelineOut:
    """Return ordered stop timeline & real-time ETAs, preserving stops on signal_lost / ended."""
    bus = live_poller.get_bus(bus_id)
    if bus:
        realtime_preds = live_poller.get_realtime_stop_predictions(bus.tripId)
        return get_bus_stops_timeline(
            bus=bus,
            db=db,
            realtime_stop_times=realtime_preds,
        )

    last_known = live_poller.get_last_known_bus(bus_id)
    if last_known:
        ended_bus = last_known.model_copy(
            update={"lifecycleState": "trip_ended", "tripCompleted": True}
        )
        return get_bus_stops_timeline(bus=ended_bus, db=db, realtime_stop_times={})

    if not gtfs_graph_planner.is_loaded:
        gtfs_graph_planner.load_from_sqlite()
    sched = gtfs_graph_planner.get_route_schedule(bus_id)
    if sched and sched.stops:
        return BusStopsTimelineOut(
            busId=bus_id,
            routeNumber=sched.routeNumber,
            routeName=sched.routeName,
            tripId=None,
            source="gtfs_stop_times",
            status="trip_ended",
            statusMessage=(
                f"Trip ended at {sched.lastBusTime}"
                if sched.lastBusTime
                else "Trip completed"
            ),
            gpsAgeSeconds=None,
            isBusStopped=False,
            currentStopIndex=max(0, len(sched.stops) - 1),
            progressRatio=float(max(0, len(sched.stops) - 1)),
            mlPredictedDelayMins=0.0,
            stops=[
                {
                    "id": s.id,
                    "name": s.name,
                    "lat": s.lat,
                    "lng": s.lng,
                    "sequence": idx + 1,
                    "status": "passed",
                    "distanceKm": 0.0,
                    "etaMinutes": 0,
                }
                for idx, s in enumerate(sched.stops)
            ],
        )

    return BusStopsTimelineOut(
        busId=bus_id,
        routeNumber=bus_id,
        routeName=f"TGSRTC {bus_id}",
        tripId=None,
        source="synthesized",
        status="trip_ended",
        statusMessage="Stop list unavailable",
        gpsAgeSeconds=None,
        isBusStopped=False,
        currentStopIndex=0,
        progressRatio=0.0,
        mlPredictedDelayMins=0.0,
        stops=[],
    )


@router.get("/buses/{bus_id:path}", response_model=BusTelemetryOut)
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
