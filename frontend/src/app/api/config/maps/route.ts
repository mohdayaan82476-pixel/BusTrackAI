import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  const apiKey = (
    process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY ||
    process.env.GOOGLE_MAPS_API_KEY ||
    ""
  ).trim();
  const mapId = (
    process.env.NEXT_PUBLIC_GOOGLE_MAPS_MAP_ID ||
    process.env.GOOGLE_MAPS_MAP_ID ||
    "DEMO_MAP_ID"
  ).trim();

  return NextResponse.json(
    { apiKey, mapId },
    {
      headers: {
        "Cache-Control": "no-store, max-age=0",
      },
    }
  );
}
