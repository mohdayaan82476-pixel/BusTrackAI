import { createInflateRaw } from "node:zlib";
import { Readable } from "node:stream";
import { LatLng } from "@/types/transit";
import {
  isInHyderabadBounds,
  normalizeText,
  parseGtfsTimeToSec,
} from "@/lib/server/etaEngine";

export interface GtfsRoute {
  routeId: string;
  shortName: string;
  longName: string;
  origin: string;
  destination: string;
}

export interface GtfsStop {
  id: string;
  name: string;
  lat: number;
  lng: number;
  normName: string;
}

export interface CanonicalStopEntry {
  stopId: string;
  seq: number;
  offsetSec: number;
}

export interface TripFrequencyWindow {
  startSec: number;
  endSec: number;
  headwaySec: number;
}

export interface GtfsStaticData {
  loadedAtMs: number;
  sourceUrl: string;
  routes: Map<string, GtfsRoute>;
  routeIdsByShortName: Map<string, string[]>;
  stops: Map<string, GtfsStop>;
  hyderabadStops: GtfsStop[];
  trips: Map<string, { routeId: string; shapeId: string | null }>;
  tripWindows: Map<string, [number, number]>;
  tripFrequencies: Map<string, TripFrequencyWindow[]>;
  routeFirstTripStartSec: Map<string, number>;
  routeLastTripEndSec: Map<string, number>;
  routeCanonicalStops: Map<string, CanonicalStopEntry[]>;
  routeDepartures: Map<string, number[]>;
  stopToRoutes: Map<string, string[]>;
  routeShapes: Map<string, LatLng[]>;
}

interface GtfsStaticGlobalStore {
  data: GtfsStaticData | null;
  loadingPromise: Promise<GtfsStaticData | null> | null;
  lastError: string | null;
  lastAttemptMs: number | null;
}

const GLOBAL_KEY = "__SMARTBUS_GTFS_STATIC_V2__";
const RETRY_COOLDOWN_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 30_000;

function getStore(): GtfsStaticGlobalStore {
  const g = globalThis as unknown as Record<string, GtfsStaticGlobalStore | undefined>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      data: null,
      loadingPromise: null,
      lastError: null,
      lastAttemptMs: null,
    };
  }
  return g[GLOBAL_KEY]!;
}

export function getGtfsStaticUrl(): string {
  return (
    process.env.GTFS_STATIC_URL?.trim() ||
    process.env.TGSRTC_GTFS_ZIP_URL?.trim() ||
    "https://maps.reclaim.city/gtfs/tgsrtc.zip"
  );
}

interface ZipEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

/**
 * Parses ZIP Central Directory entries from a Buffer without external packages.
 */
function parseZipCentralDirectory(buf: Buffer): Map<string, ZipEntry> {
  const entries = new Map<string, ZipEntry>();
  const minEocdSize = 22;
  const maxSearch = Math.min(buf.length, 65557);
  let eocdOffset = -1;

  for (let i = buf.length - minEocdSize; i >= buf.length - maxSearch; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid GTFS zip: EOCD record not found");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let offset = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      break;
    }
    const compressionMethod = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const fileNameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const name = buf
      .subarray(offset + 46, offset + 46 + fileNameLen)
      .toString("utf8");
    const baseName = name.includes("/") ? name.slice(name.lastIndexOf("/") + 1) : name;

    entries.set(baseName, {
      name: baseName,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    offset += 46 + fileNameLen + extraLen + commentLen;
  }

  return entries;
}

function getZipEntryDataSlice(buf: Buffer, entry: ZipEntry): Buffer {
  const local = entry.localHeaderOffset;
  if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) {
    throw new Error(`Invalid local header for ${entry.name}`);
  }
  const fnLen = buf.readUInt16LE(local + 26);
  const exLen = buf.readUInt16LE(local + 28);
  const dataStart = local + 30 + fnLen + exLen;
  return buf.subarray(dataStart, dataStart + entry.compressedSize);
}

/**
 * Streams a ZIP entry line-by-line (decompressed on the fly via zlib.createInflateRaw)
 * so 60MB+ CSV files never allocate full-file strings in V8 memory.
 */
async function streamZipEntryLines(
  buf: Buffer,
  entry: ZipEntry,
  onLine: (line: string, lineIndex: number) => void
): Promise<void> {
  const compressedSlice = getZipEntryDataSlice(buf, entry);
  const sourceStream =
    entry.compressionMethod === 0
      ? Readable.from([compressedSlice])
      : entry.compressionMethod === 8
        ? Readable.from([compressedSlice]).pipe(createInflateRaw())
        : null;

  if (!sourceStream) {
    throw new Error(`Unsupported ZIP compression method ${entry.compressionMethod}`);
  }

  let carry = "";
  let lineIndex = 0;

  for await (const chunk of sourceStream) {
    const text = carry + (chunk as Buffer).toString("utf8");
    let start = 0;
    while (true) {
      const nl = text.indexOf("\n", start);
      if (nl === -1) break;
      let line = text.slice(start, nl);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (lineIndex === 0 && line.charCodeAt(0) === 0xfeff) {
        line = line.slice(1);
      }
      onLine(line, lineIndex);
      lineIndex++;
      start = nl + 1;
    }
    carry = text.slice(start);
  }

  if (carry.length > 0) {
    let line = carry;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    onLine(line, lineIndex);
  }
}

function splitCsvLine(line: string): string[] {
  if (!line.includes('"')) {
    return line.split(",");
  }
  const fields: string[] = [];
  let curr = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        curr += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      fields.push(curr);
      curr = "";
    } else {
      curr += ch;
    }
  }
  fields.push(curr);
  return fields;
}

function splitRouteEndpoints(
  longName: string,
  shortName = ""
): { origin: string; destination: string } {
  let cleaned = longName.trim();
  if (!cleaned) return { origin: "", destination: "" };

  // Strip leading "<route_short_name> - " prefix (common in TGSRTC routes.txt)
  if (shortName) {
    const escaped = shortName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    cleaned = cleaned.replace(new RegExp(`^${escaped}\\s*[-–:]\\s*`, "i"), "").trim();
  }

  const separators = [" to ", " TO ", " → ", " -> ", " – ", " - "];
  for (const sep of separators) {
    const idx = cleaned.indexOf(sep);
    if (idx > 0) {
      return {
        origin: cleaned.slice(0, idx).trim(),
        destination: cleaned.slice(idx + sep.length).trim(),
      };
    }
  }
  return { origin: cleaned, destination: cleaned };
}

function downsamplePath(points: LatLng[], maxPoints = 72): LatLng[] {
  if (points.length <= maxPoints) return points;
  const result: LatLng[] = [];
  const step = (points.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) {
    const idx = Math.min(points.length - 1, Math.round(i * step));
    result.push(points[idx]);
  }
  return result;
}

async function loadGtfsStaticFromNetwork(): Promise<GtfsStaticData> {
  const sourceUrl = getGtfsStaticUrl();
  if (!sourceUrl || sourceUrl.toLowerCase() === "none" || sourceUrl.toLowerCase() === "off") {
    throw new Error("GTFS_STATIC_URL is not configured");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);

  let zipBuffer: Buffer;
  try {
    const res = await fetch(sourceUrl, {
      cache: "no-store",
      headers: {
        "User-Agent": "SmartBusApp/1.0",
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`GTFS static HTTP ${res.status} from ${sourceUrl}`);
    }
    zipBuffer = Buffer.from(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }

  const entries = parseZipCentralDirectory(zipBuffer);

  const routes = new Map<string, GtfsRoute>();
  const routeIdsByShortName = new Map<string, string[]>();
  const stops = new Map<string, GtfsStop>();
  const hyderabadStops: GtfsStop[] = [];
  const trips = new Map<string, { routeId: string; shapeId: string | null }>();
  const tripWindows = new Map<string, [number, number]>();
  const tripFrequencies = new Map<string, TripFrequencyWindow[]>();
  const routeFirstTripStartSec = new Map<string, number>();
  const routeLastTripEndSec = new Map<string, number>();
  const routeCanonicalStops = new Map<string, CanonicalStopEntry[]>();
  const routeCanonicalShapeIds = new Map<string, string>();
  const routeDeparturesSet = new Map<string, Set<number>>();
  const stopToRoutesSet = new Map<string, Set<string>>();
  const routeShapes = new Map<string, LatLng[]>();

  // 1. routes.txt
  const routesEntry = entries.get("routes.txt");
  if (routesEntry) {
    let idxId = -1;
    let idxShort = -1;
    let idxLong = -1;
    await streamZipEntryLines(zipBuffer, routesEntry, (line, row) => {
      if (!line) return;
      const cols = splitCsvLine(line);
      if (row === 0) {
        idxId = cols.indexOf("route_id");
        idxShort = cols.indexOf("route_short_name");
        idxLong = cols.indexOf("route_long_name");
        return;
      }
      const routeId = cols[idxId]?.trim();
      if (!routeId) return;
      const shortName = (cols[idxShort] ?? "").trim() || routeId;
      const longName = (cols[idxLong] ?? "").trim() || shortName;
      const { origin, destination } = splitRouteEndpoints(longName, shortName);
      routes.set(routeId, { routeId, shortName, longName, origin, destination });
      const shortKey = normalizeText(shortName);
      if (shortKey) {
        const list = routeIdsByShortName.get(shortKey) ?? [];
        list.push(routeId);
        routeIdsByShortName.set(shortKey, list);
      }
    });
  }

  // 2. stops.txt
  const stopsEntry = entries.get("stops.txt");
  if (stopsEntry) {
    let idxId = -1;
    let idxName = -1;
    let idxLat = -1;
    let idxLon = -1;
    await streamZipEntryLines(zipBuffer, stopsEntry, (line, row) => {
      if (!line) return;
      const cols = splitCsvLine(line);
      if (row === 0) {
        idxId = cols.indexOf("stop_id");
        idxName = cols.indexOf("stop_name");
        idxLat = cols.indexOf("stop_lat");
        idxLon = cols.indexOf("stop_lon");
        return;
      }
      const id = cols[idxId]?.trim();
      const name = cols[idxName]?.trim();
      const lat = Number.parseFloat(cols[idxLat] ?? "");
      const lng = Number.parseFloat(cols[idxLon] ?? "");
      if (!id || !name || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
      const stop: GtfsStop = { id, name, lat, lng, normName: normalizeText(name) };
      stops.set(id, stop);
      if (isInHyderabadBounds(lat, lng)) {
        hyderabadStops.push(stop);
      }
    });
  }

  // 3. trips.txt
  const tripsEntry = entries.get("trips.txt");
  if (tripsEntry) {
    let idxTrip = -1;
    let idxRoute = -1;
    let idxShape = -1;
    await streamZipEntryLines(zipBuffer, tripsEntry, (line, row) => {
      if (!line) return;
      const cols = splitCsvLine(line);
      if (row === 0) {
        idxTrip = cols.indexOf("trip_id");
        idxRoute = cols.indexOf("route_id");
        idxShape = cols.indexOf("shape_id");
        return;
      }
      const tripId = cols[idxTrip]?.trim();
      const routeId = cols[idxRoute]?.trim();
      if (!tripId || !routeId) return;
      const shapeId = idxShape >= 0 ? cols[idxShape]?.trim() || null : null;
      trips.set(tripId, { routeId, shapeId });
    });
  }

  // 4. stop_times.txt (streaming aggregation per contiguous trip_id group)
  const stopTimesEntry = entries.get("stop_times.txt");
  if (stopTimesEntry) {
    let idxTrip = -1;
    let idxArr = -1;
    let idxDep = -1;
    let idxStop = -1;
    let idxSeq = -1;

    let currentTripId = "";
    let currentTripStops: { stopId: string; seq: number; sec: number | null }[] = [];

    const flushTrip = () => {
      if (!currentTripId || currentTripStops.length === 0) return;
      const tripMeta = trips.get(currentTripId);
      if (!tripMeta) {
        currentTripStops = [];
        return;
      }

      currentTripStops.sort((a, b) => a.seq - b.seq);
      const firstSec = currentTripStops.find((s) => s.sec !== null)?.sec ?? null;
      const lastSec =
        [...currentTripStops].reverse().find((s) => s.sec !== null)?.sec ?? firstSec;

      if (firstSec !== null && lastSec !== null) {
        tripWindows.set(currentTripId, [firstSec, lastSec]);
        let deps = routeDeparturesSet.get(tripMeta.routeId);
        if (!deps) {
          deps = new Set<number>();
          routeDeparturesSet.set(tripMeta.routeId, deps);
        }
        // Preserve raw GTFS seconds (including >= 86400 for past-midnight trips)
        deps.add(firstSec);

        const prevFirst = routeFirstTripStartSec.get(tripMeta.routeId);
        if (prevFirst === undefined || firstSec < prevFirst) {
          routeFirstTripStartSec.set(tripMeta.routeId, firstSec);
        }
        const prevLast = routeLastTripEndSec.get(tripMeta.routeId);
        if (prevLast === undefined || lastSec > prevLast) {
          routeLastTripEndSec.set(tripMeta.routeId, lastSec);
        }
      }

      const existingCanonical = routeCanonicalStops.get(tripMeta.routeId);
      if (!existingCanonical || currentTripStops.length > existingCanonical.length) {
        const baseSec = firstSec ?? 0;
        const canonical: CanonicalStopEntry[] = [];
        for (let i = 0; i < currentTripStops.length; i++) {
          const st = currentTripStops[i];
          if (!stops.has(st.stopId)) continue;
          const offsetSec =
            st.sec !== null && firstSec !== null ? Math.max(0, st.sec - baseSec) : i * 180;
          canonical.push({ stopId: st.stopId, seq: st.seq, offsetSec });
        }
        if (canonical.length > 0) {
          routeCanonicalStops.set(tripMeta.routeId, canonical);
          if (tripMeta.shapeId) {
            routeCanonicalShapeIds.set(tripMeta.routeId, tripMeta.shapeId);
          }
        }
      }
      currentTripStops = [];
    };

    await streamZipEntryLines(zipBuffer, stopTimesEntry, (line, row) => {
      if (!line) return;
      const cols = splitCsvLine(line);
      if (row === 0) {
        idxTrip = cols.indexOf("trip_id");
        idxArr = cols.indexOf("arrival_time");
        idxDep = cols.indexOf("departure_time");
        idxStop = cols.indexOf("stop_id");
        idxSeq = cols.indexOf("stop_sequence");
        return;
      }
      const tripId = cols[idxTrip]?.trim();
      const stopId = cols[idxStop]?.trim();
      if (!tripId || !stopId) return;

      if (tripId !== currentTripId) {
        flushTrip();
        currentTripId = tripId;
      }

      const seq = Number.parseInt(cols[idxSeq] ?? "", 10);
      const sec =
        parseGtfsTimeToSec(cols[idxArr]) ?? parseGtfsTimeToSec(cols[idxDep]);
      currentTripStops.push({
        stopId,
        seq: Number.isFinite(seq) ? seq : currentTripStops.length + 1,
        sec,
      });
    });
    flushTrip();
  }

  // 4b. frequencies.txt (optional repeating trip windows)
  const freqEntry = entries.get("frequencies.txt");
  if (freqEntry) {
    let idxTrip = -1;
    let idxStart = -1;
    let idxEnd = -1;
    let idxHeadway = -1;
    await streamZipEntryLines(zipBuffer, freqEntry, (line, row) => {
      if (!line) return;
      const cols = splitCsvLine(line);
      if (row === 0) {
        idxTrip = cols.indexOf("trip_id");
        idxStart = cols.indexOf("start_time");
        idxEnd = cols.indexOf("end_time");
        idxHeadway = cols.indexOf("headway_secs");
        return;
      }
      const tripId = cols[idxTrip]?.trim();
      const startSec = parseGtfsTimeToSec(cols[idxStart]);
      const endSec = parseGtfsTimeToSec(cols[idxEnd]);
      const headwaySec = Number.parseInt(cols[idxHeadway] ?? "", 10);
      if (
        !tripId ||
        startSec === null ||
        endSec === null ||
        !Number.isFinite(headwaySec) ||
        headwaySec <= 0
      ) {
        return;
      }
      const list = tripFrequencies.get(tripId) ?? [];
      list.push({ startSec, endSec, headwaySec });
      tripFrequencies.set(tripId, list);
    });
  }

  // Build stopToRoutes index + refine route origin/destination from canonical endpoints
  for (const [routeId, canonical] of routeCanonicalStops.entries()) {
    for (const entry of canonical) {
      let set = stopToRoutesSet.get(entry.stopId);
      if (!set) {
        set = new Set<string>();
        stopToRoutesSet.set(entry.stopId, set);
      }
      if (set.size < 30) {
        set.add(routeId);
      }
    }
    const route = routes.get(routeId);
    if (route && canonical.length >= 2) {
      const firstStop = stops.get(canonical[0].stopId);
      const lastStop = stops.get(canonical[canonical.length - 1].stopId);
      if ((!route.origin || route.origin === route.shortName) && firstStop) {
        route.origin = firstStop.name;
      }
      if ((!route.destination || route.destination === route.shortName) && lastStop) {
        route.destination = lastStop.name;
      }
    }
  }

  const routeDepartures = new Map<string, number[]>();
  for (const [routeId, set] of routeDeparturesSet.entries()) {
    routeDepartures.set(
      routeId,
      Array.from(set).sort((a, b) => a - b)
    );
  }

  const stopToRoutes = new Map<string, string[]>();
  for (const [stopId, set] of stopToRoutesSet.entries()) {
    stopToRoutes.set(stopId, Array.from(set));
  }

  // 5. shapes.txt (only keep shapes referenced by canonical routes)
  const wantedShapeIds = new Set<string>(routeCanonicalShapeIds.values());
  const shapesEntry = entries.get("shapes.txt");
  if (shapesEntry && wantedShapeIds.size > 0) {
    const rawShapes = new Map<string, { seq: number; lat: number; lng: number }[]>();
    let idxId = -1;
    let idxLat = -1;
    let idxLon = -1;
    let idxSeq = -1;

    await streamZipEntryLines(zipBuffer, shapesEntry, (line, row) => {
      if (!line) return;
      const cols = splitCsvLine(line);
      if (row === 0) {
        idxId = cols.indexOf("shape_id");
        idxLat = cols.indexOf("shape_pt_lat");
        idxLon = cols.indexOf("shape_pt_lon");
        idxSeq = cols.indexOf("shape_pt_sequence");
        return;
      }
      const shapeId = cols[idxId]?.trim();
      if (!shapeId || !wantedShapeIds.has(shapeId)) return;
      const lat = Number.parseFloat(cols[idxLat] ?? "");
      const lng = Number.parseFloat(cols[idxLon] ?? "");
      const seq = Number.parseInt(cols[idxSeq] ?? "", 10);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
      let pts = rawShapes.get(shapeId);
      if (!pts) {
        pts = [];
        rawShapes.set(shapeId, pts);
      }
      pts.push({ seq: Number.isFinite(seq) ? seq : pts.length, lat, lng });
    });

    const downsampledShapes = new Map<string, LatLng[]>();
    for (const [shapeId, pts] of rawShapes.entries()) {
      pts.sort((a, b) => a.seq - b.seq);
      downsampledShapes.set(
        shapeId,
        downsamplePath(
          pts.map((p) => ({ lat: p.lat, lng: p.lng })),
          72
        )
      );
    }

    for (const [routeId, shapeId] of routeCanonicalShapeIds.entries()) {
      const path = downsampledShapes.get(shapeId);
      if (path && path.length >= 2) {
        routeShapes.set(routeId, path);
      }
    }
  }

  return {
    loadedAtMs: Date.now(),
    sourceUrl,
    routes,
    routeIdsByShortName,
    stops,
    hyderabadStops,
    trips,
    tripWindows,
    tripFrequencies,
    routeFirstTripStartSec,
    routeLastTripEndSec,
    routeCanonicalStops,
    routeDepartures,
    stopToRoutes,
    routeShapes,
  };
}

/**
 * Kicks off GTFS static loading once in memory (with deduplication).
 */
export function ensureGtfsStaticLoading(): Promise<GtfsStaticData | null> {
  const store = getStore();
  if (store.data) {
    return Promise.resolve(store.data);
  }
  if (store.loadingPromise) {
    return store.loadingPromise;
  }
  if (
    store.lastAttemptMs !== null &&
    Date.now() - store.lastAttemptMs < RETRY_COOLDOWN_MS
  ) {
    return Promise.resolve(null);
  }

  store.lastAttemptMs = Date.now();
  store.loadingPromise = loadGtfsStaticFromNetwork()
    .then((data) => {
      store.data = data;
      store.lastError = null;
      return data;
    })
    .catch((err: unknown) => {
      store.lastError = err instanceof Error ? err.message : String(err);
      return null;
    })
    .finally(() => {
      store.loadingPromise = null;
    });

  return store.loadingPromise;
}

export function getGtfsStaticIfReady(): GtfsStaticData | null {
  const store = getStore();
  if (!store.data && !store.loadingPromise) {
    void ensureGtfsStaticLoading();
  }
  return store.data;
}

export async function waitForGtfsStatic(
  maxWaitMs = 10_000
): Promise<GtfsStaticData | null> {
  const store = getStore();
  if (store.data) return store.data;
  const promise = ensureGtfsStaticLoading();
  if (maxWaitMs <= 0) return store.data;

  return Promise.race([
    promise,
    new Promise<GtfsStaticData | null>((resolve) =>
      setTimeout(() => resolve(store.data), maxWaitMs)
    ),
  ]);
}

export function getGtfsStaticStats(): {
  loaded: boolean;
  loading: boolean;
  routesCount: number;
  stopsCount: number;
  hyderabadStopsCount: number;
  lastError: string | null;
} {
  const store = getStore();
  return {
    loaded: Boolean(store.data),
    loading: Boolean(store.loadingPromise),
    routesCount: store.data?.routes.size ?? 0,
    stopsCount: store.data?.stops.size ?? 0,
    hyderabadStopsCount: store.data?.hyderabadStops.length ?? 0,
    lastError: store.lastError,
  };
}
