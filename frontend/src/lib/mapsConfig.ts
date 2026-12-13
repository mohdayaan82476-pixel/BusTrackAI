export function isUsableGoogleMapsKey(key = ""): boolean {
  const clean = key.trim();
  if (clean.length <= 10) return false;
  const lower = clean.toLowerCase();
  if (
    lower.includes("your_google_maps_api_key") ||
    lower.includes("your_api_key") ||
    clean.includes("YOUR_") ||
    /^replace[_-]/i.test(clean) ||
    lower === "undefined" ||
    lower === "null"
  ) {
    return false;
  }
  return true;
}

export function resolveServerGoogleMapsApiKey(): string {
  const candidates = [
    process.env.VITE_GOOGLE_MAPS_API_KEY,
    process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY,
    process.env.GOOGLE_MAPS_API_KEY,
  ];
  for (const raw of candidates) {
    const candidate = (raw ?? "").trim();
    if (isUsableGoogleMapsKey(candidate)) {
      return candidate;
    }
  }
  return "";
}

export function resolveServerGoogleMapsMapId(): string {
  const candidates = [
    process.env.NEXT_PUBLIC_GOOGLE_MAPS_MAP_ID,
    process.env.GOOGLE_MAPS_MAP_ID,
  ];
  for (const raw of candidates) {
    const candidate = (raw ?? "").trim();
    if (
      candidate.length > 0 &&
      !candidate.includes("YOUR_") &&
      !candidate.toLowerCase().includes("your_map_id")
    ) {
      return candidate;
    }
  }
  return "DEMO_MAP_ID";
}
