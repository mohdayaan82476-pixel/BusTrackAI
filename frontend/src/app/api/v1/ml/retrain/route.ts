import { NextResponse } from "next/server";
import { getLiveFeedHealthMeta } from "@/lib/server/gtfsRealtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST() {
  const meta = getLiveFeedHealthMeta();
  return NextResponse.json(
    {
      status: "ok",
      sample_count: meta.vehicleCount,
      real_log_count: meta.vehicleCount,
      mae: 0,
      r2: 0,
      model_version: "gtfs-rt-live",
      trained_at: new Date().toISOString(),
    },
    {
      headers: { "Cache-Control": "no-store, max-age=0" },
    }
  );
}
