export type BusStatusSeverity = "on_time" | "minor_delay" | "heavy_delay";

export type BusMotionState = "moving" | "slow_traffic" | "stopped" | "arrived";

export type BusLifecycleState = "live" | "signal_lost" | "trip_ended";

export type BusServiceStatus =
  | "live"
  | "signal_lost"
  | "parked"
  | "not_in_service";

export type BusVerificationCategory =
  | "scheduled_in_service"
  | "moving_gps_only"
  | "parked"
  | "unknown_identity"
  | "unverified"
  | "out_of_service";

export type TripMatchType =
  | "exact_trip_id"
  | "exact_trip_id_start_time"
  | "unmatched";

export type BusDirectionStatus = "normal" | "switched" | "suppressed";

export interface VehiclePingSample {
  tsUnix: number;
  lat: number;
  lng: number;
  speedKmh: number;
  /** Unix ms when our server first observed this ping timestamp. */
  serverSeenAtMs?: number;
}

export interface PingLatencyRecord {
  pingTsMs: number;
  serverSeenAtMs: number | null;
  clientReceivedAtMs: number | null;
  mapDrawnAtMs: number | null;
  feedToServerSec: number | null;
  serverToClientSec: number | null;
  clientToMapSec: number | null;
  totalSec: number | null;
}

export interface RawFeedEntitySnapshot {
  vehicleId: string | null;
  vehicleLabel: string | null;
  licensePlate: string | null;
  tripId: string | null;
  routeId: string | null;
  startTime: string | null;
  startDate: string | null;
  latitude: number | null;
  longitude: number | null;
  bearing: number | null;
  speedMps: number | null;
  speedKmh: number | null;
  timestampUnix: number | null;
  timestampIST: string | null;
  displayedName: string;
  displayedNameSource: string;
  plateDisplay: string;
  plateSource: "vehicle.license_plate" | "vehicle.label" | "none";
}

export interface UnknownIdentitySample {
  vehicleId: string | null;
  vehicleLabel: string | null;
  licensePlate: string | null;
  tripId: string | null;
  routeId: string | null;
  startTime: string | null;
  startDate: string | null;
  lat: number;
  lng: number;
  speedMps: number | null;
  speedKmh: number;
  timestampUnix: number | null;
  timestampIST: string | null;
}

export interface BusDiagnostics {
  vehicleId: string;
  tripId: string | null;
  routeId: string | null;
  startDate: string | null;
  startTime: string | null;
  tripMatchMethod: TripMatchType;
  matchedTripFirstStopTime: string | null;
  matchedTripLastStopTime: string | null;
  matchedTripFirstStopIST: string | null;
  matchedTripLastStopIST: string | null;
  scheduledEndUnix: number | null;
  routeLastTripEndUnix: number | null;
  rawDelayMins: number | null;
  plausibilityReason: string | null;
  lastPings: VehiclePingSample[];
  displacementMeters10m: number | null;
  routeProgressMeters10m: number | null;
  zeroSpeedStreak: number;
  busMedianPingIntervalSec: number | null;
  fleetMedianPingIntervalSec: number;
  liveThresholdSec: number;
  rawFeedEntity?: RawFeedEntitySnapshot;
}

export type ServiceType = "pushpak" | "express" | "ordinary";

export type ServiceFilterChip = "city" | "pushpak" | "intercity";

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
  serviceType?: ServiceType;
  isNightService?: boolean;
  distanceKm: number;
  etaMinutes: number | null;
  delayMinutes: number;
  statusLabel: string;
  severity: BusStatusSeverity;
  nextStop: string;
  /** Nearest static GTFS stop ONLY when within 300 m of the vehicle's last GPS position; otherwise null. */
  nearestStopName?: string | null;
  nearestStopDistanceM?: number | null;
  occupancy: "Low" | "Moderate" | "Crowded";
  vehiclePlate: string;
  routePath: LatLng[];
  stops: BusStop[];
  /** Fractional index along routePath for smooth client-side simulation */
  pathProgress: number;
  updatedAt: string;
  gpsUpdatedAt?: number | null;
  gpsAgeSeconds?: number | null;
  scheduledStartIST?: string | null;
  scheduledEndIST?: string | null;
  hasTripUpdate?: boolean;
  tripId?: string | null;
  routeId?: string | null;
  directionId?: 0 | 1 | null;
  shapeId?: string | null;
  /** True when the bus has a validated GTFS route shape (kept even in slim nearby summaries). */
  hasShape?: boolean;
  /** Direction validation outcome for matched trips: normal, switched to sibling shape, or projection suppressed. */
  directionStatus?: BusDirectionStatus;
  /** When true, projection/snapping/next-stop/ETA/trail-projection are suppressed across all views. */
  projectionSuppressed?: boolean;
  serverTimestampMs?: number | null;
  /** Unix ms when the server first saw this vehicle's latest GPS ping timestamp. */
  serverFirstSeenPingMs?: number | null;
  lifecycleState?: BusLifecycleState;
  serviceStatus?: BusServiceStatus;
  statusNote?: string | null;
  tripMatchMethod?: TripMatchType;
  isOutOfService?: boolean;
  isParked?: boolean;
  pingTimestampsSec?: number[];
  fleetMedianPingIntervalSec?: number;
  busMedianPingIntervalSec?: number | null;
  liveThresholdSec?: number;
  missedPollCount?: number;
  scheduleUnavailable?: boolean;
  verificationCategory?: BusVerificationCategory;
  inStationaryCluster?: boolean;
  nearbyStationaryCount?: number;
  displacement10mMeters?: number | null;
  pingSpan10mSec?: number | null;
  activeReason?: string | null;
  diagnostics?: BusDiagnostics;
  displayedName?: string;
  displayedNameSource?: string;
  plateDisplay?: string;
  plateSource?: "vehicle.license_plate" | "vehicle.label" | "none";
  tripCompleted?: boolean;
  actualDelayMins?: number | null;
  mlPredictedDelayMins?: number;
  congestionLevel?: "Low" | "Moderate" | "High";
  mlConfidence?: number;
  stale?: boolean;
}

export interface BusCategoryCounts {
  scheduledInService: number;
  movingGpsOnly: number;
  parked: number;
  unknownIdentity: number;
  unverified: number;
  outOfService: number;
}

export interface GpsOnlyBreakdownBuckets {
  total: number;
  pingAge: {
    under2m: number;
    twoTo5m: number;
    fiveTo10m: number;
    tenTo15m: number;
    over15m: number;
  };
  speedKmh: {
    zero: number;
    oneTo5: number;
    fiveTo20: number;
    over20: number;
  };
  displacement10m: {
    under50m: number;
    fiftyTo100m: number;
    hundredTo300m: number;
    over300m: number;
  };
  inStationaryCluster: number;
}

export interface GpsOnlyBreakdownReport {
  movingOnly: GpsOnlyBreakdownBuckets;
  allGpsOnly: GpsOnlyBreakdownBuckets;
}

export interface GpsOnlySampleBus {
  vehicleId: string;
  pingAgeSec: number | null;
  speedKmh: number;
  displacement10mMeters: number | null;
  span10mSec: number | null;
  inStationaryCluster: boolean;
  nearbyStationaryCount: number;
  category: BusVerificationCategory;
  reason: string;
}

export interface FailedBusSample {
  vehicleId: string;
  lastPingAgeSec: number | null;
  speedKmh: number;
  tripId: string | null;
  failingReason: string;
}

export interface ActiveFilterFunnel {
  rawFeed: number;
  afterHyderabad: number;
  afterActive: number;
  hysteresisRetained: number;
  directionSwitchedCount: number;
  directionSuppressedCount: number;
  categoryCounts: BusCategoryCounts;
  noTripIdInVp: number;
  tripIdMissingInTu: number;
  noStaticTripMatch: number;
  pingOlderThanThreshold: number;
  neverMovedOrDepot: number;
  inStationaryClusterCount: number;
  outOfServiceEnded: number;
  gpsOnlyBreakdown: GpsOnlyBreakdownReport;
  gpsOnlySamples: GpsOnlySampleBus[];
  unknownIdentitySamples: UnknownIdentitySample[];
  failedSamples: FailedBusSample[];
}

export interface PollFeedFetchResult {
  httpStatus: number | null;
  bytes: number | null;
  entityCount: number;
  durationMs: number;
  fromCache: boolean;
  error?: string | null;
}

export interface PollLogEntry {
  pollSeq: number;
  timestampIso: string;
  timestampIST: string;
  instanceId: string;
  pingHistorySize: number;
  accepted: boolean;
  rejectionReason: string | null;
  staleServed: boolean;
  vehiclePositions: PollFeedFetchResult;
  tripUpdates: PollFeedFetchResult;
  funnel: {
    rawFeed: number;
    afterHyderabad: number;
    scheduledInService: number;
    movingGpsOnly: number;
    parked: number;
    unknownIdentity: number;
    unverified: number;
    outOfService: number;
    hysteresisRetained: number;
    finalAfterHysteresis: number;
  };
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
  area?: string | null;
  routes?: string[];
  distanceKm?: number | null;
}

export type ServiceStatusType =
  | "live"
  | "transfer_available"
  | "no_live_bus_now"
  | "service_ended_today";

export interface ScheduledRouteInfo {
  routeId?: string | null;
  routeNumber: string;
  routeName: string;
  origin: string;
  destination: string;
  stopName?: string | null;
  serviceStatus: "no_live_bus_now" | "service_ended_today";
  statusMessage: string;
  nextBusLabel: string;
  nextDepartureTime?: string | null;
  firstBusTime?: string | null;
  lastBusTime?: string | null;
  firstBusTomorrow?: string | null;
  totalDailyTrips: number;
}

export interface SearchSuggestionsResponse {
  buses: BusTelemetry[];
  stops: StopSuggestion[];
  liveBuses?: BusTelemetry[];
  scheduledRoutes?: ScheduledRouteInfo[];
  serviceStatus?: ServiceStatusType;
  statusMessage?: string | null;
  nextBusLabel?: string | null;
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

export type StopTimelineStatus = "passed" | "current" | "upcoming";

export interface BusStopTimelineItem {
  id: string;
  name: string;
  lat: number;
  lng: number;
  sequence: number;
  status: StopTimelineStatus;
  distanceKm: number;
  etaMinutes: number | null;
  scheduledTime?: string | null;
  predictedArrivalTime?: string | null;
  isRealtimePrediction?: boolean;
}

export interface BusStopsTimelineResponse {
  busId: string;
  routeNumber: string;
  routeName: string;
  tripId?: string | null;
  source: "gtfs_stop_times" | "trip_updates" | "synthesized";
  status?: "live" | "stopped" | "parked" | "signal_lost" | "trip_ended" | "not_in_service";
  serviceStatus?: BusServiceStatus;
  tripMatchMethod?: TripMatchType;
  statusMessage?: string | null;
  gpsAgeSeconds?: number | null;
  isBusStopped?: boolean;
  isParked?: boolean;
  isOutOfService?: boolean;
  currentStopIndex: number;
  progressRatio: number;
  mlPredictedDelayMins: number;
  actualDelayMins?: number | null;
  stops: BusStopTimelineItem[];
  stale?: boolean;
}

export interface TripPlanBusResult {
  busId: string;
  routeNumber: string;
  routeShortName?: string | null;
  routeName: string;
  currentStop?: string | null;
  originStopName: string;
  destinationStopName: string;
  etaToOriginMins: number;
  estimatedTripMins: number;
  mlPredictedDelayMins: number;
  congestionLevel: "Low" | "Moderate" | "High";
  speedKmh: number;
  motionState: BusMotionState;
  severity: BusStatusSeverity;
  matchSource: "gtfs_sequence" | "corridor_match";
}

export interface TransferConnection {
  transferHub: string;
  transferHubLat: number;
  transferHubLng: number;
  leg1: TripPlanBusResult;
  leg2: TripPlanBusResult;
  etaToOriginMins: number;
  transferWaitMins: number;
  totalTripMins: number;
  mlPredictedDelayMins: number;
}

export interface JourneyLeg {
  legIndex: number;
  routeId: string;
  routeNumber: string;
  routeName: string;
  busId?: string | null;
  source: "live" | "scheduled";
  boardStopId: string;
  boardStopName: string;
  boardLat: number;
  boardLng: number;
  alightStopId: string;
  alightStopName: string;
  alightLat: number;
  alightLng: number;
  stopCount: number;
  boardTimeIST: string;
  arriveTimeIST: string;
  waitMins: number;
  rideMins: number;
  walkBeforeMins: number;
  walkAfterMins: number;
  path: LatLng[];
  stops: BusStop[];
}

export interface JourneyOption {
  id: string;
  transfers: number;
  totalMins: number;
  waitMins: number;
  rideMins: number;
  transferWaitMins: number;
  walkMins: number;
  summaryLabel: string;
  legs: JourneyLeg[];
}

export interface RouteScheduleResponse {
  routeId: string;
  routeNumber: string;
  routeName: string;
  origin: string;
  destination: string;
  stops: BusStop[];
  path: LatLng[];
  upcomingDeparturesIST: string[];
  firstBusTime?: string | null;
  lastBusTime?: string | null;
  status: "scheduled";
}

export interface TripPlanResponse {
  fromQuery: string;
  toQuery: string;
  resolvedFrom?: string | null;
  resolvedTo?: string | null;
  wasAutoCorrected?: boolean;
  originStop?: StopSuggestion | null;
  destinationStop?: StopSuggestion | null;
  results: TripPlanBusResult[];
  directBuses?: TripPlanBusResult[];
  liveBuses?: TripPlanBusResult[];
  transferOptions?: TransferConnection[];
  journeys?: JourneyOption[];
  suggestedStops?: StopSuggestion[];
  scheduledRoutes?: ScheduledRouteInfo[];
  serviceStatus?: ServiceStatusType;
  statusMessage?: string | null;
  nextBusLabel?: string | null;
}
