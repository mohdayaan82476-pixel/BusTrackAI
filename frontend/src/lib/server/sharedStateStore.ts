import type { VehiclePingSample } from "@/types/transit";

/**
 * Optional shared cross-instance persistence via Vercel KV or Upstash Redis REST API.
 * When KV/Upstash env vars are not configured, this cleanly reports "single_instance_memory"
 * (deploying with a single Node.js instance preserves per-process snapshot & ping history).
 */

export type PersistenceMode = "shared_kv_redis" | "single_instance_memory";

interface SharedKvConfig {
  url: string;
  token: string;
}

export const SHARED_HISTORY_KEY = "smartbus:ping_history:v3";
export const SHARED_SNAPSHOT_KEY = "smartbus:snapshot_meta:v3";
const KV_TIMEOUT_MS = 2500;

function getKvConfig(): SharedKvConfig | null {
  const url = (
    process.env.KV_REST_API_URL ||
    process.env.UPSTASH_REDIS_REST_URL ||
    ""
  )
    .trim()
    .replace(/\/+$/, "");
  const token = (
    process.env.KV_REST_API_TOKEN ||
    process.env.UPSTASH_REDIS_REST_TOKEN ||
    ""
  ).trim();
  if (!url || !token) return null;
  return { url, token };
}

export function getPersistenceMode(): PersistenceMode {
  return getKvConfig() ? "shared_kv_redis" : "single_instance_memory";
}

export async function kvGetJson<T>(key: string): Promise<T | null> {
  const cfg = getKvConfig();
  if (!cfg) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), KV_TIMEOUT_MS);
  try {
    const res = await fetch(`${cfg.url}/get/${encodeURIComponent(key)}`, {
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${cfg.token}`,
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as { result?: unknown };
    if (typeof payload.result !== "string" || !payload.result) return null;
    return JSON.parse(payload.result) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function kvSetJson(
  key: string,
  value: unknown,
  ttlSeconds = 1800
): Promise<boolean> {
  const cfg = getKvConfig();
  if (!cfg) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), KV_TIMEOUT_MS);
  try {
    const serialized = JSON.stringify(value);
    const res = await fetch(
      `${cfg.url}/set/${encodeURIComponent(key)}?EX=${Math.max(30, ttlSeconds)}`,
      {
        method: "POST",
        cache: "no-store",
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          "Content-Type": "application/json",
        },
        body: serialized,
        signal: controller.signal,
      }
    );
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function loadSharedPingHistory(): Promise<
  Map<string, { pings: VehiclePingSample[]; lastSeenAtMs: number }> | null
> {
  const data = await kvGetJson<
    Record<string, { pings: VehiclePingSample[]; lastSeenAtMs: number }>
  >(SHARED_HISTORY_KEY);
  if (!data || typeof data !== "object") return null;
  const map = new Map<string, { pings: VehiclePingSample[]; lastSeenAtMs: number }>();
  for (const [k, v] of Object.entries(data)) {
    if (v && Array.isArray(v.pings)) {
      map.set(k, v);
    }
  }
  return map;
}

export async function saveSharedPingHistory(
  history: Map<string, { pings: VehiclePingSample[]; lastSeenAtMs: number }>
): Promise<void> {
  if (!getKvConfig()) return;
  const obj: Record<string, { pings: VehiclePingSample[]; lastSeenAtMs: number }> = {};
  for (const [k, v] of history.entries()) {
    obj[k] = v;
  }
  await kvSetJson(SHARED_HISTORY_KEY, obj, 2400);
}
