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

/**
 * Strips "towards X" / "Twd X" from a GTFS stop name and returns direction separately
 * ONLY if it differs from the bus's route destination.
 */
export function splitStopAndDirection(
  rawStop: string | null | undefined,
  routeDestination?: string | null
): { name: string; direction: string | null } {
  const formatted = formatGtfsText(rawStop);
  if (!formatted) return { name: "", direction: null };

  const match = formatted.match(/^(.+?)\s+(towards)\s+(.+)$/i);
  if (!match) {
    return { name: formatted, direction: null };
  }

  const baseName = match[1].trim();
  const dirTarget = match[3].trim();
  if (!routeDestination) {
    return { name: baseName, direction: null };
  }

  const normDir = dirTarget.toLowerCase().replace(/[^a-z0-9]/g, "");
  const normRouteDest = formatGtfsText(routeDestination)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

  if (
    normDir &&
    normRouteDest &&
    (normRouteDest.includes(normDir) || normDir.includes(normRouteDest))
  ) {
    return { name: baseName, direction: null };
  }

  return { name: baseName, direction: `towards ${dirTarget}` };
}

/**
 * Formats a bus route title cleanly: strips redundant "Hyderabad -> " prefixes,
 * expands GTFS abbreviations, and collapses identical origin/destination into "(Circular)".
 */
export function formatRouteTitle(
  routeName: string,
  origin?: string,
  destination?: string
): { title: string; originClean: string; destClean: string; isCircular: boolean } {
  let cleanOrig = formatGtfsText(origin);
  let cleanDest = formatGtfsText(destination);

  let rawTitle = (routeName || "").trim();
  // Strip redundant leading "Hyderabad -> " when a corridor follows
  rawTitle = rawTitle.replace(/^Hyderabad\s*(?:→|->|-|–)\s*/i, "");

  if (cleanOrig.toLowerCase() === "hyderabad" && rawTitle.includes("–")) {
    const parts = rawTitle.split(/\s*[–→]\s*/);
    if (parts.length >= 2) {
      cleanOrig = formatGtfsText(parts[0]);
      cleanDest = formatGtfsText(parts.slice(1).join(" – "));
    }
  } else if (cleanOrig.toLowerCase() === "hyderabad" && cleanDest) {
    cleanOrig = "";
  }

  if (!cleanOrig && !cleanDest) {
    const parts = rawTitle.split(/\s*(?:→|->)\s*/);
    if (parts.length >= 2) {
      cleanOrig = formatGtfsText(parts[0]);
      cleanDest = formatGtfsText(parts.slice(1).join(" → "));
    } else {
      const formatted = formatGtfsText(rawTitle);
      return {
        title: formatted || "Hyderabad Corridor",
        originClean: formatted,
        destClean: formatted,
        isCircular: false,
      };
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

  const title = cleanOrig && cleanDest ? `${cleanOrig} → ${cleanDest}` : cleanDest || cleanOrig;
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

  // 4-digit pure numeric TGSRTC district service codes (e.g. 1963, 7650, 9930)
  const trimmedCode = bus.routeNumber.trim();
  if (/^\d{4,}$/.test(trimmedCode)) {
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
