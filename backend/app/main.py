from contextlib import asynccontextmanager
import logging
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.routes import router as api_router
from app.api.ws import ws_router
from app.config import settings
from app.database import init_db
from app.services.gtfs_graph_planner import gtfs_graph_planner
from app.services.live_poller import live_poller
from app.services.ml_predictor import ml_predictor

logging.basicConfig(level=logging.INFO)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """Initialize SQLite tables, load ML model + GTFS graph, and run GTFS-RT poller."""
    init_db()
    ml_predictor.ensure_loaded()
    gtfs_graph_planner.load_from_sqlite()
    await live_poller.start()
    try:
        yield
    finally:
        await live_poller.stop()


app = FastAPI(
    title=settings.app_name,
    version="1.0.0",
    description="Real-time Hyderabad TGSRTC bus tracking, ETA prediction, and voice transit API.",
    lifespan=lifespan,
)

ALLOWED_ORIGINS = list(
    dict.fromkeys(
        [
            "http://localhost:3000",
            "http://localhost:3001",
            "http://127.0.0.1:3000",
            "http://127.0.0.1:3001",
            *settings.cors_origin_list,
        ]
    )
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(api_router)
app.include_router(ws_router)


@app.get("/")
def root() -> dict[str, str]:
    return {
        "service": settings.app_name,
        "docs": "/docs",
        "health": "/api/v1/health",
    }
