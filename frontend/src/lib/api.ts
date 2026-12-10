import {
  AnalyticsOverview,
  BusTelemetry,
  CrowdReport,
  ReportIssueType,
  RetrainResult,
  SearchSuggestionsResponse,
  StopSuggestion,
  VoiceQueryRequest,
  VoiceQueryResponse,
} from "@/types/transit";
import {
  INITIAL_BUSES,
  INITIAL_REPORTS,
  resolveMockVoiceQuery,
} from "./mockTransitData";

export const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_URL?.trim() ||
  process.env.NEXT_PUBLIC_API_BASE_URL?.trim() ||
  "http://localhost:8000";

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
  timeoutMs = 4000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export interface BackendHealth {
  status: string;
  source: "live_tgsrtc" | "simulator";
  active_buses: number;
  last_poll_at: string | null;
}

export async function fetchHealth(): Promise<BackendHealth | null> {
  try {
    const res = await fetchWithTimeout(`${API_BASE_URL}/api/v1/health`);
    if (res.ok) return (await res.json()) as BackendHealth;
  } catch {
    // Backend offline
  }
  return null;
}

export async function fetchNearbyBuses(
  lat = 17.4375,
  lon = 78.4483,
  radiusKm = 8
): Promise<{ buses: BusTelemetry[]; fromBackend: boolean }> {
  try {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/api/v1/buses/nearby?lat=${lat}&lon=${lon}&radius_km=${radiusKm}`
    );
    if (res.ok) {
      const data = (await res.json()) as BusTelemetry[];
      if (Array.isArray(data) && data.length > 0) {
        return { buses: data, fromBackend: true };
      }
    }
  } catch {
    // Fallback cleanly to local mock data when backend is offline
  }
  return { buses: INITIAL_BUSES, fromBackend: false };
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
    // Fallback cleanly to local mock data
  }

  return (
    INITIAL_BUSES.find(
      (b) =>
        b.id.toLowerCase() === busId.toLowerCase() ||
        b.routeNumber.toLowerCase() === busId.toLowerCase()
    ) ?? null
  );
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
    ? INITIAL_REPORTS.filter((r) => r.busId === busId)
    : INITIAL_REPORTS;
}

export async function queryVoiceAssistant(
  req: VoiceQueryRequest,
  currentBuses: BusTelemetry[] = INITIAL_BUSES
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
    // Fallback cleanly to local multilingual intent matcher
  }

  return resolveMockVoiceQuery(req.query, req.language, currentBuses);
}

export async function searchTransit(
  query: string,
  fallbackBuses: BusTelemetry[] = INITIAL_BUSES
): Promise<SearchSuggestionsResponse> {
  const trimmed = query.trim();
  if (!trimmed) return { buses: [], stops: [] };

  try {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/api/v1/search?q=${encodeURIComponent(trimmed)}&limit=5`
    );
    if (res.ok) {
      return (await res.json()) as SearchSuggestionsResponse;
    }
  } catch {
    // Fallback cleanly to local search across active buses & stops
  }

  const needle = trimmed.toLowerCase();
  const matchedBuses = fallbackBuses
    .filter(
      (b) =>
        b.routeNumber.toLowerCase().includes(needle) ||
        b.routeName.toLowerCase().includes(needle) ||
        b.origin.toLowerCase().includes(needle) ||
        b.destination.toLowerCase().includes(needle) ||
        b.nextStop.toLowerCase().includes(needle) ||
        b.stops.some((s) => s.name.toLowerCase().includes(needle))
    )
    .slice(0, 5);

  const stopMap = new Map<string, StopSuggestion>();
  for (const bus of fallbackBuses) {
    for (const s of bus.stops) {
      if (s.name.toLowerCase().includes(needle) && !stopMap.has(s.name)) {
        stopMap.set(s.name, { id: s.id, name: s.name, lat: s.lat, lng: s.lng });
      }
    }
  }

  return {
    buses: matchedBuses,
    stops: Array.from(stopMap.values()).slice(0, 5),
  };
}

export async function fetchAnalyticsOverview(
  fallbackBuses: BusTelemetry[] = INITIAL_BUSES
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

/**
 * Subscribe to live WebSocket bus updates from FastAPI (`WS /ws/live-buses`).
 * Calls `onFallback` if WebSocket cannot connect so local simulation seamlessly takes over.
 */
export function subscribeLiveBuses(
  onBuses: (buses: BusTelemetry[], source: "live_tgsrtc" | "simulator") => void,
  onConnectionChange: (connected: boolean) => void
): () => void {
  if (typeof window === "undefined" || typeof WebSocket === "undefined") {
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
          Array.isArray(msg.buses) &&
          msg.buses.length > 0
        ) {
          onBuses(msg.buses, msg.source ?? "simulator");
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
