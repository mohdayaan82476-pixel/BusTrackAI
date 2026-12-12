import { NextRequest, NextResponse } from "next/server";
import { queryRoadGeometry } from "@/lib/server/transitQueries";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const coords = request.nextUrl.searchParams.get("coords") ?? "";
  const data = await queryRoadGeometry(coords);
  return NextResponse.json(data, {
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}
