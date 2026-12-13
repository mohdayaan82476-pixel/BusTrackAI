import {
  ActiveFilterFunnel,
  AnalyticsOverview,
  BusStopsTimelineResponse,
  BusStopTimelineItem,
  BusTelemetry,
  CrowdReport,
  PollLogEntry,
  ReportIssueType,
  RetrainResult,
  RouteScheduleResponse,
  SearchSuggestionsResponse,
  ServiceType,
  StopSuggestion,
  TripPlanBusResult,
  TripPlanResponse,
  VoiceLanguage,
  VoiceQueryRequest,
  VoiceQueryResponse,
} from "@/types/transit";

export const DEFAULT_HYDERABAD_LAT = 17.385;
export const DEFAULT_HYDERABAD_LON = 78.4867;
export const DEFAULT_RADIUS_KM = 40;

function resolveApiBaseUrl(): string {
  const raw = (
    process.env.NEXT_PUBLIC_API_URL?.trim() ||
    process.env.NEXT_PUBLIC_API_BASE_URL?.trim() ||
    ""
  ).replace(/\/+$/, "");

  if (!raw) return "";

  // Ignore stale localhost:8000 / 127.0.0.1:8000 Python backend env values so
  // client requests hit same-origin Next.js /api/v1/* handlers.
  try {
    const parsed = new URL(raw);
    const isLoopback =
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "0.0.0.0";
    if (isLoopback && parsed.port === "8000") {
      return "";
    }
    if (
      typeof window !== "undefined" &&
      isLoopback &&
      window.location.hostname !== "localhost" &&
      window.location.hostname !== "127.0.0.1"
    ) {
      return "";
    }
  } catch {
    if (!raw.startsWith("/")) return "";
  }

  return raw;
}

export const API_BASE_URL = resolveApiBaseUrl();

export function normalizeTransitText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[.'’]/g, "")
    .replace(/[-_,]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function compactTransitText(text: string): string {
  return normalizeTransitText(text).replace(/[\s/]+/g, "");
}

export function matchesTransitQuery(targetText: string, rawQuery: string): boolean {
  const normQuery = normalizeTransitText(rawQuery);
  if (!normQuery) return true;
  const normTarget = normalizeTransitText(targetText);
  if (normTarget.includes(normQuery)) return true;
  const compQuery = compactTransitText(rawQuery);
  return compQuery.length >= 3 && compactTransitText(targetText).includes(compQuery);
}

function getWsUrl(): string {
  const wsBase = API_BASE_URL.replace(/^http:/i, "ws:").replace(
    /^https:/i,
    "wss:"
  );
  return `${wsBase.replace(/\/$/, "")}/ws/live-buses`;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 8000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      cache: "no-store",
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export interface TransitPipelineCounts {
  rawFeed: number;
  afterHyderabad: number;
  scheduledInService: number;
  movingGpsOnly: number;
  parked: number;
  unverified: number;
  outOfService: number;
  afterRadius: number;
  afterServiceType: number;
  finalResponse: number;
}

export interface BackendHealth {
  status: string;
  source: "live_tgsrtc" | "simulator";
  instance_id?: string;
  persistence_mode?: "shared_kv_redis" | "single_instance_memory";
  ping_history_size?: number;
  feed_fetch_status?: string;
  http_status?: number | null;
  trip_updates_http_status?: number | null;
  response_bytes?: number | null;
  feed_header_timestamp?: number | null;
  feed_header_timestamp_iso?: string | null;
  scheduled_in_service_buses?: number;
  moving_gps_only_buses?: number;
  parked_buses?: number;
  unverified_buses?: number;
  out_of_service_buses?: number;
  category_counts?: {
    scheduledInService: number;
    movingGpsOnly: number;
    parked: number;
    unverified: number;
    outOfService: number;
  };
  vehicle_count?: number;
  raw_vehicle_count?: number;
  hyderabad_vehicle_count?: number;
  fleet_median_ping_interval_sec?: number;
  feed_age_seconds?: number | null;
  last_poll_at: string | null;
  last_error?: string | null;
  stale?: boolean;
  egressBlocked?: boolean;
  gtfs_static_loaded?: boolean;
  gtfs_static_status?: "yes" | "no";
  funnel?: ActiveFilterFunnel | null;
  poll_logs?: PollLogEntry[];
}

const VALID_SEVERITIES = new Set(["on_time", "minor_delay", "heavy_delay"]);
const VALID_OCCUPANCIES = new Set(["Low", "Moderate", "Crowded"]);

/**
 * Validates raw JSON items against the BusTelemetry contract.
 * Logs exact field/type mismatches to console.error and normalizes recoverable
 * mismatches so valid vehicles still render instead of failing silently.
 */
export function validateBusTelemetryArray(raw: unknown): {
  buses: BusTelemetry[];
  mismatchCount: number;
  mismatches: string[];
} {
  if (!Array.isArray(raw)) {
    const msg = `Expected array for BusTelemetry[], received ${typeof raw}`;
    console.error("[SmartBus] BusTelemetry schema mismatch:", msg);
    return { buses: [], mismatchCount: 1, mismatches: [msg] };
  }

  const buses: BusTelemetry[] = [];
  const mismatches: string[] = [];

  for (let idx = 0; idx < raw.length; idx++) {
    const entry = raw[idx];
    if (!entry || typeof entry !== "object") {
      mismatches.push(`item[${idx}]: expected object, got ${typeof entry}`);
      continue;
    }

    const obj = entry as Record<string, unknown>;
    const itemIssues: string[] = [];

    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    if (!id) itemIssues.push(`id expected non-empty string, got ${typeof obj.id}`);

    const lat = typeof obj.lat === "number" ? obj.lat : Number(obj.lat);
    const lng = typeof obj.lng === "number" ? obj.lng : Number(obj.lng);
    if (typeof obj.lat !== "number" || !Number.isFinite(obj.lat)) {
      itemIssues.push(`lat expected finite number, got ${String(obj.lat)}`);
    }
    if (typeof obj.lng !== "number" || !Number.isFinite(obj.lng)) {
      itemIssues.push(`lng expected finite number, got ${String(obj.lng)}`);
    }

    const stringFields = [
      "routeNumber",
      "routeName",
      "origin",
      "destination",
      "corridor",
      "statusLabel",
      "nextStop",
      "vehiclePlate",
      "updatedAt",
    ] as const;
    for (const field of stringFields) {
      if (typeof obj[field] !== "string") {
        itemIssues.push(`${field} expected string, got ${typeof obj[field]}`);
      }
    }

    const numberFields = [
      "bearing",
      "speedKmh",
      "distanceKm",
      "delayMinutes",
      "pathProgress",
    ] as const;
    for (const field of numberFields) {
      if (typeof obj[field] !== "number" || !Number.isFinite(obj[field])) {
        itemIssues.push(`${field} expected finite number, got ${String(obj[field])}`);
      }
    }

    if (
      obj.etaMinutes !== null &&
      (typeof obj.etaMinutes !== "number" || !Number.isFinite(obj.etaMinutes))
    ) {
      itemIssues.push(
        `etaMinutes expected number | null, got ${String(obj.etaMinutes)}`
      );
    }

    if (typeof obj.severity !== "string" || !VALID_SEVERITIES.has(obj.severity)) {
      itemIssues.push(`severity unexpected value ${String(obj.severity)}`);
    }

    if (typeof obj.occupancy !== "string" || !VALID_OCCUPANCIES.has(obj.occupancy)) {
      itemIssues.push(`occupancy unexpected value ${String(obj.occupancy)}`);
    }

    if (!Array.isArray(obj.routePath)) {
      itemIssues.push(`routePath expected array, got ${typeof obj.routePath}`);
    }
    if (!Array.isArray(obj.stops)) {
      itemIssues.push(`stops expected array, got ${typeof obj.stops}`);
    }

    if (itemIssues.length > 0) {
      mismatches.push(
        `item[${idx}] (id=${id || "unknown"}): ${itemIssues.join("; ")}`
      );
    }

    if (!id || !Number.isFinite(lat) || !Number.isFinite(lng)) {
      continue;
    }

    const vehiclePlate =
      typeof obj.vehiclePlate === "string" && obj.vehiclePlate.trim()
        ? obj.vehiclePlate.trim()
        : id;
    const routeNumber =
      typeof obj.routeNumber === "string" && obj.routeNumber.trim()
        ? obj.routeNumber.trim()
        : vehiclePlate;
    const etaMinutes =
      obj.etaMinutes === null
        ? null
        : typeof obj.etaMinutes === "number" && Number.isFinite(obj.etaMinutes)
          ? obj.etaMinutes
          : null;

    buses.push({
      ...(obj as unknown as BusTelemetry),
      id,
      lat,
      lng,
      routeNumber,
      routeName:
        typeof obj.routeName === "string" && obj.routeName.trim()
          ? obj.routeName
          : `Bus ${routeNumber}`,
      origin: typeof obj.origin === "string" ? obj.origin : "Hyderabad",
      destination:
        typeof obj.destination === "string" ? obj.destination : "Hyderabad",
      corridor: typeof obj.corridor === "string" ? obj.corridor : "TGSRTC Live",
      bearing:
        typeof obj.bearing === "number" && Number.isFinite(obj.bearing)
          ? obj.bearing
          : 0,
      speedKmh:
        typeof obj.speedKmh === "number" && Number.isFinite(obj.speedKmh)
          ? obj.speedKmh
          : 0,
      distanceKm:
        typeof obj.distanceKm === "number" && Number.isFinite(obj.distanceKm)
          ? obj.distanceKm
          : 0,
      etaMinutes,
      delayMinutes:
        typeof obj.delayMinutes === "number" && Number.isFinite(obj.delayMinutes)
          ? obj.delayMinutes
          : 0,
      statusLabel:
        typeof obj.statusLabel === "string" ? obj.statusLabel : "On Time",
      severity: VALID_SEVERITIES.has(String(obj.severity))
        ? (obj.severity as BusTelemetry["severity"])
        : "on_time",
      nextStop: typeof obj.nextStop === "string" ? obj.nextStop : "",
      occupancy: VALID_OCCUPANCIES.has(String(obj.occupancy))
        ? (obj.occupancy as BusTelemetry["occupancy"])
        : "Moderate",
      vehiclePlate,
      routePath: Array.isArray(obj.routePath)
        ? (obj.routePath as BusTelemetry["routePath"])
        : [],
      stops: Array.isArray(obj.stops) ? (obj.stops as BusTelemetry["stops"]) : [],
      pathProgress:
        typeof obj.pathProgress === "number" && Number.isFinite(obj.pathProgress)
          ? obj.pathProgress
          : 0,
      updatedAt:
        typeof obj.updatedAt === "string"
          ? obj.updatedAt
          : new Date().toISOString(),
    });
  }

  if (mismatches.length > 0) {
    console.error(
      `[SmartBus] BusTelemetry schema mismatch (${mismatches.length} issue(s)):`,
      mismatches.slice(0, 10)
    );
  }

  return { buses, mismatchCount: mismatches.length, mismatches };
}

function parsePipelineCountsHeader(
  rawHeader: string | null
): TransitPipelineCounts | null {
  if (!rawHeader) return null;
  try {
    const parsed = JSON.parse(rawHeader) as Partial<TransitPipelineCounts>;
    if (
      typeof parsed.rawFeed === "number" &&
      typeof parsed.finalResponse === "number"
    ) {
      return {
        rawFeed: parsed.rawFeed,
        afterHyderabad: parsed.afterHyderabad ?? 0,
        scheduledInService: parsed.scheduledInService ?? 0,
        movingGpsOnly: parsed.movingGpsOnly ?? 0,
        parked: parsed.parked ?? 0,
        unverified: parsed.unverified ?? 0,
        outOfService: parsed.outOfService ?? 0,
        afterRadius: parsed.afterRadius ?? 0,
        afterServiceType: parsed.afterServiceType ?? 0,
        finalResponse: parsed.finalResponse,
      };
    }
  } catch {
    // Ignore malformed header
  }
  return null;
}

export async function fetchHealth(): Promise<BackendHealth | null> {
  try {
    const res = await fetchWithTimeout(`${API_BASE_URL}/api/v1/health`, {}, 10000);
    if (res.ok) return (await res.json()) as BackendHealth;
  } catch {
    // Backend offline
  }
  return null;
}

export async function fetchNearbyBuses(
  lat = DEFAULT_HYDERABAD_LAT,
  lon = DEFAULT_HYDERABAD_LON,
  radiusKm = DEFAULT_RADIUS_KM,
  serviceType?: ServiceType,
  includeOutOfService = false,
  includeUnverified = false
): Promise<{
  buses: BusTelemetry[];
  fromBackend: boolean;
  stale?: boolean;
  errorReason?: string | null;
  httpStatus?: number | null;
  pipelineCounts?: TransitPipelineCounts | null;
}> {
  const safeLat =
    typeof lat === "number" && Number.isFinite(lat) && (lat !== 0 || lon !== 0)
      ? lat
      : DEFAULT_HYDERABAD_LAT;
  const safeLon =
    typeof lon === "number" && Number.isFinite(lon) && (lat !== 0 || lon !== 0)
      ? lon
      : DEFAULT_HYDERABAD_LON;
  const safeRadiusKm =
    typeof radiusKm === "number" && Number.isFinite(radiusKm) && radiusKm > 0
      ? radiusKm
      : DEFAULT_RADIUS_KM;

  try {
    const params = new URLSearchParams({
      lat: String(safeLat),
      lon: String(safeLon),
      radius_km: String(safeRadiusKm),
    });
    if (serviceType) {
      params.set("service_type", serviceType);
    }
    if (includeOutOfService) {
      params.set("include_out_of_service", "true");
    }
    if (includeUnverified) {
      params.set("include_unverified", "true");
    }
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/api/v1/buses/nearby?${params.toString()}`,
      {},
      20000
    );
    const pipelineCounts = parsePipelineCountsHeader(
      res.headers.get("X-Transit-Pipeline-Counts")
    );

    if (res.ok) {
      let data: unknown;
      try {
        data = await res.json();
      } catch (parseErr: unknown) {
        const reason =
          parseErr instanceof Error ? `Parse error: ${parseErr.message}` : "Parse error";
        console.error("[SmartBus] /api/v1/buses/nearby JSON parse failed:", parseErr);
        return {
          buses: [],
          fromBackend: false,
          errorReason: reason,
          httpStatus: res.status,
          pipelineCounts,
        };
      }
      if (Array.isArray(data)) {
        const validated = validateBusTelemetryArray(data);
        return {
          buses: validated.buses,
          fromBackend: true,
          stale: res.headers.get("X-Transit-Stale") === "true",
          errorReason: null,
          httpStatus: res.status,
          pipelineCounts,
        };
      }
      console.error(
        "[SmartBus] /api/v1/buses/nearby returned non-array payload:",
        data
      );
      return {
        buses: [],
        fromBackend: false,
        errorReason: "Parse error: expected bus array",
        httpStatus: res.status,
        pipelineCounts,
      };
    }

    let detail: string | null = null;
    try {
      const errBody = (await res.json()) as { detail?: string; error?: string };
      detail = errBody?.detail?.trim() || errBody?.error?.trim() || null;
    } catch {
      // Non-JSON error body
    }
    const reason = detail || `Feed returned ${res.status}`;
    console.error("[SmartBus] /api/v1/buses/nearby HTTP error:", res.status, reason);
    return {
      buses: [],
      fromBackend: false,
      errorReason: reason,
      httpStatus: res.status,
      pipelineCounts,
    };
  } catch (err: unknown) {
    const isAbort =
      err instanceof Error &&
      (err.name === "AbortError" || err.message.toLowerCase().includes("aborted"));
    const errorReason = isAbort
      ? "Timed out after 20s"
      : err instanceof SyntaxError
        ? `Parse error: ${err.message}`
        : err instanceof Error && err.message
          ? err.message
          : "Network error";
    console.error("[SmartBus] /api/v1/buses/nearby fetch failed:", err);
    return {
      buses: [],
      fromBackend: false,
      errorReason,
      httpStatus: null,
      pipelineCounts: null,
    };
  }
}

export async function fetchBusDetails(
  busId: string
): Promise<BusTelemetry | null> {
  try {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/api/v1/buses/${encodeURIComponent(busId)}`
    );
    if (res.ok) {
      return (await res.json()) as BusTelemetry;
    }
  } catch {
    // Backend offline or timed out
  }

  return null;
}

export async function fetchBusDetailsWithOutcome(busId: string): Promise<
  | { kind: "telemetry"; bus: BusTelemetry }
  | { kind: "missing" }
  | { kind: "error" }
> {
  try {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/api/v1/buses/${encodeURIComponent(busId)}`,
      {},
      8000
    );
    if (res.ok) {
      const bus = (await res.json()) as BusTelemetry;
      return { kind: "telemetry", bus };
    }
    if (res.status === 404) {
      return { kind: "missing" };
    }
    return { kind: "error" };
  } catch {
    return { kind: "error" };
  }
}

export async function fetchNearbyStops(
  lat = DEFAULT_HYDERABAD_LAT,
  lon = DEFAULT_HYDERABAD_LON,
  radiusM = 500,
  limit = 6
): Promise<StopSuggestion[]> {
  try {
    const params = new URLSearchParams({
      lat: String(lat),
      lon: String(lon),
      radius_m: String(radiusM),
      limit: String(limit),
    });
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/api/v1/stops/nearby?${params.toString()}`,
      {},
      5000
    );
    if (res.ok) {
      return (await res.json()) as StopSuggestion[];
    }
  } catch {
    // Offline fallback
  }
  return [];
}

export async function fetchRouteSchedule(
  routeIdOrNumber: string
): Promise<RouteScheduleResponse | null> {
  try {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/api/v1/routes/${encodeURIComponent(routeIdOrNumber)}/schedule`,
      {},
      6000
    );
    if (res.ok) {
      return (await res.json()) as RouteScheduleResponse;
    }
  } catch {
    // Offline
  }
  return null;
}

export async function submitCrowdReport(payload: {
  busId: string;
  routeNumber: string;
  issueType: ReportIssueType;
  comment?: string;
  lat?: number;
  lng?: number;
}): Promise<CrowdReport> {
  try {
    const res = await fetchWithTimeout(`${API_BASE_URL}/api/v1/reports`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      return (await res.json()) as CrowdReport;
    }
  } catch {
    // Fallback cleanly when backend is offline
  }

  return {
    id: `rep-${Date.now()}`,
    busId: payload.busId,
    routeNumber: payload.routeNumber,
    issueType: payload.issueType,
    comment: payload.comment,
    lat: payload.lat,
    lng: payload.lng,
    createdAt: new Date().toISOString(),
  };
}

export async function fetchCrowdReports(busId?: string): Promise<CrowdReport[]> {
  try {
    const url = busId
      ? `${API_BASE_URL}/api/v1/reports/${encodeURIComponent(busId)}`
      : `${API_BASE_URL}/api/v1/reports`;
    const res = await fetchWithTimeout(url);
    if (res.ok) {
      return (await res.json()) as CrowdReport[];
    }
  } catch {
    // Fallback cleanly when backend is offline
  }

  return busId
    ? []
    : [];
}

function buildOfflineVoiceResponse(
  query: string,
  language: VoiceLanguage,
  currentBuses: BusTelemetry[]
): VoiceQueryResponse {
  const q = query.toLowerCase().trim();
  const matched =
    currentBuses.find(
      (b) =>
        q.includes(b.routeNumber.toLowerCase()) ||
        q.includes(b.destination.toLowerCase()) ||
        q.includes(b.origin.toLowerCase()) ||
        b.stops.some((s) => q.includes(s.name.toLowerCase()))
    ) ?? currentBuses[0];

  if (!matched) {
    const emptyMsg =
      language === "TE"
        ? "ప్రస్తుతం ఈ ప్రాంతంలో లైవ్ TGSRTC బస్సులు నడవడం లేదు."
        : language === "HI"
          ? "इस समय इस क्षेत्र में कोई लाइव TGSRTC बस उपलब्ध नहीं है।"
          : "No verified live TGSRTC buses are currently running in this area.";
    return {
      response: emptyMsg,
      language,
      intent: "no_live_buses",
      matchedBus: null,
    };
  }

  const eta = matched.etaMinutes;
  const dist = matched.distanceKm;
  const response =
    eta === null
      ? language === "TE"
        ? `బస్సు ${matched.routeNumber} ${dist} కి.మీ దూరంలో ఉంది. సమయం అందుబాటులో లేదు.`
        : language === "HI"
          ? `बस ${matched.routeNumber} ${dist} किमी दूर है। ETA उपलब्ध नहीं है।`
          : `Bus ${matched.routeNumber} is ${dist} km away. ETA is currently unavailable.`
      : language === "TE"
        ? `తదుపరి బస్సు (${matched.routeNumber}) ${eta} నిమిషాల్లో వస్తుంది. ఇది ${dist} కి.మీ దూరంలో ఉంది.`
        : language === "HI"
          ? `अगली बस (${matched.routeNumber}) ${eta} मिनट में पहुंचेगी। यह ${dist} किमी दूर है।`
          : `The next verified bus (${matched.routeNumber}) arrives in ${eta} mins (${dist} km away).`;
  return {
    response,
    language,
    intent: "next_bus_eta",
    matchedBus: matched,
  };
}

export async function queryVoiceAssistant(
  req: VoiceQueryRequest,
  currentBuses: BusTelemetry[] = []
): Promise<VoiceQueryResponse> {
  try {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/api/v1/voice/query`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: req.query,
          language: req.language,
          lat: req.lat,
          lng: req.lng,
        }),
      },
      6000
    );
    if (res.ok) {
      return (await res.json()) as VoiceQueryResponse;
    }
  } catch {
    // Use currently verified live buses if voice endpoint unreachable
  }

  return buildOfflineVoiceResponse(req.query, req.language, currentBuses);
}

export async function searchTransit(
  query: string,
  fallbackBuses: BusTelemetry[] = []
): Promise<SearchSuggestionsResponse> {
  const trimmed = query.trim();
  if (!trimmed) {
    return {
      buses: [],
      stops: [],
      liveBuses: [],
      scheduledRoutes: [],
      serviceStatus: "live",
    };
  }

  try {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/api/v1/buses/search?q=${encodeURIComponent(trimmed)}&limit=8`,
      {},
      6500
    );
    if (res.ok) {
      return (await res.json()) as SearchSuggestionsResponse;
    }
  } catch {
    // Fallback cleanly to normalized local search across active buses & stops
  }

  const matchedBuses = fallbackBuses
    .filter(
      (b) =>
        matchesTransitQuery(b.routeNumber, trimmed) ||
        matchesTransitQuery(b.routeName, trimmed) ||
        matchesTransitQuery(b.origin, trimmed) ||
        matchesTransitQuery(b.destination, trimmed) ||
        matchesTransitQuery(b.nextStop, trimmed) ||
        b.stops.some((s) => matchesTransitQuery(s.name, trimmed))
    )
    .slice(0, 8);

  const stopMap = new Map<string, StopSuggestion>();
  for (const bus of fallbackBuses) {
    for (const s of bus.stops) {
      if (matchesTransitQuery(s.name, trimmed) && !stopMap.has(s.name)) {
        stopMap.set(s.name, { id: s.id, name: s.name, lat: s.lat, lng: s.lng });
      }
    }
  }

  const stops = Array.from(stopMap.values()).slice(0, 8);
  const serviceStatus =
    matchedBuses.length > 0 ? "live" : "no_live_bus_now";
  const statusMessage =
    matchedBuses.length > 0
      ? null
      : "No live GPS buses right now — check morning/peak hours or nearby stops";

  return {
    buses: matchedBuses,
    stops,
    liveBuses: matchedBuses,
    scheduledRoutes: [],
    serviceStatus,
    statusMessage,
    nextBusLabel: statusMessage,
  };
}

export async function fetchAnalyticsOverview(
  fallbackBuses: BusTelemetry[] = []
): Promise<AnalyticsOverview> {
  try {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/api/v1/analytics/overview`,
      {},
      6000
    );
    if (res.ok) {
      return (await res.json()) as AnalyticsOverview;
    }
  } catch {
    // Fallback cleanly if backend is offline
  }

  const total = fallbackBuses.length || 1;
  const avgSpeed = Number(
    (
      fallbackBuses.reduce((acc, b) => acc + b.speedKmh, 0) / total
    ).toFixed(1)
  );
  const onTimeCount = fallbackBuses.filter(
    (b) => b.severity === "on_time"
  ).length;
  const onTimePct = Number(((onTimeCount / total) * 100).toFixed(1));

  return {
    active_buses: fallbackBuses.length,
    avg_speed_kmh: avgSpeed,
    on_time_pct: onTimePct,
    delayed_pct: Number((100 - onTimePct).toFixed(1)),
    total_logged_snapshots: 0,
    model_mae: 0.55,
    model_r2: 0.94,
    model_version: "hgb-v1",
    hourly_trend: Array.from({ length: 24 }, (_, h) => {
      const peak = (h >= 8 && h <= 11) || (h >= 17 && h <= 21);
      return {
        hour: h,
        label: `${String(h).padStart(2, "0")}:00`,
        avg_speed_kmh: peak ? 18.2 : h <= 5 ? 34.0 : 26.2,
        predicted_delay_mins: peak ? 8.4 : h <= 5 ? 0.5 : 2.1,
        is_peak: peak,
      };
    }),
    top_delayed_routes: fallbackBuses.slice(0, 5).map((b) => ({
      busId: b.id,
      routeNumber: b.routeNumber,
      routeName: b.routeName,
      predictedDelayMins: b.mlPredictedDelayMins ?? b.delayMinutes,
      avgSpeedKmh: b.speedKmh,
      congestionLevel: b.congestionLevel ?? "Moderate",
    })),
    top_fastest_corridors: [...fallbackBuses]
      .sort((a, b) => b.speedKmh - a.speedKmh)
      .slice(0, 5)
      .map((b) => ({
        busId: b.id,
        routeNumber: b.routeNumber,
        routeName: b.routeName,
        speedKmh: b.speedKmh,
        predictedDelayMins: b.mlPredictedDelayMins ?? b.delayMinutes,
      })),
  };
}

export async function retrainDelayModel(): Promise<RetrainResult | null> {
  try {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/api/v1/ml/retrain`,
      { method: "POST" },
      15000
    );
    if (res.ok) {
      return (await res.json()) as RetrainResult;
    }
  } catch {
    // Backend offline
  }
  return null;
}

function approxKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const r = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export async function fetchBusStopsTimeline(
  busId: string,
  fallbackBus?: BusTelemetry
): Promise<BusStopsTimelineResponse | null> {
  try {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/api/v1/buses/${encodeURIComponent(busId)}/stops`,
      {},
      6000
    );
    if (res.ok) {
      return (await res.json()) as BusStopsTimelineResponse;
    }
  } catch {
    // Fallback cleanly to local bus stops synthesis
  }

  if (!fallbackBus) {
    return {
      busId,
      routeNumber: busId,
      routeName: `TGSRTC ${busId}`,
      source: "synthesized",
      status: "trip_ended",
      statusMessage: "Trip Ended / Bus No Longer Broadcasting Live GPS",
      gpsAgeSeconds: null,
      isBusStopped: false,
      currentStopIndex: 0,
      progressRatio: 0,
      mlPredictedDelayMins: 0,
      stops: [],
    };
  }

  const stops = fallbackBus.stops;
  if (stops.length === 0) {
    return {
      busId: fallbackBus.id,
      routeNumber: fallbackBus.routeNumber,
      routeName: fallbackBus.routeName,
      source: "synthesized",
      currentStopIndex: 0,
      progressRatio: 0,
      mlPredictedDelayMins: fallbackBus.mlPredictedDelayMins ?? fallbackBus.delayMinutes,
      stops: [],
    };
  }

  const distances = stops.map((s) =>
    approxKm(fallbackBus.lat, fallbackBus.lng, s.lat, s.lng)
  );
  const currentIdx = distances.reduce(
    (best, d, i) => (d < distances[best] ? i : best),
    0
  );
  const isOutOfService =
    Boolean(fallbackBus.isOutOfService) ||
    fallbackBus.serviceStatus === "not_in_service";
  const isParked =
    Boolean(fallbackBus.isParked) || fallbackBus.serviceStatus === "parked";
  const hasRealSpeed = !isOutOfService && !isParked && fallbackBus.speedKmh >= 2;

  const items: BusStopTimelineItem[] = stops.map((s, idx) => {
    const dist = idx < currentIdx ? 0 : Number(distances[idx].toFixed(2));
    const eta: number | null = !hasRealSpeed
      ? null
      : idx < currentIdx
        ? 0
        : typeof s.etaMinutes === "number"
          ? s.etaMinutes
          : dist <= 0.08
            ? 0
            : Math.max(1, Math.round(((dist * 1.22) / fallbackBus.speedKmh) * 60));
    return {
      id: s.id,
      name: s.name,
      lat: s.lat,
      lng: s.lng,
      sequence: idx + 1,
      status:
        idx < currentIdx ? "passed" : idx === currentIdx ? "current" : "upcoming",
      distanceKm: dist,
      etaMinutes: eta,
    };
  });

  return {
    busId: fallbackBus.id,
    routeNumber: fallbackBus.routeNumber,
    routeName: fallbackBus.routeName,
    source: "synthesized",
    status: isOutOfService ? "not_in_service" : isParked ? "parked" : "live",
    serviceStatus: fallbackBus.serviceStatus,
    tripMatchMethod: fallbackBus.tripMatchMethod,
    isParked,
    isOutOfService,
    currentStopIndex: currentIdx,
    progressRatio: currentIdx,
    mlPredictedDelayMins: isOutOfService ? 0 : (fallbackBus.actualDelayMins ?? 0),
    actualDelayMins: isOutOfService ? null : (fallbackBus.actualDelayMins ?? null),
    stops: items,
  };
}

export async function searchPlannerStops(
  query: string,
  fallbackBuses: BusTelemetry[] = []
): Promise<StopSuggestion[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  try {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/api/v1/stops/search?q=${encodeURIComponent(trimmed)}&limit=8`
    );
    if (res.ok) {
      return (await res.json()) as StopSuggestion[];
    }
  } catch {
    // Fallback cleanly to stops inside active buses
  }

  const seen = new Map<string, StopSuggestion>();
  for (const bus of fallbackBuses) {
    for (const st of bus.stops) {
      if (matchesTransitQuery(st.name, trimmed) && !seen.has(st.name)) {
        seen.set(st.name, { id: st.id, name: st.name, lat: st.lat, lng: st.lng });
      }
    }
  }
  return Array.from(seen.values()).slice(0, 8);
}

export async function planAtoBTrip(
  fromQuery: string,
  toQuery: string,
  fallbackBuses: BusTelemetry[] = [],
  fromLat?: number,
  fromLon?: number
): Promise<TripPlanResponse> {
  const fromClean = fromQuery.trim();
  const toClean = toQuery.trim();
  if (!fromClean || !toClean) {
    return { fromQuery: fromClean, toQuery: toClean, results: [] };
  }

  try {
    const params = new URLSearchParams({
      from: fromClean,
      to: toClean,
    });
    if (typeof fromLat === "number" && typeof fromLon === "number") {
      params.set("from_lat", String(fromLat));
      params.set("from_lon", String(fromLon));
    }
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/api/v1/plan?${params.toString()}`,
      {},
      8000
    );
    if (res.ok) {
      return (await res.json()) as TripPlanResponse;
    }
  } catch {
    // Local fallback below
  }

  const results: TripPlanBusResult[] = [];

  for (const bus of fallbackBuses) {
    const oIdx = bus.stops.findIndex((s) => matchesTransitQuery(s.name, fromClean));
    const dIdx = bus.stops.findIndex(
      (s, i) => i > oIdx && matchesTransitQuery(s.name, toClean)
    );
    if (oIdx >= 0 && dIdx > oIdx) {
      const oStop = bus.stops[oIdx];
      const dStop = bus.stops[dIdx];
      const distOrig = approxKm(bus.lat, bus.lng, oStop.lat, oStop.lng);
      const distTrip = approxKm(oStop.lat, oStop.lng, dStop.lat, dStop.lng) * 1.25;
      const spd = bus.speedKmh >= 10 ? bus.speedKmh : 22;
      results.push({
        busId: bus.id,
        routeNumber: bus.routeNumber,
        routeShortName: bus.routeNumber,
        routeName: bus.routeName,
        currentStop: bus.nextStop,
        originStopName: oStop.name,
        destinationStopName: dStop.name,
        etaToOriginMins: Math.max(1, Math.round((distOrig / spd) * 60)),
        estimatedTripMins: Math.max(4, Math.round((distTrip / spd) * 60)),
        mlPredictedDelayMins: bus.mlPredictedDelayMins ?? bus.delayMinutes,
        congestionLevel: bus.congestionLevel ?? "Moderate",
        speedKmh: bus.speedKmh,
        motionState: bus.motionState ?? "moving",
        severity: bus.severity,
        matchSource: "corridor_match",
      });
    }
  }

  results.sort((a, b) => a.etaToOriginMins - b.etaToOriginMins);
  return {
    fromQuery: fromClean,
    toQuery: toClean,
    results,
    directBuses: results,
    liveBuses: results,
    transferOptions: [],
  };
}

/**
 * Subscribe to live WebSocket bus updates from FastAPI (`WS /ws/live-buses`).
 * Calls `onFallback` if WebSocket cannot connect so local simulation seamlessly takes over.
 */
export function subscribeLiveBuses(
  onBuses: (buses: BusTelemetry[], source: "live_tgsrtc" | "simulator") => void,
  onConnectionChange: (connected: boolean) => void
): () => void {
  if (
    typeof window === "undefined" ||
    typeof WebSocket === "undefined" ||
    !API_BASE_URL
  ) {
    onConnectionChange(false);
    return () => {};
  }

  let closed = false;
  let ws: WebSocket | null = null;

  try {
    ws = new WebSocket(getWsUrl());

    ws.onopen = () => {
      if (!closed) onConnectionChange(true);
    };

    ws.onmessage = (event) => {
      if (closed) return;
      try {
        const msg = JSON.parse(event.data) as {
          type?: string;
          source?: "live_tgsrtc" | "simulator";
          buses?: BusTelemetry[];
        };
        if (
          msg.type === "live_buses" &&
          Array.isArray(msg.buses)
        ) {
          onBuses(msg.buses, msg.source ?? "live_tgsrtc");
        }
      } catch {
        // Ignore malformed WS frame
      }
    };

    ws.onerror = () => {
      if (!closed) onConnectionChange(false);
    };

    ws.onclose = () => {
      if (!closed) onConnectionChange(false);
    };
  } catch {
    onConnectionChange(false);
  }

  return () => {
    closed = true;
    try {
      ws?.close();
    } catch {
      // Ignore close error
    }
  };
}
