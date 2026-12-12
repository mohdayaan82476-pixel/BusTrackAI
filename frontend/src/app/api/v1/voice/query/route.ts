import { NextRequest, NextResponse } from "next/server";
import { VoiceLanguage } from "@/types/transit";
import { queryVoiceAssistant } from "@/lib/server/transitQueries";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const VALID_LANGS = new Set<VoiceLanguage>(["EN", "TE", "HI"]);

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

  const query = typeof body.query === "string" ? body.query.trim() : "";
  const language = VALID_LANGS.has(body.language as VoiceLanguage)
    ? (body.language as VoiceLanguage)
    : "EN";

  const result = await queryVoiceAssistant({
    query,
    language,
    lat: typeof body.lat === "number" ? body.lat : undefined,
    lng: typeof body.lng === "number" ? body.lng : undefined,
  });

  return NextResponse.json(result, {
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}
