import { NextResponse } from "next/server";
import {
  getLiveFeedHealthMeta,
  getLiveTransitSnapshot,
} from "@/lib/server/gtfsRealtime";
import { getGtfsStaticStats } from "@/lib/server/gtfsStatic";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  // Ensure at least one live poll has been attempted so health reflects real upstream state
  const feedRes = await getLiveTransitSnapshot();
  const meta = getLiveFeedHealthMeta();
  const gtfsStats = getGtfsStaticStats();

  const status = feedRes.ok
    ? feedRes.snapshot.stale
      ? "degraded"
      : "ok"
    : "error";

  return NextResponse.json(
    {
      status,
      source: "live_tgsrtc",
      active_buses: meta.vehicleCount,
      vehicle_count: meta.vehicleCount,
      raw_vehicle_count: meta.rawVehicleCount,
      feed_age_seconds: meta.feedAgeSeconds,
      last_poll_at: meta.lastPollAt,
      last_error: feedRes.ok ? meta.lastError : feedRes.error,
      stale: feedRes.ok ? feedRes.snapshot.stale : false,
      gtfs_static_loaded: gtfsStats.loaded,
      gtfs_routes_loaded: gtfsStats.routesCount,
      gtfs_stops_loaded: gtfsStats.hyderabadStopsCount,
    },
    {
      status: feedRes.ok ? 200 : 503,
      headers: {
        "Cache-Control": "no-store, max-age=0",
      },
    }
  );
}
