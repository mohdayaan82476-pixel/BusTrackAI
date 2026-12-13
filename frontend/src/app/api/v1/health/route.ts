import { NextResponse } from "next/server";
import {
  getLiveFeedHealthMeta,
  getLiveTransitSnapshot,
} from "@/lib/server/gtfsRealtime";
import { getGtfsStaticStats } from "@/lib/server/gtfsStatic";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function sanitizeClientError(
  raw: string | null | undefined,
  fallback: string
): string | null {
  if (!raw) return null;
  if (
    /\/[a-z0-9._-]+\/[a-z0-9._-]+/i.test(raw) ||
    /[A-Za-z]:\\/.test(raw) ||
    /\bpid-\d+/i.test(raw) ||
    /\b(?:ENOENT|EACCES|ECONNREFUSED|ENOTFOUND|TypeError|ReferenceError|SyntaxError)\b/.test(
      raw
    )
  ) {
    return fallback;
  }
  return raw;
}

export async function GET() {
  try {
    // Ensure at least one live poll has been attempted so health reflects real upstream state
    const feedRes = await getLiveTransitSnapshot();
    const meta = getLiveFeedHealthMeta();
    const gtfsStats = getGtfsStaticStats();

    const status = feedRes.ok
      ? feedRes.snapshot.stale
        ? "degraded"
        : "ok"
      : "error";

    const rawLastError = feedRes.ok ? meta.lastError : feedRes.error;
    const lastError = sanitizeClientError(
      rawLastError,
      "Live transit feed temporarily unavailable"
    );
    const gtfsStaticError = sanitizeClientError(
      gtfsStats.lastError,
      "Static GTFS data unavailable"
    );
    const egressBlocked = feedRes.ok ? meta.egressBlocked : feedRes.egressBlocked;
    const safePollLogs = meta.pollLogs.map((log) => ({
      ...log,
      rejectionReason: sanitizeClientError(
        log.rejectionReason,
        "Live transit feed temporarily unavailable"
      ),
      vehiclePositions: {
        ...log.vehiclePositions,
        error:
          sanitizeClientError(
            log.vehiclePositions.error,
            "Vehicle feed temporarily unavailable"
          ) ?? undefined,
      },
      tripUpdates: {
        ...log.tripUpdates,
        error: sanitizeClientError(
          log.tripUpdates.error,
          "Trip updates temporarily unavailable"
        ),
      },
    }));

    const mem = process.memoryUsage();
    const memoryRssMb = Math.round(mem.rss / 1_048_576);
    const memoryHeapUsedMb = Math.round(mem.heapUsed / 1_048_576);

    return NextResponse.json(
      {
        status,
        source: "live_tgsrtc",
        instance_id: meta.instanceId,
        persistence_mode: meta.persistenceMode,
        ping_history_size: meta.pingHistorySize,
        cold_start_ms: meta.coldStartMs,
        memory_rss_mb: memoryRssMb,
        memory_heap_used_mb: memoryHeapUsedMb,
        feed_fetch_status: meta.feedFetchStatus,
        http_status: meta.httpStatus,
        trip_updates_http_status: meta.tripUpdatesHttpStatus,
        response_bytes: meta.responseBytes,
        feed_header_timestamp: meta.feedHeaderTimestamp,
        feed_header_timestamp_iso: meta.feedHeaderTimestampIso,
        scheduled_in_service_buses: meta.categoryCounts.scheduledInService,
        moving_gps_only_buses: meta.categoryCounts.movingGpsOnly,
        parked_buses: meta.categoryCounts.parked,
        unknown_identity_buses: meta.categoryCounts.unknownIdentity,
        unverified_buses: meta.categoryCounts.unverified,
        out_of_service_buses: meta.categoryCounts.outOfService,
        hysteresis_retained_buses: meta.hysteresisRetainedCount,
        direction_switched_buses: meta.funnel?.directionSwitchedCount ?? 0,
        direction_suppressed_buses: meta.funnel?.directionSuppressedCount ?? 0,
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
        gtfs_static_error: gtfsStaticError,
        gtfs_static_load_ms: gtfsStats.staticLoadMs,
        gtfs_loaded_shards: gtfsStats.loadedRouteShards,
        gtfs_total_shards: gtfsStats.totalRouteShards,
        gtfs_built_at: gtfsStats.builtAt,
        gtfs_routes_loaded: gtfsStats.routesCount,
        gtfs_stops_loaded: gtfsStats.stopsCount,
        gtfs_hyderabad_stops_loaded: gtfsStats.hyderabadStopsCount,
        gtfs_shapes_loaded: gtfsStats.shapesCount,
        gtfs_skipped_invalid_shapes: gtfsStats.skippedInvalidShapes,
        gtfs_route_directions_loaded: gtfsStats.routeDirectionsCount,
        vehicle_positions_url: meta.vehiclePositionsUrl,
        trip_updates_url: meta.tripUpdatesUrl,
        funnel: meta.funnel,
        poll_logs: safePollLogs,
      },
      {
        status: feedRes.ok ? 200 : 503,
        headers: {
          "Cache-Control": "no-store, max-age=0",
        },
      }
    );
  } catch (err) {
    console.error(
      "[API /v1/health] Unhandled error:",
      err instanceof Error ? err.message : String(err)
    );
    return NextResponse.json(
      { status: "error", last_error: "Service health check temporarily unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }
}
