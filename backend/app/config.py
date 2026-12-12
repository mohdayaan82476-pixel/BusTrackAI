from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Application settings loaded from environment variables / .env."""

    app_name: str = "SmartBus AI"
    database_url: str = "sqlite:///./smartbus.db"
    tgsrtc_vehicle_positions_url: str = (
        "https://maps.reclaim.city/tgsrtc/rt/vehicle_positions.pb"
    )
    tgsrtc_trip_updates_url: str = (
        "https://maps.reclaim.city/tgsrtc/rt/trip_updates.pb"
    )
    tgsrtc_gtfs_zip_url: str = "https://maps.reclaim.city/gtfs/tgsrtc.zip"
    mock_mode: str = "false"  # false | true (strict real-time by default)
    allow_simulator_fallback: bool = False
    gemini_api_key: str = ""
    tomtom_api_key: str = ""
    poll_interval_seconds: int = 15
    cache_ttl_seconds: int = 60
    log_interval_seconds: int = 60
    ws_broadcast_interval_seconds: int = 3
    cors_origins: str = (
        "http://localhost:3000,http://localhost:3001,http://localhost:3002,http://127.0.0.1:3000"
    )

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]


settings = Settings()

