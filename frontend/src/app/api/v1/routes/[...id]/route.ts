import { NextRequest, NextResponse } from "next/server";
import { queryRouteSchedule } from "@/lib/server/transitQueries";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ id: string[] }> }
) {
  const { id: segments } = await context.params;
  if (!segments || segments.length === 0) {
    return NextResponse.json(
      { error: "Missing route id" },
      { status: 400, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const decoded = segments.map((s) => decodeURIComponent(s));
  const routeKey =
    decoded.length >= 2 && decoded[decoded.length - 1] === "schedule"
      ? decoded.slice(0, -1).join("/")
      : decoded.join("/");

  const schedule = await queryRouteSchedule(routeKey);
  if (!schedule) {
    return NextResponse.json(
      { error: "Route schedule not found" },
      { status: 404, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  return NextResponse.json(schedule, {
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}
