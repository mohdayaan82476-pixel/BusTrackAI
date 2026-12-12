from datetime import datetime, timezone
from sqlalchemy import DateTime, Float, Index, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


class GtfsRoute(Base):
    """Static GTFS route metadata from tgsrtc.zip (routes.txt)."""

    __tablename__ = "gtfs_routes"

    route_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    route_short_name: Mapped[str] = mapped_column(String(64), index=True, nullable=False)
    route_long_name: Mapped[str] = mapped_column(String(256), nullable=False)
    origin: Mapped[str] = mapped_column(String(128), default="Hyderabad", nullable=False)
    destination: Mapped[str] = mapped_column(String(128), default="Hyderabad", nullable=False)


class GtfsStop(Base):
    """Static GTFS stop coordinates from tgsrtc.zip (stops.txt)."""

    __tablename__ = "gtfs_stops"

    stop_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    stop_name: Mapped[str] = mapped_column(String(160), index=True, nullable=False)
    lat: Mapped[float] = mapped_column(Float, nullable=False)
    lon: Mapped[float] = mapped_column(Float, nullable=False)


class GtfsTrip(Base):
    """Static GTFS trip-to-route mapping from tgsrtc.zip (trips.txt)."""

    __tablename__ = "gtfs_trips"

    trip_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    route_id: Mapped[str] = mapped_column(String(64), index=True, nullable=False)
    shape_id: Mapped[str | None] = mapped_column(String(64), index=True, nullable=True)
    trip_short_name: Mapped[str | None] = mapped_column(String(256), nullable=True)


class GtfsStopTime(Base):
    """Static GTFS ordered stop sequence per trip from tgsrtc.zip (stop_times.txt)."""

    __tablename__ = "stop_times"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    trip_id: Mapped[str] = mapped_column(String(64), index=True, nullable=False)
    stop_id: Mapped[str] = mapped_column(String(64), index=True, nullable=False)
    stop_sequence: Mapped[int] = mapped_column(Integer, nullable=False)
    arrival_time: Mapped[str | None] = mapped_column(String(16), nullable=True)
    departure_time: Mapped[str | None] = mapped_column(String(16), nullable=True)
    shape_dist_traveled: Mapped[float | None] = mapped_column(Float, nullable=True)

    __table_args__ = (
        Index("ix_stop_times_trip_seq", "trip_id", "stop_sequence"),
        Index("ix_stop_times_stop_trip", "stop_id", "trip_id", "stop_sequence"),
    )


class GtfsShapePoint(Base):
    """Static GTFS route geometry points from tgsrtc.zip (shapes.txt)."""

    __tablename__ = "gtfs_shapes"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    shape_id: Mapped[str] = mapped_column(String(64), index=True, nullable=False)
    seq: Mapped[int] = mapped_column(Integer, nullable=False)
    lat: Mapped[float] = mapped_column(Float, nullable=False)
    lon: Mapped[float] = mapped_column(Float, nullable=False)
    cum_dist_km: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)

    __table_args__ = (Index("ix_gtfs_shapes_id_seq", "shape_id", "seq"),)


class VehicleLog(Base):
    """Historical snapshot of active buses for Phase 2 ML delay prediction."""

    __tablename__ = "vehicle_logs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    bus_id: Mapped[str] = mapped_column(String(64), index=True, nullable=False)
    route_id: Mapped[str] = mapped_column(String(64), index=True, nullable=False)
    lat: Mapped[float] = mapped_column(Float, nullable=False)
    lon: Mapped[float] = mapped_column(Float, nullable=False)
    speed_kmh: Mapped[float] = mapped_column(Float, nullable=False)
    timestamp: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, index=True, nullable=False
    )


class BusReport(Base):
    """Crowdsourced bus health & delay reports."""

    __tablename__ = "bus_reports"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    bus_id: Mapped[str] = mapped_column(String(64), index=True, nullable=False)
    route_number: Mapped[str] = mapped_column(String(64), nullable=False)
    issue_type: Mapped[str] = mapped_column(String(32), index=True, nullable=False)
    comment: Mapped[str | None] = mapped_column(Text, nullable=True)
    lat: Mapped[float | None] = mapped_column(Float, nullable=True)
    lon: Mapped[float | None] = mapped_column(Float, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, index=True, nullable=False
    )

