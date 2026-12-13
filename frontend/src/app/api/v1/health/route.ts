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

  const lastError = feedRes.ok ? meta.lastError : feedRes.error;
  const egressBlocked = feedRes.ok ? meta.egressBlocked : feedRes.egressBlocked;

  return NextResponse.json(
    {
      status,
      source: "live_tgsrtc",
      instance_id: meta.instanceId,
      persistence_mode: meta.persistenceMode,
      ping_history_size: meta.pingHistorySize,
      feed_fetch_status: meta.feedFetchStatus,
      http_status: meta.httpStatus,
      trip_updates_http_status: meta.tripUpdatesHttpStatus,
      response_bytes: meta.responseBytes,
      feed_header_timestamp: meta.feedHeaderTimestamp,
      feed_header_timestamp_iso: meta.feedHeaderTimestampIso,
      scheduled_in_service_buses: meta.categoryCounts.scheduledInService,
      moving_gps_only_buses: meta.categoryCounts.movingGpsOnly,
      parked_buses: meta.categoryCounts.parked,
      unverified_buses: meta.categoryCounts.unverified,
      out_of_service_buses: meta.categoryCounts.outOfService,
      category_counts: meta.categoryCounts,
      vehicle_count: meta.vehicleCount,
      raw_vehicle_count: meta.rawVehicleCount,
      hyderabad_vehicle_count: meta.hyderabadVehicleCount,
      fleet_median_ping_interval_sec: meta.fleetMedianPingIntervalSec,
      feed_age_seconds: meta.feedAgeSeconds,
      last_poll_at: meta.lastPollAt,
      last_error: lastError,
      stale: feedRes.ok ? feedRes.snapshot.stale : false,
      egressBlocked,
      gtfs_static_loaded: gtfsStats.loaded,
      gtfs_static_status: gtfsStats.loaded ? "yes" : "no",
      gtfs_static_error: gtfsStats.lastError,
      gtfs_routes_loaded: gtfsStats.routesCount,
      gtfs_stops_loaded: gtfsStats.hyderabadStopsCount,
      vehicle_positions_url: meta.vehiclePositionsUrl,
      trip_updates_url: meta.tripUpdatesUrl,
      funnel: meta.funnel,
      poll_logs: meta.pollLogs,
    },
    {
      status: feedRes.ok ? 200 : 503,
      headers: {
        "Cache-Control": "no-store, max-age=0",
      },
    }
  );
}
