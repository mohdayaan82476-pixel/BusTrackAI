import { NextRequest, NextResponse } from "next/server";
import {
  queryBusById,
  queryBusStopsTimeline,
} from "@/lib/server/transitQueries";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ id: string[] }> }
) {
  const { id: segments } = await context.params;
  if (!segments || segments.length === 0) {
    return NextResponse.json(
      { error: "Missing bus id" },
      { status: 400, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const decoded = segments.map((s) => decodeURIComponent(s));
  const isStopsEndpoint =
    decoded.length >= 2 && decoded[decoded.length - 1] === "stops";
  const busId = isStopsEndpoint
    ? decoded.slice(0, -1).join("/")
    : decoded.join("/");

  if (isStopsEndpoint) {
    const result = await queryBusStopsTimeline(busId);
    if (!result.ok) {
      console.error("[API /v1/buses/[id]/stops] Feed error:", result.error);
      return NextResponse.json(
        { error: "Unable to reach live TGSRTC feed" },
        { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
      );
    }
    if (!result.timeline) {
      return NextResponse.json(
        { error: "Bus not found" },
        { status: 404, headers: { "Cache-Control": "no-store, max-age=0" } }
      );
    }
    return NextResponse.json(result.timeline, {
      headers: {
        "Cache-Control": "no-store, max-age=0",
        ...(result.stale ? { "X-Transit-Stale": "true" } : {}),
      },
    });
  }

  const result = await queryBusById(busId);
  if (!result.ok) {
    console.error("[API /v1/buses/[id]] Feed error:", result.error);
    return NextResponse.json(
      { error: "Unable to reach live TGSRTC feed" },
      { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }
  if (!result.bus) {
    return NextResponse.json(
      { error: "Bus not found" },
      { status: 404, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  return NextResponse.json(result.bus, {
    headers: {
      "Cache-Control": "no-store, max-age=0",
      ...(result.stale ? { "X-Transit-Stale": "true" } : {}),
    },
  });
}
