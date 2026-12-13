import { BusTelemetry } from "@/types/transit";

export type TransitCategoryTab = "city" | "pushpak" | "intercity";

export interface RouteChipStyle {
  bg: string;
  text: string;
  label: string;
}

const INTERCITY_KEYWORDS = [
  "kakinada",
  "tirupati",
  "warangal",
  "hanamkonda",
  "karimnagar",
  "nizamabad",
  "khammam",
  "sathupally",
  "asifabad",
  "adilabad",
  "mahabubnagar",
  "mahbubnagar",
  "nalgonda",
  "suryapet",
  "miryalaguda",
  "siddipet",
  "zaheerabad",
  "zahirabad",
  "bodhan",
  "bhadrachalam",
  "vijayawada",
  "guntur",
  "bengaluru",
  "bangalore",
  "pune",
  "mumbai",
  "vikarabad",
  "parigi",
  "tandur",
  "kamareddy",
  "nirmal",
  "mancherial",
  "ramagundam",
  "godavarikhani",
  "kothagudem",
  "jagtial",
  "jagityal",
  "sircilla",
  "wanaparthy",
  "gadwal",
  "kodad",
  "huzurnagar",
  "narayankhed",
  "banswada",
  "yadagirigutta",
  "jangaon",
];

const EXACT_ACRONYMS: Record<string, string> = {
  kphb: "KPHB",
  mgbs: "MGBS",
  cbs: "CBS",
  jbs: "JBS",
  bhel: "BHEL",
  jntu: "JNTU",
  jntuh: "JNTUH",
  rgia: "RGIA",
  ecil: "ECIL",
  idpl: "IDPL",
  bdl: "BDL",
  tgsrtc: "TGSRTC",
  hitec: "HITEC",
  esi: "ESI",
  osmania: "Osmania",
  gpo: "GPO",
  sr: "SR",
  lb: "LB",
  rc: "RC",
  ac: "AC",
  it: "IT",
  id: "ID",
};

/**
 * Clean up raw GTFS stop & corridor strings into crisp consumer-readable labels.
 */
export function formatGtfsText(raw: string | null | undefined): string {
  if (!raw) return "";
  let s = raw
    .replace(/\s+/g, " ")
    .replace(/\s*[–—]\s*/g, " – ")
    .trim();

  if (!s) return "";

  // Expand standard GTFS abbreviations before casing
  s = s
    .replace(/\bTwd\b\.?/gi, "towards")
    .replace(/\bStn\b\.?/gi, "Station")
    .replace(/\bBs\b\.?/gi, "Bus Station")
    .replace(/\bIv\s+Phase\b/gi, "Phase 4")
    .replace(/\bIii\s+Phase\b/gi, "Phase 3")
    .replace(/\bIi\s+Phase\b/gi, "Phase 2")
    .replace(/\bI\s+Phase\b/gi, "Phase 1")
    .replace(/\b4th\s+Phase\b/gi, "Phase 4")
    .replace(/\bRc\s+Puram\b/gi, "RC Puram")
    .replace(/\bLb\s+Nagar\b/gi, "L.B. Nagar")
    .replace(/\bL\.?\s*B\.?\s*Nagar\b/gi, "L.B. Nagar")
    .replace(/\bRgi\s+Airport\b/gi, "RGIA Airport")
    .replace(/\bSr\s+Nagar\b/gi, "SR Nagar")
    .replace(/\bSecunderbad\b/gi, "Secunderabad")
    .replace(/\bSecundrabad\b/gi, "Secunderabad")
    .replace(/\bPatancheruvu\b/gi, "Patancheru")
    .replace(/\bLakdikapool\b/gi, "Lakdikapul")
    .replace(/\bX\s+Rds\b/gi, "X Roads")
    .replace(/\bX\s+Rd\b/gi, "X Road");

  const tokens = s.split(" ");
  const formatted = tokens.map((tok, index) => {
    const clean = tok.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, "");
    const lower = clean.toLowerCase();

    if (lower === "towards" && index > 0) return "towards";
    if (lower === "to" && index > 0) return "to";
    if (lower in EXACT_ACRONYMS) {
      return tok.replace(clean, EXACT_ACRONYMS[lower]);
    }
    if (tok === "L.B." || lower === "l.b.") return "L.B.";
    // Preserve Indian vehicle registration plates (e.g., AP29Z3283, TS09UB1234, TG10T5982) in uppercase
    if (/^[A-Z]{2}\d{1,2}[A-Z]{0,3}\d{3,4}$/i.test(clean)) {
      return tok.replace(clean, clean.toUpperCase());
    }
    // Preserve compact ID tokens (e.g., ID12799162, ID-12799162) in uppercase
    if (/^id[-_]?\d+$/i.test(clean)) {
      return tok.replace(clean, clean.toUpperCase());
    }
    // Preserve hyphenated/slashed route codes and Roman/numeric words
    if (/^\d+[a-zA-Z]?$/.test(tok)) return tok.toUpperCase();
    // Convert ALL CAPS or all-lowercase words to Title Case cleanly
    if (clean.length > 0 && (clean === clean.toUpperCase() || clean === clean.toLowerCase())) {
      const titled = clean.charAt(0).toUpperCase() + clean.slice(1).toLowerCase();
      return tok.replace(clean, titled);
    }
    return tok;
  });

  return formatted.join(" ").replace(/\s+/g, " ").trim();
}

export function formatStopName(raw: string | null | undefined): string {
  return formatGtfsText(raw);
}

function stripTowardsClause(raw: string): string {
  return raw
    .replace(/\s*\(\s*(?:towards|twd\.?)\b[^)]*\)/gi, "")
    .replace(/\s*(?:[-–,]|\s)\s*\b(?:towards|twd\.?)\b.*$/i, "")
    .trim();
}

/**
 * Formats a bus route title cleanly: strips redundant "Hyderabad -> " prefixes,
 * removes "towards ..." clauses, expands GTFS abbreviations, and collapses
 * identical origin/destination into "(Circular)".
 */
export function formatRouteTitle(
  routeName: string,
  origin?: string,
  destination?: string
): { title: string; originClean: string; destClean: string; isCircular: boolean } {
  let cleanOrig = formatGtfsText(stripTowardsClause(origin ?? ""));
  let cleanDest = formatGtfsText(stripTowardsClause(destination ?? ""));

  let rawTitle = (routeName || "").trim();
  // Strip redundant leading "Hyderabad -> " when a corridor follows
  rawTitle = rawTitle.replace(/^Hyderabad\s*(?:→|->|-|–)\s*/i, "");

  if (cleanOrig.toLowerCase() === "hyderabad" && rawTitle.includes("–")) {
    const parts = rawTitle.split(/\s*[–→]\s*/);
    if (parts.length >= 2) {
      cleanOrig = formatGtfsText(stripTowardsClause(parts[0]));
      cleanDest = formatGtfsText(stripTowardsClause(parts.slice(1).join(" – ")));
    }
  } else if (cleanOrig.toLowerCase() === "hyderabad" && cleanDest) {
    cleanOrig = "";
  }

  if (!cleanOrig && !cleanDest) {
    const arrowParts = rawTitle.split(/\s*(?:→|->)\s*/);
    if (arrowParts.length >= 2) {
      cleanOrig = formatGtfsText(stripTowardsClause(arrowParts[0]));
      cleanDest = formatGtfsText(
        stripTowardsClause(arrowParts.slice(1).join(" → "))
      );
    } else {
      const towardsMatch = rawTitle.match(/^(.+?)\s+\b(?:towards|twd\.?)\b\s+(.+)$/i);
      if (towardsMatch) {
        cleanOrig = formatGtfsText(stripTowardsClause(towardsMatch[1]));
        cleanDest = formatGtfsText(stripTowardsClause(towardsMatch[2]));
      } else {
        const formatted = formatGtfsText(stripTowardsClause(rawTitle));
        return {
          title: formatted || "Hyderabad Corridor",
          originClean: formatted,
          destClean: formatted,
          isCircular: false,
        };
      }
    }
  }

  const origKey = cleanOrig.toLowerCase().replace(/[^a-z0-9]/g, "");
  const destKey = cleanDest.toLowerCase().replace(/[^a-z0-9]/g, "");
  const isCircular = Boolean(origKey && destKey && origKey === destKey);

  if (isCircular) {
    return {
      title: `${cleanOrig} (Circular)`,
      originClean: cleanOrig,
      destClean: `${cleanOrig} (Circular)`,
      isCircular: true,
    };
  }

  const title =
    cleanOrig && cleanDest ? `${cleanOrig} → ${cleanDest}` : cleanDest || cleanOrig;
  return {
    title,
    originClean: cleanOrig,
    destClean: cleanDest,
    isCircular: false,
  };
}

/**
 * Classifies verified buses into City, Airport (Pushpak), or Intercity
 * so long-distance district services stay cleanly separated from Hyderabad city routes.
 */
export function classifyTransitCategory(bus: BusTelemetry): TransitCategoryTab {
  if (bus.serviceType === "pushpak") return "pushpak";

  const haystack = `${bus.routeNumber} ${bus.routeName} ${bus.origin} ${bus.destination}`.toLowerCase();
  if (INTERCITY_KEYWORDS.some((kw) => haystack.includes(kw))) {
    return "intercity";
  }

  // Only classify 4+ digit numeric route codes as intercity when static route metadata is present
  // (avoid misclassifying numeric vehicle IDs as intercity when static GTFS is not loaded).
  const trimmedCode = (bus.routeNumber || "").trim();
  const isVehicleFallback =
    bus.routeName.startsWith("Bus ") ||
    trimmedCode === bus.id.trim() ||
    trimmedCode === bus.vehiclePlate.trim();
  if (!isVehicleFallback && /^\d{4,}$/.test(trimmedCode)) {
    return "intercity";
  }

  return "city";
}

/**
 * Solid brand route-chip color per transit tier (zero gradients, crisp contrast).
 */
export function getRouteChipStyle(bus: BusTelemetry): RouteChipStyle {
  if (bus.serviceType === "pushpak") {
    return { bg: "bg-brand", text: "text-white", label: "Airport" };
  }
  if (classifyTransitCategory(bus) === "intercity") {
    return { bg: "bg-brand", text: "text-white", label: "Intercity" };
  }
  if (bus.serviceType === "express") {
    return { bg: "bg-brand", text: "text-white", label: "Express" };
  }
  return { bg: "bg-brand", text: "text-white", label: "City" };
}
