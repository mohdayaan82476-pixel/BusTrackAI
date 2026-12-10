import asyncio
from datetime import datetime, timezone
from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from app.config import settings
from app.services.live_poller import live_poller

ws_router = APIRouter()


@ws_router.websocket("/ws/live-buses")
async def websocket_live_buses(websocket: WebSocket) -> None:
    """Broadcast live Hyderabad bus updates every 3-5 seconds."""
    await websocket.accept()
    try:
        while True:
            live_poller.get_active_buses(advance_sim_for_ws=True)
            nearby = live_poller.get_nearby_buses(radius_km=15.0, limit=20)
            payload = {
                "type": "live_buses",
                "source": live_poller.source,
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "buses": [b.model_dump() for b in nearby],
            }
            await websocket.send_json(payload)
            await asyncio.sleep(float(settings.ws_broadcast_interval_seconds))
    except (WebSocketDisconnect, Exception):
        pass
