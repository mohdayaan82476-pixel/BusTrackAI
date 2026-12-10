import {
  BusTelemetry,
  CrowdReport,
  LatLng,
  RouteSummary,
  VoiceLanguage,
  VoiceQueryResponse,
} from "@/types/transit";

export const HYDERABAD_CENTER: LatLng = { lat: 17.385, lng: 78.4867 };

export const INITIAL_BUSES: BusTelemetry[] = [
  {
    id: "218",
    routeNumber: "218",
    routeName: "Secunderabad → Gachibowli",
    origin: "Secunderabad",
    destination: "Gachibowli",
    corridor: "TGSRTC Metro Express",
    lat: 17.4418,
    lng: 78.4562,
    bearing: 252,
    speedKmh: 36,
    distanceKm: 1.2,
    etaMinutes: 3,
    delayMinutes: 0,
    statusLabel: "On Time",
    severity: "on_time",
    nextStop: "Ameerpet Metro",
    occupancy: "Moderate",
    vehiclePlate: "TS 09 Z 4128",
    pathProgress: 2.35,
    updatedAt: new Date().toISOString(),
    routePath: [
      { lat: 17.4399, lng: 78.5011 }, // Secunderabad
      { lat: 17.4426, lng: 78.4857 }, // Paradise
      { lat: 17.4447, lng: 78.4664 }, // Begumpet
      { lat: 17.4375, lng: 78.4483 }, // Ameerpet
      { lat: 17.4294, lng: 78.4148 }, // Jubilee Hills Checkpost
      { lat: 17.4483, lng: 78.3915 }, // Madhapur
      { lat: 17.4435, lng: 78.3772 }, // HITECH City
      { lat: 17.4401, lng: 78.3489 }, // Gachibowli
    ],
    stops: [
      { id: "218-1", name: "Secunderabad Station", lat: 17.4399, lng: 78.5011 },
      { id: "218-2", name: "Paradise Circle", lat: 17.4426, lng: 78.4857 },
      { id: "218-3", name: "Begumpet", lat: 17.4447, lng: 78.4664 },
      { id: "218-4", name: "Ameerpet Metro", lat: 17.4375, lng: 78.4483, etaMinutes: 3 },
      { id: "218-5", name: "Jubilee Hills Checkpost", lat: 17.4294, lng: 78.4148, etaMinutes: 11 },
      { id: "218-6", name: "Madhapur", lat: 17.4483, lng: 78.3915, etaMinutes: 18 },
      { id: "218-7", name: "HITECH City", lat: 17.4435, lng: 78.3772, etaMinutes: 23 },
      { id: "218-8", name: "Gachibowli", lat: 17.4401, lng: 78.3489, etaMinutes: 31 },
    ],
  },
  {
    id: "5A",
    routeNumber: "5A",
    routeName: "Ameerpet → KPHB",
    origin: "Ameerpet",
    destination: "KPHB / Karimnagar Exp",
    corridor: "TGSRTC Live Corridor",
    lat: 17.4865,
    lng: 78.3958,
    bearing: 318,
    speedKmh: 42,
    distanceKm: 0.8,
    etaMinutes: 5,
    delayMinutes: 10,
    statusLabel: "10 mins late",
    severity: "minor_delay",
    nextStop: "JNTU College",
    occupancy: "Crowded",
    vehiclePlate: "TS 08 UB 7742",
    pathProgress: 5.45,
    updatedAt: new Date().toISOString(),
    routePath: [
      { lat: 17.4375, lng: 78.4483 }, // Ameerpet
      { lat: 17.4436, lng: 78.4419 }, // SR Nagar
      { lat: 17.4539, lng: 78.4316 }, // Erragadda
      { lat: 17.4658, lng: 78.4225 }, // Bharat Nagar
      { lat: 17.4743, lng: 78.4139 }, // Moosapet
      { lat: 17.4849, lng: 78.4018 }, // Kukatpally
      { lat: 17.4914, lng: 78.3905 }, // JNTU College
      { lat: 17.4948, lng: 78.3821 }, // KPHB Colony
      { lat: 17.4981, lng: 78.3585 }, // Miyapur / Karimnagar Exp Hwy
    ],
    stops: [
      { id: "5A-1", name: "Ameerpet", lat: 17.4375, lng: 78.4483 },
      { id: "5A-2", name: "SR Nagar", lat: 17.4436, lng: 78.4419 },
      { id: "5A-3", name: "Erragadda", lat: 17.4539, lng: 78.4316 },
      { id: "5A-4", name: "Bharat Nagar", lat: 17.4658, lng: 78.4225 },
      { id: "5A-5", name: "Moosapet", lat: 17.4743, lng: 78.4139 },
      { id: "5A-6", name: "Kukatpally", lat: 17.4849, lng: 78.4018 },
      { id: "5A-7", name: "JNTU College", lat: 17.4914, lng: 78.3905, etaMinutes: 5 },
      { id: "5A-8", name: "KPHB Colony", lat: 17.4948, lng: 78.3821, etaMinutes: 9 },
      { id: "5A-9", name: "Miyapur X Roads", lat: 17.4981, lng: 78.3585, etaMinutes: 16 },
    ],
  },
  {
    id: "45",
    routeNumber: "45",
    routeName: "Charminar → Mehdipatnam",
    origin: "Charminar",
    destination: "Mehdipatnam",
    corridor: "Old City Express",
    lat: 17.3728,
    lng: 78.4648,
    bearing: 294,
    speedKmh: 19,
    distanceKm: 4.1,
    etaMinutes: 15,
    delayMinutes: 18,
    statusLabel: "Delayed",
    severity: "heavy_delay",
    nextStop: "Lakdikapul",
    occupancy: "Crowded",
    vehiclePlate: "TS 11 Z 1904",
    pathProgress: 2.2,
    updatedAt: new Date().toISOString(),
    routePath: [
      { lat: 17.3616, lng: 78.4747 }, // Charminar
      { lat: 17.3746, lng: 78.4785 }, // Afzalgunj
      { lat: 17.3911, lng: 78.4666 }, // Nampally
      { lat: 17.4039, lng: 78.4586 }, // Lakdikapul
      { lat: 17.4008, lng: 78.4508 }, // Masab Tank
      { lat: 17.3958, lng: 78.4312 }, // Mehdipatnam
    ],
    stops: [
      { id: "45-1", name: "Charminar", lat: 17.3616, lng: 78.4747 },
      { id: "45-2", name: "Afzalgunj", lat: 17.3746, lng: 78.4785 },
      { id: "45-3", name: "Nampally", lat: 17.3911, lng: 78.4666 },
      { id: "45-4", name: "Lakdikapul", lat: 17.4039, lng: 78.4586, etaMinutes: 15 },
      { id: "45-5", name: "Masab Tank", lat: 17.4008, lng: 78.4508, etaMinutes: 20 },
      { id: "45-6", name: "Mehdipatnam", lat: 17.3958, lng: 78.4312, etaMinutes: 28 },
    ],
  },
  {
    id: "10H",
    routeNumber: "10H",
    routeName: "Secunderabad → Kondapur",
    origin: "Secunderabad",
    destination: "Kondapur",
    corridor: "IT Corridor Express",
    lat: 17.4342,
    lng: 78.4271,
    bearing: 265,
    speedKmh: 38,
    distanceKm: 1.9,
    etaMinutes: 6,
    delayMinutes: 0,
    statusLabel: "On Time",
    severity: "on_time",
    nextStop: "Jubilee Hills Rd 36",
    occupancy: "Moderate",
    vehiclePlate: "TS 09 UA 6621",
    pathProgress: 3.1,
    updatedAt: new Date().toISOString(),
    routePath: [
      { lat: 17.4399, lng: 78.5011 }, // Secunderabad
      { lat: 17.4426, lng: 78.4857 }, // Paradise
      { lat: 17.4447, lng: 78.4664 }, // Begumpet
      { lat: 17.4352, lng: 78.4358 }, // Punjagutta
      { lat: 17.4294, lng: 78.4148 }, // Jubilee Hills
      { lat: 17.4435, lng: 78.3772 }, // HITECH City
      { lat: 17.4622, lng: 78.3568 }, // Kondapur
    ],
    stops: [
      { id: "10H-1", name: "Secunderabad", lat: 17.4399, lng: 78.5011 },
      { id: "10H-2", name: "Begumpet", lat: 17.4447, lng: 78.4664 },
      { id: "10H-3", name: "Punjagutta", lat: 17.4352, lng: 78.4358 },
      { id: "10H-4", name: "Jubilee Hills Rd 36", lat: 17.4294, lng: 78.4148, etaMinutes: 6 },
      { id: "10H-5", name: "HITECH City", lat: 17.4435, lng: 78.3772, etaMinutes: 14 },
      { id: "10H-6", name: "Kondapur", lat: 17.4622, lng: 78.3568, etaMinutes: 21 },
    ],
  },
  {
    id: "49M",
    routeNumber: "49M",
    routeName: "Secunderabad → Mehdipatnam",
    origin: "Secunderabad",
    destination: "Mehdipatnam",
    corridor: "Tank Bund Ring",
    lat: 17.4165,
    lng: 78.4748,
    bearing: 215,
    speedKmh: 29,
    distanceKm: 2.2,
    etaMinutes: 8,
    delayMinutes: 4,
    statusLabel: "4 mins late",
    severity: "minor_delay",
    nextStop: "Khairatabad",
    occupancy: "Low",
    vehiclePlate: "TS 10 Z 3309",
    pathProgress: 2.4,
    updatedAt: new Date().toISOString(),
    routePath: [
      { lat: 17.4399, lng: 78.5011 }, // Secunderabad
      { lat: 17.4285, lng: 78.4865 }, // Tank Bund North
      { lat: 17.4126, lng: 78.4692 }, // Khairatabad
      { lat: 17.4008, lng: 78.4508 }, // Masab Tank
      { lat: 17.3958, lng: 78.4312 }, // Mehdipatnam
    ],
    stops: [
      { id: "49M-1", name: "Secunderabad", lat: 17.4399, lng: 78.5011 },
      { id: "49M-2", name: "Tank Bund", lat: 17.4285, lng: 78.4865 },
      { id: "49M-3", name: "Khairatabad", lat: 17.4126, lng: 78.4692, etaMinutes: 8 },
      { id: "49M-4", name: "Masab Tank", lat: 17.4008, lng: 78.4508, etaMinutes: 14 },
      { id: "49M-5", name: "Mehdipatnam", lat: 17.3958, lng: 78.4312, etaMinutes: 20 },
    ],
  },
  {
    id: "127K",
    routeNumber: "127K",
    routeName: "Koti → Kondapur",
    origin: "Koti",
    destination: "Kondapur",
    corridor: "Banjara Hills Link",
    lat: 17.4152,
    lng: 78.4426,
    bearing: 302,
    speedKmh: 33,
    distanceKm: 1.5,
    etaMinutes: 4,
    delayMinutes: 0,
    statusLabel: "On Time",
    severity: "on_time",
    nextStop: "Banjara Hills Rd 12",
    occupancy: "Moderate",
    vehiclePlate: "TS 09 Z 8824",
    pathProgress: 2.1,
    updatedAt: new Date().toISOString(),
    routePath: [
      { lat: 17.385, lng: 78.4867 }, // Koti
      { lat: 17.4039, lng: 78.4586 }, // Lakdikapul
      { lat: 17.4156, lng: 78.4347 }, // Banjara Hills
      { lat: 17.4483, lng: 78.3915 }, // Madhapur
      { lat: 17.4622, lng: 78.3568 }, // Kondapur
    ],
    stops: [
      { id: "127K-1", name: "Koti Bus Terminal", lat: 17.385, lng: 78.4867 },
      { id: "127K-2", name: "Lakdikapul", lat: 17.4039, lng: 78.4586 },
      { id: "127K-3", name: "Banjara Hills Rd 12", lat: 17.4156, lng: 78.4347, etaMinutes: 4 },
      { id: "127K-4", name: "Madhapur", lat: 17.4483, lng: 78.3915, etaMinutes: 14 },
      { id: "127K-5", name: "Kondapur", lat: 17.4622, lng: 78.3568, etaMinutes: 22 },
    ],
  },
];

export const INITIAL_REPORTS: CrowdReport[] = [
  {
    id: "rep-1",
    busId: "5A",
    routeNumber: "5A",
    issueType: "delay",
    comment: "Slow traffic near Bharat Nagar flyover",
    lat: 17.4658,
    lng: 78.4225,
    createdAt: new Date(Date.now() - 4 * 60 * 1000).toISOString(),
  },
  {
    id: "rep-2",
    busId: "45",
    routeNumber: "45",
    issueType: "overcrowded",
    comment: "Standing room only after Afzalgunj stop",
    lat: 17.3746,
    lng: 78.4785,
    createdAt: new Date(Date.now() - 9 * 60 * 1000).toISOString(),
  },
];

export function getRouteSummaries(buses: BusTelemetry[]): RouteSummary[] {
  return buses.map((b) => ({
    routeNumber: b.routeNumber,
    busId: b.id,
    title: b.routeName,
    origin: b.origin,
    destination: b.destination,
    corridor: b.corridor,
    frequencyMins: b.routeNumber === "218" || b.routeNumber === "5A" ? 8 : 12,
    activeBuses: b.routeNumber === "218" ? 4 : b.routeNumber === "5A" ? 3 : 2,
    nextEtaMinutes: b.etaMinutes,
    severity: b.severity,
    statusLabel: b.statusLabel,
    majorStops: b.stops.map((s) => s.name),
  }));
}

/** Haversine distance in kilometers */
export function haversineKm(a: LatLng, b: LatLng): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const x =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function calculateBearing(from: LatLng, to: LatLng): number {
  const lat1 = (from.lat * Math.PI) / 180;
  const lat2 = (to.lat * Math.PI) / 180;
  const dLng = ((to.lng - from.lng) * Math.PI) / 180;
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

const mockArrivedUntil = new Map<string, number>();

/**
 * Advance all simulated Hyderabad buses smoothly along their routePath every tick (3s).
 */
export function advanceBusSimulation(buses: BusTelemetry[]): BusTelemetry[] {
  const now = new Date().toISOString();
  const nowMs = Date.now();

  return buses.map((bus) => {
    const path = bus.routePath;
    if (path.length < 2) return bus;

    const maxIndex = path.length - 1;
    const arrivedUntil = mockArrivedUntil.get(bus.id);

    if (arrivedUntil !== undefined) {
      if (nowMs < arrivedUntil) {
        const dest = path[maxIndex];
        return {
          ...bus,
          lat: dest.lat,
          lng: dest.lng,
          speedKmh: 0,
          motionState: "arrived",
          distanceKm: 0,
          etaMinutes: 0,
          nextStop: bus.stops[bus.stops.length - 1]?.name ?? bus.nextStop,
          pathProgress: maxIndex,
          updatedAt: now,
        };
      }
      // Pause finished: snap cleanly back to origin for a new trip
      mockArrivedUntil.delete(bus.id);
      const startPt = path[0];
      const nextPt = path[1];
      return {
        ...bus,
        lat: startPt.lat,
        lng: startPt.lng,
        bearing: Math.round(calculateBearing(startPt, nextPt)),
        speedKmh: Math.max(18, bus.speedKmh || 28),
        motionState: "moving",
        nextStop: bus.stops[1]?.name ?? bus.stops[0]?.name ?? bus.nextStop,
        pathProgress: 0,
        updatedAt: now,
      };
    }

    // Speed-proportional step along polyline segments
    const speedFactor = Math.max(18, bus.speedKmh || 28) / 35;
    const nextProgress = bus.pathProgress + 0.045 * speedFactor;
    if (nextProgress >= maxIndex) {
      mockArrivedUntil.set(bus.id, nowMs + 10_000);
      const dest = path[maxIndex];
      return {
        ...bus,
        lat: dest.lat,
        lng: dest.lng,
        speedKmh: 0,
        motionState: "arrived",
        distanceKm: 0,
        etaMinutes: 0,
        nextStop: bus.stops[bus.stops.length - 1]?.name ?? bus.nextStop,
        pathProgress: maxIndex,
        updatedAt: now,
      };
    }

    const segIdx = Math.min(Math.floor(nextProgress), maxIndex - 1);
    const frac = nextProgress - segIdx;
    const start = path[segIdx];
    const end = path[segIdx + 1];

    const lat = start.lat + (end.lat - start.lat) * frac;
    const lng = start.lng + (end.lng - start.lng) * frac;
    const bearing = Math.round(calculateBearing(start, end));

    // Gentle realistic speed jitter within [18, 45] km/h
    const baseSpeed =
      bus.severity === "heavy_delay" ? 20 : bus.severity === "minor_delay" ? 39 : 35;
    const jitter = Math.sin(nextProgress * 4.2) * 4;
    const speedKmh = Math.max(18, Math.min(45, Math.round(baseSpeed + jitter)));

    // Find next upcoming stop along stops list
    const stopRatio = (nextProgress / maxIndex) * (bus.stops.length - 1);
    const nextStopIdx = Math.min(
      bus.stops.length - 1,
      Math.max(1, Math.ceil(stopRatio))
    );
    const upcomingStop = bus.stops[nextStopIdx];
    const distKm = Math.max(
      0.2,
      Number(haversineKm({ lat, lng }, upcomingStop).toFixed(1))
    );
    const computedEta = Math.max(
      1,
      Math.round((distKm / Math.max(speedKmh, 22)) * 60)
    );

    return {
      ...bus,
      lat,
      lng,
      bearing,
      speedKmh,
      distanceKm: distKm,
      etaMinutes: computedEta,
      nextStop: upcomingStop.name,
      pathProgress: nextProgress,
      updatedAt: now,
    };
  });
}

/**
 * Local intelligent multilingual transit intent parser (used seamlessly in frontend-only mode
 * and as a fallback before Phase 2 FastAPI integration).
 */
export function resolveMockVoiceQuery(
  query: string,
  language: VoiceLanguage,
  buses: BusTelemetry[]
): VoiceQueryResponse {
  const q = query.toLowerCase().trim();

  let matched: BusTelemetry | undefined =
    buses.find(
      (b) =>
        q.includes(b.routeNumber.toLowerCase()) ||
        q.includes(b.destination.toLowerCase()) ||
        q.includes(b.origin.toLowerCase()) ||
        b.stops.some((s) => q.includes(s.name.toLowerCase()))
    ) ?? undefined;

  if (!matched) {
    if (
      q.includes("karimnagar") ||
      q.includes("kphb") ||
      q.includes("jntu") ||
      q.includes("kukatpally") ||
      q.includes("కరీంనగర్") ||
      q.includes("करीमनगर")
    ) {
      matched = buses.find((b) => b.id === "5A") ?? buses[1];
    } else if (
      q.includes("gachibowli") ||
      q.includes("hitech") ||
      q.includes("madhapur") ||
      q.includes("secunderabad") ||
      q.includes("గచ్చిబౌలి") ||
      q.includes("गचीबोवली")
    ) {
      matched = buses.find((b) => b.id === "218") ?? buses[0];
    } else if (
      q.includes("charminar") ||
      q.includes("mehdipatnam") ||
      q.includes("nampally") ||
      q.includes("చార్మినార్") ||
      q.includes("चारमीनार")
    ) {
      matched = buses.find((b) => b.id === "45") ?? buses[2];
    } else if (q.includes("kondapur") || q.includes("jubilee")) {
      matched = buses.find((b) => b.id === "10H") ?? buses[3];
    } else {
      matched = buses[0];
    }
  }

  // Provide realistic 5A Karimnagar response matching the design when asked about Karimnagar
  const isKarimnagar = q.includes("karimnagar") || matched.id === "5A";
  const eta = isKarimnagar && q.includes("karimnagar") ? 12 : matched.etaMinutes;
  const dist = isKarimnagar && q.includes("karimnagar") ? 2.5 : matched.distanceKm;

  const displayBus: BusTelemetry =
    isKarimnagar && q.includes("karimnagar")
      ? { ...matched, etaMinutes: 12, distanceKm: 2.5 }
      : matched;

  let response: string;
  if (language === "TE") {
    response = `తదుపరి బస్సు (${displayBus.routeNumber}) ${eta} నిమిషాల్లో వస్తుంది. ఇది ${dist} కి.మీ దూరంలో ఉంది (తదుపరి స్టాప్: ${displayBus.nextStop}).`;
  } else if (language === "HI") {
    response = `अगली बस (${displayBus.routeNumber}) ${eta} मिनट में पहुंचेगी। यह ${dist} किमी दूर है (अगला स्टॉप: ${displayBus.nextStop})।`;
  } else {
    response = `The next bus (${displayBus.routeNumber}) arrives in ${eta} mins. It's ${dist} km away.`;
  }

  return {
    response,
    language,
    intent: "next_bus_eta",
    matchedBus: displayBus,
  };
}
