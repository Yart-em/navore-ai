import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { authorizeIngest } from "@/lib/secret-compare";
import { applyTracking, parseTracking } from "@/lib/unipile-events";

export const runtime = "nodejs";

/**
 * POST /api/webhooks/unipile/tracking — Unipile's "Mail Tracking" feed.
 *
 * "The owner has not opened the proposal yet" is the difference between a
 * considered follow-up and a blind one, so this is worth wiring even though it
 * has nothing to report today.
 *
 * ⚠ WHAT IT CAN AND CANNOT SEE. An open is a pixel in a body WE composed, so
 * this only ever describes mail Navore itself sent. Mail a broker sends from
 * their own client is invisible to it, and so is every message we merely read.
 * Outbound is currently off (`WHATSAPP_OUTBOUND_ENABLED`, and no approval UI
 * exists), so expect zero events until sending is switched on — the endpoint is
 * here so nothing is silently lost on the day it is.
 *
 * Joins on `provider_message_id`, the id Unipile handed back when the send
 * succeeded (`lib/outreach/send.ts`). No row for it means the open belongs to a
 * message we did not send.
 */
export async function POST(req: NextRequest) {
  const auth = authorizeIngest(
    req.headers.get("x-ingest-secret"),
    req.nextUrl.searchParams.get("t"),
  );
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const ev = parseTracking(await req.json().catch(() => null));
  // A tracking payload we cannot read is not an error worth retrying — say so
  // plainly rather than 500ing at a vendor that will keep resending it.
  if (!ev) return NextResponse.json({ ok: true, recorded: false, reason: "unrecognised event" });

  const db = supabaseAdmin();
  const { data: row, error: readErr } = await db
    .from("outreach_log")
    .select("id, tenant_id, meta")
    .eq("meta->>provider_message_id", ev.providerMessageId)
    .maybeSingle();
  if (readErr) return NextResponse.json({ error: "lookup failed" }, { status: 500 });
  if (!row) {
    return NextResponse.json({ ok: true, recorded: false, reason: "not a message we sent" });
  }

  const { error } = await db
    .from("outreach_log")
    .update({ meta: applyTracking(row.meta as Record<string, unknown> | null, ev) })
    .eq("id", row.id)
    .eq("tenant_id", row.tenant_id);
  if (error) return NextResponse.json({ error: "update failed" }, { status: 500 });

  return NextResponse.json({ ok: true, recorded: true, kind: ev.kind });
}
