import { NextRequest, NextResponse } from "next/server";
import { querySearchTransit } from "@/lib/server/transitQueries";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const q = sp.get("q") ?? "";
  const limitRaw = Number.parseInt(sp.get("limit") ?? "", 10);
  const limit = Number.isFinite(limitRaw)
    ? Math.min(25, Math.max(1, limitRaw))
    : 8;

  const data = await querySearchTransit(q, limit);
  return NextResponse.json(data, {
    headers: {
      "Cache-Control": "no-store, max-age=0",
      ...(data.stale ? { "X-Transit-Stale": "true" } : {}),
    },
  });
}
