export type BusStatusSeverity = "on_time" | "minor_delay" | "heavy_delay";

export type BusMotionState = "moving" | "slow_traffic" | "stopped" | "arrived";

export type VoiceLanguage = "EN" | "TE" | "HI";

export type ReportIssueType =
  | "overcrowded"
  | "breakdown"
  | "ac_issue"
  | "delay";

export interface LatLng {
  lat: number;
  lng: number;
}

export interface BusStop {
  id: string;
  name: string;
  lat: number;
  lng: number;
  etaMinutes?: number;
}

export interface BusTelemetry {
  id: string;
  routeNumber: string;
  routeName: string;
  origin: string;
  destination: string;
  corridor: string;
  lat: number;
  lng: number;
  bearing: number;
  speedKmh: number;
  motionState?: BusMotionState;
  distanceKm: number;
  etaMinutes: number;
  delayMinutes: number;
  statusLabel: string;
  severity: BusStatusSeverity;
  nextStop: string;
  occupancy: "Low" | "Moderate" | "Crowded";
  vehiclePlate: string;
  routePath: LatLng[];
  stops: BusStop[];
  /** Fractional index along routePath for smooth client-side simulation */
  pathProgress: number;
  updatedAt: string;
  mlPredictedDelayMins?: number;
  congestionLevel?: "Low" | "Moderate" | "High";
  mlConfidence?: number;
}

export interface RouteSummary {
  routeNumber: string;
  busId: string;
  title: string;
  origin: string;
  destination: string;
  corridor: string;
  frequencyMins: number;
  activeBuses: number;
  nextEtaMinutes: number;
  severity: BusStatusSeverity;
  statusLabel: string;
  majorStops: string[];
}

export interface CrowdReport {
  id: string;
  busId: string;
  routeNumber: string;
  issueType: ReportIssueType;
  comment?: string;
  lat?: number;
  lng?: number;
  createdAt: string;
}

export interface VoiceQueryRequest {
  query: string;
  language: VoiceLanguage;
  lat?: number;
  lng?: number;
}

export interface VoiceQueryResponse {
  response: string;
  language: VoiceLanguage;
  intent: string;
  matchedBus: BusTelemetry | null;
}

export interface VoiceChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  timestamp: string;
  matchedBus?: BusTelemetry | null;
}

export interface AppSettings {
  liveUpdatesEnabled: boolean;
  voiceAudioReply: boolean;
  alertThresholdMins: 5 | 10 | 15;
  defaultLanguage: VoiceLanguage;
  compactMarkers: boolean;
}

export interface StopSuggestion {
  id: string;
  name: string;
  lat: number;
  lng: number;
}

export interface SearchSuggestionsResponse {
  buses: BusTelemetry[];
  stops: StopSuggestion[];
}

export interface HourlyTrendPoint {
  hour: number;
  label: string;
  avg_speed_kmh: number;
  predicted_delay_mins: number;
  is_peak: boolean;
}

export interface RouteCongestionOut {
  busId: string;
  routeNumber: string;
  routeName: string;
  predictedDelayMins: number;
  avgSpeedKmh: number;
  congestionLevel: "Low" | "Moderate" | "High";
}

export interface FastCorridorOut {
  busId: string;
  routeNumber: string;
  routeName: string;
  speedKmh: number;
  predictedDelayMins: number;
}

export interface AnalyticsOverview {
  active_buses: number;
  avg_speed_kmh: number;
  on_time_pct: number;
  delayed_pct: number;
  total_logged_snapshots: number;
  model_mae: number;
  model_r2: number;
  model_version: string;
  hourly_trend: HourlyTrendPoint[];
  top_delayed_routes: RouteCongestionOut[];
  top_fastest_corridors: FastCorridorOut[];
}

export interface RetrainResult {
  status: string;
  sample_count: number;
  real_log_count: number;
  mae: number;
  r2: number;
  model_version: string;
  trained_at: string;
}
