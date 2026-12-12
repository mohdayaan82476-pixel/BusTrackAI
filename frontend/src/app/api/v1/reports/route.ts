import { NextRequest, NextResponse } from "next/server";
import { ReportIssueType } from "@/types/transit";
import {
  createCrowdReport,
  listCrowdReports,
} from "@/lib/server/transitQueries";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const VALID_ISSUES = new Set<ReportIssueType>([
  "overcrowded",
  "breakdown",
  "ac_issue",
  "delay",
]);

export async function GET() {
  return NextResponse.json(listCrowdReports(), {
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}

export async function POST(request: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON body" },
      { status: 400, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const busId = typeof body.busId === "string" ? body.busId.trim() : "";
  const routeNumber =
    typeof body.routeNumber === "string" ? body.routeNumber.trim() : "";
  const issueType = body.issueType as ReportIssueType;

  if (!busId || !VALID_ISSUES.has(issueType)) {
    return NextResponse.json(
      { error: "busId and valid issueType are required" },
      { status: 400, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const created = createCrowdReport({
    busId,
    routeNumber: routeNumber || busId,
    issueType,
    comment: typeof body.comment === "string" ? body.comment : undefined,
    lat: typeof body.lat === "number" ? body.lat : undefined,
    lng: typeof body.lng === "number" ? body.lng : undefined,
  });

  return NextResponse.json(created, {
    status: 201,
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}
