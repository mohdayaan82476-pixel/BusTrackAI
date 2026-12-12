import { BusTelemetry, CrowdReport, LatLng } from "@/types/transit";

export const HYDERABAD_CENTER: LatLng = { lat: 17.385, lng: 78.4867 };

// Strict real-time mode: fake local bus lists are disabled.
export const INITIAL_BUSES: BusTelemetry[] = [];
export const INITIAL_REPORTS: CrowdReport[] = [];
