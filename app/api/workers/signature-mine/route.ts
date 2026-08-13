import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { mineSignatures, type SignatureMineStats } from "@/lib/contacts/signature-mining";

export const runtime = "nodejs";
export const maxDuration = 300;

// X11.2 heartbeat projection: claimed = messages claim-stamped this run,
// processed = messages whose signature pass completed (yielded people or
// honestly empty); the no-yield counters ride the response, not the error
// rail — they are outcomes, not failures.
const signatureMap = (s: SignatureMineStats) => ({
  claimed: s.claimed,
  processed: s.processed,
  errors: [
    ...s.errors.slice(0, 20),
    ...(s.freemail_senders > 0 ? [`freemail_senders: ${s.freemail_senders} — no company derivable, persons unattributed (named, never guessed)`] : []),
    ...(s.no_channel_persons > 0 ? [`no_channel_persons: ${s.no_channel_persons} — a channel-less person is never written (bounty #8)`] : []),
  ],
});

function summarize(s: SignatureMineStats) {
  return {
    tenants: s.tenants,
    scanned: s.scanned,
    claimed: s.claimed,
    processed: s.processed,
    persons_found: s.persons_found,
    contacts_written: s.contacts_written,
    contacts_merged: s.contacts_merged,
    no_signature: s.no_signature,
    junk_people: s.junk_people,
    no_channel_persons: s.no_channel_persons,
    own_channels_dropped: s.own_channels_dropped,
    freemail_senders: s.freemail_senders,
    unattributed: s.unattributed,
    companies_created: s.companies_created,
    missing_raw: s.missing_raw,
    region_unknown: s.region_unknown,
    ambiguous: s.ambiguous,
    model_calls: s.model_calls,
    queue_empty: s.queue_empty,
    errors: s.errors.slice(0, 30),
  };
}

/**
 * X46.9 — /api/workers/signature-mine. The mail miner reads the envelope and
 * stops: 22,453 messages carry mined_at while the person — name, direct
 * line, mobile — sits in the signature block of the R2 body, never parsed.
 * This worker pages that backlog (mined_at set, mine_signature_at null,
 * raw_ref present), cuts the signature deterministically, extracts the
 * signing person with ONE bounded call, and writes person-level contacts
 * with source='signature_mining' attributed to the sending company.
 *
 * Nightly off-peak (41 2 * * *): a run drains up to `limit` messages per
 * tenant inside the 240 s budget; the backlog marker (mine_signature_at)
 * makes every run idempotent, so the queue only ever shrinks. A manual POST
 * with {tenant_id, limit} drains a single desk faster.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = (await req.json().catch(() => ({}))) as { tenant_id?: string; limit?: number };
  const tenantId = typeof body.tenant_id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.tenant_id) ? body.tenant_id : undefined;
  const limit = typeof body.limit === "number" && body.limit >= 1 ? Math.floor(body.limit) : undefined;
  try {
    const stats = await withHeartbeat(
      "signature-mine",
      () => mineSignatures(supabaseAdmin(), { ...(tenantId ? { tenantId } : {}), ...(limit ? { limit } : {}) }),
      signatureMap,
    );
    return NextResponse.json({ status: "ok", ...summarize(stats) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

/** Vercel Cron calls GET with Authorization: Bearer $CRON_SECRET. */
export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "", cronSecret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const stats = await withHeartbeat("signature-mine", () => mineSignatures(supabaseAdmin(), {}), signatureMap);
    return NextResponse.json({ status: "ok", ...summarize(stats) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
