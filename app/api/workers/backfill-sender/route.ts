import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { runSenderBackfill } from "@/lib/ingest/sender-backfill";

export const runtime = "nodejs";
export const maxDuration = 300;

const Body = z.object({
  tenant_id: z.string().uuid().optional(),
  limit: z.number().int().min(1).max(1000).default(200),
  /** X30.4.5: upgrade rows already stamped with a WhatsApp @lid sender to the
   *  resolved phone (scan is `sender LIKE '%@lid'`, no R2 read). */
  resolve_lid: z.boolean().default(false),
});

/**
 * POST /api/workers/backfill-sender — X30.4.2: stamp `messages.sender` from
 * the R2 raws for rows whose identity never landed in SQL (the pre-fix
 * backfill cohort). Idempotent (`.is("sender", null)` guards every write),
 * oldest-first, heartbeat-counted. Run it until scanned == 0, then the graph
 * writer can finally attribute.
 *
 * X30.4.5: WhatsApp chat raws carry `sender_id`, often an @lid — resolved to
 * the phone via the chat-attendees API (one fetch per chat, memoized); an
 * unresolvable lid is stamped as-is (never left null to re-scan forever) and
 * upgraded later with `{"resolve_lid": true}`.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid input", issues: parsed.error.issues.slice(0, 8) }, { status: 400 });
  }

  try {
    let result: import("@/lib/ingest/sender-backfill").SenderBackfillStats | null = null;
    return await withHeartbeat("backfill-sender", async () => {
      const stats = await runSenderBackfill(supabaseAdmin(), { tenantId: parsed.data.tenant_id, limit: parsed.data.limit, resolveLid: parsed.data.resolve_lid });
      result = stats;
      return NextResponse.json(stats);
    }, () => ({ claimed: result?.scanned ?? 0, processed: result?.stamped ?? 0, errors: result?.errors ?? [] }));
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
