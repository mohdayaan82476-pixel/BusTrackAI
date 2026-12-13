#!/usr/bin/env node
/**
 * Build-time static GTFS compiler (`npm run build:gtfs`).
 *
 * Downloads GTFS_STATIC_URL (default: https://maps.reclaim.city/gtfs/tgsrtc.zip),
 * parses routes, stops, trips (both directions + exact shape_id per trip),
 * ordered stop_times (stop_sequence + shape_dist_traveled), frequencies, and
 * full-resolution shapes (sorted by shape_pt_sequence, validated for Hyderabad
 * bounds and no >2km segments without a stop, simplified via RDP at 4m tolerance).
 *
 * Writes compact JSON files into frontend/src/data/gtfs/ and automatically splits
 * any dataset exceeding 4.5 MB (strictly < 5 MB) by route into lazy-loaded shards.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInflateRaw } from "node:zlib";
import { Readable } from "node:stream";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_DIR = path.resolve(__dirname, "..");
const OUT_DIR = path.join(FRONTEND_DIR, "src", "data", "gtfs");

const DEFAULT_GTFS_URL = "https://maps.reclaim.city/gtfs/tgsrtc.zip";
const MAX_FILE_BYTES = 4_500_000; // Keep every output JSON strictly under 5 MB
const RDP_TOLERANCE_METERS = 4.0; // ~3-5 m tolerance
const MAX_SEGMENT_WITHOUT_STOP_METERS = 2_000;
const STOP_NEAR_SEGMENT_METERS = 400;

const HYDERABAD_BOUNDS = {
  latMin: 17.15,
  latMax: 17.7,
  lonMin: 78.15,
  lonMax: 78.8,
};

const TELANGANA_AP_BOUNDS = {
  latMin: 12.5,
  latMax: 20.2,
  lonMin: 76.5,
  lonMax: 85.0,
};

function isInHyderabadBounds(lat, lng) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= HYDERABAD_BOUNDS.latMin &&
    lat <= HYDERABAD_BOUNDS.latMax &&
    lng >= HYDERABAD_BOUNDS.lonMin &&
    lng <= HYDERABAD_BOUNDS.lonMax
  );
}

function isSwappedLatLng(lat, lng) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= TELANGANA_AP_BOUNDS.lonMin &&
    lat <= TELANGANA_AP_BOUNDS.lonMax &&
    lng >= TELANGANA_AP_BOUNDS.latMin &&
    lng <= TELANGANA_AP_BOUNDS.latMax
  );
}

function isInTelanganaApBounds(lat, lng) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= TELANGANA_AP_BOUNDS.latMin &&
    lat <= TELANGANA_AP_BOUNDS.latMax &&
    lng >= TELANGANA_AP_BOUNDS.lonMin &&
    lng <= TELANGANA_AP_BOUNDS.lonMax
  );
}

function round5(n) {
  return Math.round(n * 1e5) / 1e5;
}

function round6(n) {
  return Math.round(n * 1e6) / 1e6;
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6_371_000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

/**
 * Perpendicular distance in meters from point P to segment AB (local equirectangular projection).
 */
function pointToSegmentMeters(pLat, pLng, aLat, aLng, bLat, bLng) {
  const cosLat = Math.max(0.2, Math.cos((pLat * Math.PI) / 180));
  const mPerDegLat = 111_320;
  const mPerDegLng = 111_320 * cosLat;

  const ax = aLng * mPerDegLng;
  const ay = aLat * mPerDegLat;
  const bx = bLng * mPerDegLng;
  const by = bLat * mPerDegLat;
  const px = pLng * mPerDegLng;
  const py = pLat * mPerDegLat;

  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  let t = 0;
  if (lenSq > 1e-9) {
    t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  }
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  return {
    distMeters: Math.hypot(px - projX, py - projY),
    t,
  };
}

/**
 * Iterative Ramer-Douglas-Peucker simplification in meters.
 * Preserves intermediate vertices if simplifying would create a segment > 1900 m.
 */
function simplifyRdpMeters(points, toleranceMeters) {
  if (points.length <= 2) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;

  const stack = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop();
    if (end - start <= 1) continue;
    const a = points[start];
    const b = points[end];
    let maxDist = -1;
    let maxIdx = -1;

    for (let i = start + 1; i < end; i++) {
      const p = points[i];
      const { distMeters } = pointToSegmentMeters(
        p.lat,
        p.lng,
        a.lat,
        a.lng,
        b.lat,
        b.lng
      );
      if (distMeters > maxDist) {
        maxDist = distMeters;
        maxIdx = i;
      }
    }

    const chordLen = haversineMeters(a.lat, a.lng, b.lat, b.lng);
    if (maxIdx > start && (maxDist > toleranceMeters || chordLen > 1_900)) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }

  const result = [];
  for (let i = 0; i < points.length; i++) {
    if (keep[i]) result.push(points[i]);
  }
  return result;
}

/**
 * Validates a sequence-sorted shape:
 * - >= 2 points
 * - No swapped lat/lng coordinates
 * - Every point within Telangana/AP bounds
 * - At least one associated stop inside Hyderabad bounds
 * - No segment > 2 km without an intermediate stop near that segment
 */
function validateShape(sortedPoints, associatedStops) {
  if (sortedPoints.length < 2) {
    return { valid: false, reason: "too_few_points" };
  }

  for (let i = 0; i < sortedPoints.length; i++) {
    const p = sortedPoints[i];
    if (isSwappedLatLng(p.lat, p.lng)) {
      return { valid: false, reason: "swapped_lat_lng" };
    }
    if (!isInTelanganaApBounds(p.lat, p.lng)) {
      return { valid: false, reason: "out_of_telangana_ap_bounds" };
    }
  }

  const hasHyderabadStop =
    Array.isArray(associatedStops) && associatedStops.some((st) => st.isHyd);
  if (!hasHyderabadStop) {
    return { valid: false, reason: "no_hyderabad_stop" };
  }

  for (let i = 0; i < sortedPoints.length - 1; i++) {
    const a = sortedPoints[i];
    const b = sortedPoints[i + 1];
    const segLen = haversineMeters(a.lat, a.lng, b.lat, b.lng);
    if (segLen > MAX_SEGMENT_WITHOUT_STOP_METERS) {
      // Check if any stop on trips using this shape lies along this >2km segment
      let hasStopAlongSegment = false;
      if (associatedStops && associatedStops.length > 0) {
        for (let s = 0; s < associatedStops.length; s++) {
          const st = associatedStops[s];
          const { distMeters, t } = pointToSegmentMeters(
            st.lat,
            st.lng,
            a.lat,
            a.lng,
            b.lat,
            b.lng
          );
          if (t > 0.05 && t < 0.95 && distMeters <= STOP_NEAR_SEGMENT_METERS) {
            hasStopAlongSegment = true;
            break;
          }
        }
      }
      if (!hasStopAlongSegment) {
        return { valid: false, reason: "segment_over_2km_without_stop" };
      }
    }
  }

  return { valid: true, reason: null };
}

function parseZipCentralDirectory(buf) {
  const entries = new Map();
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
    const baseName = name.includes("/")
      ? name.slice(name.lastIndexOf("/") + 1)
      : name;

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

async function streamZipEntryLines(buf, entry, onLine) {
  const local = entry.localHeaderOffset;
  if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) {
    throw new Error(`Invalid local header for ${entry.name}`);
  }
  const fnLen = buf.readUInt16LE(local + 26);
  const exLen = buf.readUInt16LE(local + 28);
  const dataStart = local + 30 + fnLen + exLen;
  const compressedSlice = buf.subarray(dataStart, dataStart + entry.compressedSize);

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
    const text = carry + chunk.toString("utf8");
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

function splitCsvLine(line) {
  if (!line.includes('"')) return line.split(",");
  const fields = [];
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

function parseGtfsTimeToSec(value) {
  if (!value) return null;
  const parts = value.trim().split(":");
  if (parts.length < 2) return null;
  const h = Number.parseInt(parts[0], 10);
  const m = Number.parseInt(parts[1], 10);
  const s = parts[2] ? Number.parseInt(parts[2], 10) : 0;
  if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s)) {
    return null;
  }
  return h * 3600 + m * 60 + s;
}

function splitRouteEndpoints(longName, shortName = "") {
  let cleaned = longName.trim();
  if (!cleaned) return { origin: "", destination: "" };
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

function inferDirectionId(rawDir, tripShortName) {
  const cleanDir = (rawDir || "").trim();
  if (cleanDir === "1") return 1;
  // TGSRTC often leaves direction_id as "0" or "" while encoding /U_ (up) and /D_ (down) in trip_short_name
  if (tripShortName) {
    const upper = tripShortName.toUpperCase();
    if (upper.includes("/D_") || upper.includes("_D_") || upper.endsWith("/D")) {
      return 1;
    }
    if (upper.includes("/U_") || upper.includes("_U_") || upper.endsWith("/U")) {
      return 0;
    }
  }
  if (cleanDir === "0") return 0;
  return 0;
}

function clearAndEnsureDir(dirPath) {
  fs.rmSync(dirPath, { recursive: true, force: true });
  fs.mkdirSync(dirPath, { recursive: true });
}

function writeJsonFile(filePath, data) {
  const json = JSON.stringify(data);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, json, "utf8");
  return Buffer.byteLength(json, "utf8");
}

/**
 * Splits a route-keyed record into shards strictly under MAX_FILE_BYTES,
 * writing `<dirName>/shard-00.json`, ..., and `<dirName>/index.json`.
 */
function writeRouteShardedJson(outRoot, dirName, routeEntriesMap, extraIndexBuilder) {
  const shardDir = path.join(outRoot, dirName);
  fs.mkdirSync(shardDir, { recursive: true });

  const sortedRouteIds = Array.from(routeEntriesMap.keys()).sort();
  const shards = [];
  let currentShardObj = {};
  let currentBytes = 2; // "{}"
  const routeToShard = {};
  const extraKeyToShard = {};

  for (const routeId of sortedRouteIds) {
    const entry = routeEntriesMap.get(routeId);
    const serialized = JSON.stringify(routeId) + ":" + JSON.stringify(entry) + ",";
    const entryBytes = Buffer.byteLength(serialized, "utf8");

    if (currentBytes > 2 && currentBytes + entryBytes > MAX_FILE_BYTES) {
      shards.push(currentShardObj);
      currentShardObj = {};
      currentBytes = 2;
    }

    const shardIdx = shards.length;
    currentShardObj[routeId] = entry;
    currentBytes += entryBytes;
    routeToShard[routeId] = shardIdx;

    if (extraIndexBuilder) {
      for (const extraKey of extraIndexBuilder(entry, routeId)) {
        extraKeyToShard[extraKey] = shardIdx;
      }
    }
  }

  if (Object.keys(currentShardObj).length > 0 || shards.length === 0) {
    shards.push(currentShardObj);
  }

  const writtenFiles = [];
  for (let i = 0; i < shards.length; i++) {
    const fileName = `shard-${String(i).padStart(2, "0")}.json`;
    const filePath = path.join(shardDir, fileName);
    const bytes = writeJsonFile(filePath, shards[i]);
    writtenFiles.push({ path: `${dirName}/${fileName}`, bytes });
  }

  const indexPayload = extraIndexBuilder
    ? { shardCount: shards.length, routeToShard, keyToShard: extraKeyToShard }
    : { shardCount: shards.length, routeToShard };
  const indexBytes = writeJsonFile(path.join(shardDir, "index.json"), indexPayload);
  writtenFiles.push({ path: `${dirName}/index.json`, bytes: indexBytes });

  return { shardCount: shards.length, writtenFiles };
}

async function main() {
  const sourceUrl =
    process.env.GTFS_STATIC_URL?.trim() ||
    process.env.TGSRTC_GTFS_ZIP_URL?.trim() ||
    DEFAULT_GTFS_URL;
  const localZip = process.env.GTFS_LOCAL_ZIP?.trim();

  let zipBuffer;
  if (localZip && fs.existsSync(localZip)) {
    console.log(`[build:gtfs] Reading local GTFS zip: ${localZip}`);
    zipBuffer = fs.readFileSync(localZip);
  } else {
    console.log(`[build:gtfs] Downloading GTFS static zip from ${sourceUrl}...`);
    const res = await fetch(sourceUrl, {
      headers: {
        "User-Agent": "SmartBus-GTFS-Builder/1.0",
        Accept: "application/zip, application/octet-stream, */*",
      },
    });
    if (!res.ok) {
      throw new Error(`Failed to download GTFS zip: HTTP ${res.status}`);
    }
    zipBuffer = Buffer.from(await res.arrayBuffer());
    console.log(
      `[build:gtfs] Downloaded ${(zipBuffer.length / 1_048_576).toFixed(2)} MB`
    );
  }

  const entries = parseZipCentralDirectory(zipBuffer);

  // 1. Parse routes.txt
  const routes = new Map();
  const routesEntry = entries.get("routes.txt");
  if (!routesEntry) throw new Error("GTFS zip missing routes.txt");
  {
    let idxId = -1, idxShort = -1, idxLong = -1;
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
      routes.set(routeId, {
        routeId,
        shortName,
        longName,
        origin,
        destination,
      });
    });
  }

  // 2. Parse stops.txt
  const stops = new Map();
  let hyderabadStopsCount = 0;
  const stopsEntry = entries.get("stops.txt");
  if (!stopsEntry) throw new Error("GTFS zip missing stops.txt");
  {
    let idxId = -1, idxName = -1, idxLat = -1, idxLon = -1;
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
      const name = (cols[idxName] ?? "").trim();
      const lat = Number.parseFloat(cols[idxLat] ?? "");
      const lng = Number.parseFloat(cols[idxLon] ?? "");
      if (!id || !name || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
      const isHyd = isInHyderabadBounds(lat, lng);
      if (isHyd) hyderabadStopsCount++;
      stops.set(id, { id, name, lat: round6(lat), lng: round6(lng), isHyd });
    });
  }

  // 3. Parse trips.txt (preserving direction_id AND exact shape_id per trip_id)
  const trips = new Map(); // tripId -> { routeId, directionId, shapeId }
  const shapeToRouteIds = new Map(); // shapeId -> Set<routeId>
  const tripsEntry = entries.get("trips.txt");
  if (!tripsEntry) throw new Error("GTFS zip missing trips.txt");
  {
    let idxRoute = -1, idxTrip = -1, idxDir = -1, idxShort = -1, idxShape = -1;
    await streamZipEntryLines(zipBuffer, tripsEntry, (line, row) => {
      if (!line) return;
      const cols = splitCsvLine(line);
      if (row === 0) {
        idxRoute = cols.indexOf("route_id");
        idxTrip = cols.indexOf("trip_id");
        idxDir = cols.indexOf("direction_id");
        idxShort = cols.indexOf("trip_short_name");
        idxShape = cols.indexOf("shape_id");
        return;
      }
      const routeId = cols[idxRoute]?.trim();
      const tripId = cols[idxTrip]?.trim();
      if (!routeId || !tripId) return;
      const rawDir = idxDir >= 0 ? cols[idxDir] : "";
      const tripShortName = idxShort >= 0 ? (cols[idxShort] ?? "").trim() : "";
      const shapeId = idxShape >= 0 ? (cols[idxShape] ?? "").trim() || null : null;
      const directionId = inferDirectionId(rawDir, tripShortName);

      trips.set(tripId, { routeId, directionId, shapeId });
      if (shapeId) {
        let rset = shapeToRouteIds.get(shapeId);
        if (!rset) {
          rset = new Set();
          shapeToRouteIds.set(shapeId, rset);
        }
        rset.add(routeId);
      }
    });
  }

  // 4. Parse frequencies.txt if present
  const tripFrequencies = new Map();
  const freqEntry = entries.get("frequencies.txt");
  if (freqEntry) {
    let idxTrip = -1, idxStart = -1, idxEnd = -1, idxHeadway = -1;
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
      let arr = tripFrequencies.get(tripId);
      if (!arr) {
        arr = [];
        tripFrequencies.set(tripId, arr);
      }
      arr.push([startSec, endSec, headwaySec]);
    });
  }

  // 5. Parse stop_times.txt -> per-trip time windows, per-(route, direction, shape) stop patterns,
  //    stopToRoutes, routeDepartures, and stops per shape (for >2km validation!)
  const tripWindows = new Map(); // tripId -> [firstSec, lastSec]
  const tripStopLists = new Map(); // tripId -> Array<{ seq, stopId, sec, dist }>
  const routeDepartureSets = new Map();
  const routeFirstTripStartSec = new Map();
  const routeLastTripEndSec = new Map();
  const stopToRoutesSet = new Map();
  const shapeStopIds = new Map(); // shapeId -> Set<stopId>

  // To keep memory lean on 63 MB stop_times.txt, pick 1 representative trip per
  // (routeId, directionId, shapeId) to retain full stop sequences, while capturing
  // firstSec / lastSec / departures for ALL trips!
  const repTripByVariant = new Map(); // `${routeId}|${directionId}|${shapeId ?? ""}` -> tripId
  for (const [tripId, t] of trips.entries()) {
    const vKey = `${t.routeId}|${t.directionId}|${t.shapeId ?? ""}`;
    if (!repTripByVariant.has(vKey)) {
      repTripByVariant.set(vKey, tripId);
    }
  }
  const repTripIds = new Set(repTripByVariant.values());

  const stopTimesEntry = entries.get("stop_times.txt");
  if (!stopTimesEntry) throw new Error("GTFS zip missing stop_times.txt");
  {
    let idxTrip = -1, idxSeq = -1, idxStop = -1, idxDep = -1, idxArr = -1, idxDist = -1;
    await streamZipEntryLines(zipBuffer, stopTimesEntry, (line, row) => {
      if (!line) return;
      const cols = splitCsvLine(line);
      if (row === 0) {
        idxTrip = cols.indexOf("trip_id");
        idxSeq = cols.indexOf("stop_sequence");
        idxStop = cols.indexOf("stop_id");
        idxDep = cols.indexOf("departure_time");
        idxArr = cols.indexOf("arrival_time");
        idxDist = cols.indexOf("shape_dist_traveled");
        return;
      }
      const tripId = cols[idxTrip]?.trim();
      if (!tripId) return;
      const trip = trips.get(tripId);
      if (!trip) return;

      const seq = Number.parseInt(cols[idxSeq] ?? "", 10);
      const stopId = cols[idxStop]?.trim();
      if (!stopId || !Number.isFinite(seq)) return;

      const sec =
        parseGtfsTimeToSec(cols[idxDep]) ?? parseGtfsTimeToSec(cols[idxArr]);

      if (sec !== null) {
        const win = tripWindows.get(tripId);
        if (!win) {
          tripWindows.set(tripId, [sec, sec]);
        } else {
          if (sec < win[0]) win[0] = sec;
          if (sec > win[1]) win[1] = sec;
        }
        if (seq <= 1) {
          let depSet = routeDepartureSets.get(trip.routeId);
          if (!depSet) {
            depSet = new Set();
            routeDepartureSets.set(trip.routeId, depSet);
          }
          depSet.add(sec);
        }
      }

      if (trip.shapeId) {
        let sStops = shapeStopIds.get(trip.shapeId);
        if (!sStops) {
          sStops = new Set();
          shapeStopIds.set(trip.shapeId, sStops);
        }
        sStops.add(stopId);
      }

      if (repTripIds.has(tripId)) {
        const rawDist =
          idxDist >= 0 ? Number.parseFloat(cols[idxDist] ?? "") : Number.NaN;
        const shapeDist = Number.isFinite(rawDist) ? Math.round(rawDist * 1000) / 1000 : null;
        let list = tripStopLists.get(tripId);
        if (!list) {
          list = [];
          tripStopLists.set(tripId, list);
        }
        list.push({ seq, stopId, sec, dist: shapeDist });

        let sRoutes = stopToRoutesSet.get(stopId);
        if (!sRoutes) {
          sRoutes = new Set();
          stopToRoutesSet.set(stopId, sRoutes);
        }
        sRoutes.add(trip.routeId);
      }
    });
  }

  // Compute route-level first/last trip windows
  for (const [tripId, win] of tripWindows.entries()) {
    const trip = trips.get(tripId);
    if (!trip) continue;
    const prevFirst = routeFirstTripStartSec.get(trip.routeId);
    if (prevFirst === undefined || win[0] < prevFirst) {
      routeFirstTripStartSec.set(trip.routeId, win[0]);
    }
    const prevLast = routeLastTripEndSec.get(trip.routeId);
    if (prevLast === undefined || win[1] > prevLast) {
      routeLastTripEndSec.set(trip.routeId, win[1]);
    }
  }

  // 6. Parse shapes.txt -> sort by shape_pt_sequence, validate, simplify via RDP (4m tolerance)
  const validShapes = new Map(); // shapeId -> Array<[lat, lng]>
  let totalRawShapes = 0;
  let skippedInvalidShapes = 0;
  const skipReasons = {};

  const shapesEntry = entries.get("shapes.txt");
  if (shapesEntry) {
    const rawShapes = new Map();
    let idxId = -1, idxLat = -1, idxLon = -1, idxSeq = -1;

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
      if (!shapeId || !shapeToRouteIds.has(shapeId)) return;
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

    totalRawShapes = rawShapes.size;

    for (const [shapeId, pts] of rawShapes.entries()) {
      // Strictly sort by shape_pt_sequence
      pts.sort((a, b) => a.seq - b.seq);

      const associatedStopSet = shapeStopIds.get(shapeId);
      const associatedStops = [];
      if (associatedStopSet) {
        for (const sid of associatedStopSet) {
          const st = stops.get(sid);
          if (st) associatedStops.push(st);
        }
      }

      const validation = validateShape(pts, associatedStops);
      if (!validation.valid) {
        skippedInvalidShapes++;
        skipReasons[validation.reason] = (skipReasons[validation.reason] || 0) + 1;
        continue;
      }

      const simplified = simplifyRdpMeters(pts, RDP_TOLERANCE_METERS);
      if (simplified.length < 2) {
        skippedInvalidShapes++;
        skipReasons["simplified_too_short"] =
          (skipReasons["simplified_too_short"] || 0) + 1;
        continue;
      }

      validShapes.set(
        shapeId,
        simplified.map((p) => [round5(p.lat), round5(p.lng)])
      );
    }
  }

  // 7. Build per-route direction & shape data (storing BOTH directions + per-shape stop orders)
  // Structure per routeId:
  // {
  //   dirs: {
  //     "0": { shapeId: string|null, stops: [stopId, seq, offsetSec, shapeDist][] },
  //     "1": { shapeId: string|null, stops: [stopId, seq, offsetSec, shapeDist][] }
  //   },
  //   variants: {
  //     [shapeId]: [stopId, seq, offsetSec, shapeDist][]
  //   },
  //   shapes: {
  //     [shapeId]: [[lat, lng], ...]
  //   }
  // }
  const routeDataMap = new Map();
  let totalRouteDirections = 0;

  // Group representative trips by routeId
  const variantsByRoute = new Map();
  for (const [vKey, repTripId] of repTripByVariant.entries()) {
    const trip = trips.get(repTripId);
    if (!trip) continue;
    const rawStops = tripStopLists.get(repTripId) ?? [];
    if (rawStops.length === 0) continue;
    rawStops.sort((a, b) => a.seq - b.seq);
    const baseSec = rawStops[0]?.sec ?? 0;
    const compactStops = rawStops.map((s) => [
      s.stopId,
      s.seq,
      s.sec !== null ? Math.max(0, s.sec - baseSec) : 0,
      s.dist,
    ]);

    let list = variantsByRoute.get(trip.routeId);
    if (!list) {
      list = [];
      variantsByRoute.set(trip.routeId, list);
    }
    list.push({
      directionId: trip.directionId,
      shapeId: trip.shapeId,
      stops: compactStops,
    });
  }

  // Also detect opposite-direction variants inside a route where both had direction_id = 0
  for (const [routeId, variants] of variantsByRoute.entries()) {
    if (variants.length >= 2) {
      const hasDir1 = variants.some((v) => v.directionId === 1);
      if (!hasDir1) {
        const primary = variants[0];
        const pFirst = primary.stops[0]?.[0];
        const pLast = primary.stops[primary.stops.length - 1]?.[0];
        for (let i = 1; i < variants.length; i++) {
          const v = variants[i];
          const vFirst = v.stops[0]?.[0];
          const vLast = v.stops[v.stops.length - 1]?.[0];
          if (pFirst && pLast && pFirst !== pLast && vFirst === pLast && vLast === pFirst) {
            v.directionId = 1;
            // Re-tag trips using this opposite shapeId on this route to directionId = 1
            for (const t of trips.values()) {
              if (t.routeId === routeId && t.shapeId === v.shapeId) {
                t.directionId = 1;
              }
            }
          }
        }
      }
    }

    const dirs = {};
    const variantsObj = {};
    const shapesObj = {};

    for (const v of variants) {
      const dirKey = String(v.directionId);
      const validShapeId = v.shapeId && validShapes.has(v.shapeId) ? v.shapeId : null;

      // Pick the richest variant (most stops, preferring one with a valid shape) per direction_id
      const existing = dirs[dirKey];
      const existingHasShape = Boolean(existing?.shapeId);
      const currentHasShape = Boolean(validShapeId);
      if (
        !existing ||
        (currentHasShape && !existingHasShape) ||
        (currentHasShape === existingHasShape && v.stops.length > existing.stops.length)
      ) {
        dirs[dirKey] = {
          shapeId: validShapeId,
          stops: v.stops,
        };
      }

      if (v.shapeId) {
        variantsObj[v.shapeId] = v.stops;
        if (validShapeId) {
          shapesObj[validShapeId] = validShapes.get(validShapeId);
        }
      }
    }

    totalRouteDirections += Object.keys(dirs).length;
    routeDataMap.set(routeId, {
      dirs,
      variants: variantsObj,
      shapes: shapesObj,
    });
  }

  // 8. Prepare compact JSON payloads and write into frontend/src/data/gtfs/
  clearAndEnsureDir(OUT_DIR);
  const allWrittenFiles = [];

  // routes.json
  const routesObj = {};
  for (const [routeId, r] of routes.entries()) {
    const deps = Array.from(routeDepartureSets.get(routeId) ?? []).sort((a, b) => a - b);
    routesObj[routeId] = [
      r.shortName,
      r.longName,
      r.origin,
      r.destination,
      routeFirstTripStartSec.get(routeId) ?? null,
      routeLastTripEndSec.get(routeId) ?? null,
      deps,
    ];
  }
  const routesBytes = writeJsonFile(path.join(OUT_DIR, "routes.json"), routesObj);
  allWrittenFiles.push({ path: "routes.json", bytes: routesBytes });

  // stops.json
  const stopsObj = {};
  for (const [stopId, s] of stops.entries()) {
    stopsObj[stopId] = [s.name, s.lat, s.lng, s.isHyd ? 1 : 0];
  }
  const stopsBytes = writeJsonFile(path.join(OUT_DIR, "stops.json"), stopsObj);
  allWrittenFiles.push({ path: "stops.json", bytes: stopsBytes });

  // stop-routes.json
  const stopRoutesObj = {};
  for (const [stopId, set] of stopToRoutesSet.entries()) {
    stopRoutesObj[stopId] = Array.from(set);
  }
  const stopRoutesBytes = writeJsonFile(
    path.join(OUT_DIR, "stop-routes.json"),
    stopRoutesObj
  );
  allWrittenFiles.push({ path: "stop-routes.json", bytes: stopRoutesBytes });

  // trips.json (or sharded by route if > 4.5 MB)
  // Format: tripId -> [routeId, directionId, validShapeIdOrNull, firstSec, lastSec]
  const tripsObj = {};
  for (const [tripId, t] of trips.entries()) {
    const win = tripWindows.get(tripId);
    const validSid = t.shapeId && validShapes.has(t.shapeId) ? t.shapeId : null;
    tripsObj[tripId] = [
      t.routeId,
      t.directionId,
      validSid,
      win ? win[0] : null,
      win ? win[1] : null,
    ];
  }
  const tripsJsonStr = JSON.stringify(tripsObj);
  const tripsRawBytes = Buffer.byteLength(tripsJsonStr, "utf8");
  let tripsSharded = false;
  let tripsShardCount = 0;

  if (tripsRawBytes <= MAX_FILE_BYTES) {
    fs.writeFileSync(path.join(OUT_DIR, "trips.json"), tripsJsonStr, "utf8");
    allWrittenFiles.push({ path: "trips.json", bytes: tripsRawBytes });
  } else {
    tripsSharded = true;
    const tripsByRoute = new Map();
    for (const [tripId, tuple] of Object.entries(tripsObj)) {
      const rid = tuple[0];
      let bucket = tripsByRoute.get(rid);
      if (!bucket) {
        bucket = {};
        tripsByRoute.set(rid, bucket);
      }
      bucket[tripId] = tuple;
    }
    const res = writeRouteShardedJson(OUT_DIR, "trips-shards", tripsByRoute, (bucket) =>
      Object.keys(bucket)
    );
    tripsShardCount = res.shardCount;
    allWrittenFiles.push(...res.writtenFiles);
  }

  // frequencies.json (only if non-empty)
  if (tripFrequencies.size > 0) {
    const freqObj = Object.fromEntries(tripFrequencies.entries());
    const freqBytes = writeJsonFile(path.join(OUT_DIR, "frequencies.json"), freqObj);
    allWrittenFiles.push({ path: "frequencies.json", bytes: freqBytes });
  }

  // route-data (directions, ordered stops, and validated full-res RDP shapes)
  // Automatically split by route when > 4.5 MB so every file stays < 5 MB and lazy-loads by route
  const routeDataRes = writeRouteShardedJson(
    OUT_DIR,
    "route-data",
    routeDataMap,
    (entry) => Object.keys(entry.shapes || {})
  );
  allWrittenFiles.push(...routeDataRes.writtenFiles);

  // meta.json
  const builtAt = new Date().toISOString();
  const meta = {
    version: 3,
    builtAt,
    sourceUrl,
    rdpToleranceMeters: RDP_TOLERANCE_METERS,
    maxSegmentWithoutStopMeters: MAX_SEGMENT_WITHOUT_STOP_METERS,
    counts: {
      routes: routes.size,
      stops: stops.size,
      hyderabadStops: hyderabadStopsCount,
      trips: trips.size,
      shapes: validShapes.size,
      rawShapes: totalRawShapes,
      skippedInvalidShapes,
      skipReasons,
      routeDirections: totalRouteDirections,
    },
    storage: {
      tripsSharded,
      tripsShardCount,
      routeDataShards: routeDataRes.shardCount,
      hasFrequencies: tripFrequencies.size > 0,
    },
  };
  const metaBytes = writeJsonFile(path.join(OUT_DIR, "meta.json"), meta);
  allWrittenFiles.push({ path: "meta.json", bytes: metaBytes });

  console.log("\n[build:gtfs] Build complete!");
  console.log("[build:gtfs] Counts:", JSON.stringify(meta.counts, null, 2));
  console.log("[build:gtfs] Generated files:");
  let totalBytes = 0;
  for (const f of allWrittenFiles) {
    totalBytes += f.bytes;
    const mb = (f.bytes / 1_048_576).toFixed(2);
    const kb = (f.bytes / 1024).toFixed(1);
    const over = f.bytes >= 5 * 1_048_576 ? " [OVER 5MB!]" : "";
    console.log(`  - ${f.path}: ${mb} MB (${kb} KB)${over}`);
  }
  console.log(
    `[build:gtfs] Total size: ${(totalBytes / 1_048_576).toFixed(2)} MB across ${allWrittenFiles.length} files.`
  );
}

main().catch((err) => {
  console.error("[build:gtfs] FAILED:", err);
  process.exit(1);
});
