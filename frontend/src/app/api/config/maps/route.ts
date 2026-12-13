import { NextResponse } from "next/server";
import {
  resolveServerGoogleMapsApiKey,
  resolveServerGoogleMapsMapId,
} from "@/lib/mapsConfig";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  const apiKey = resolveServerGoogleMapsApiKey();
  const mapId = resolveServerGoogleMapsMapId();

  return NextResponse.json(
    { apiKey, mapId },
    {
      headers: {
        "Cache-Control": "no-store, max-age=0",
      },
    }
  );
}
