import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { ingestEvent } from "@/lib/ingest/store";
import { normalizeUnipileEvent } from "@/lib/unipile";

export const runtime = "nodejs";

/**
 * POST /api/ingest/unipile — Zone 1 entry point.
 * Authenticate → normalize → the shared ingest path (lib/ingest/store.ts):
 * verbatim R2 first, atomic dedup claim, own-origin, ledger insert. The same
 * path serves the backfill worker, so a backfilled year and a live webhook
 * can never double-write.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "INGEST_WEBHOOK_SECRET not configured" }, { status: 500 });
  }
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const event = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!event || typeof event !== "object") {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }

  try {
    const outcome = await ingestEvent(normalizeUnipileEvent(event));
    if (outcome.status === "duplicate") return NextResponse.json({ status: "duplicate" }, { status: 200 });
    if (outcome.status === "stored_unassigned") return NextResponse.json(outcome, { status: 202 });
    return NextResponse.json(outcome, { status: 201 });
  } catch (e) {
    const msg = (e as Error).message;
    if (msg.startsWith("raw storage failed")) return NextResponse.json({ error: msg }, { status: 502 });
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
