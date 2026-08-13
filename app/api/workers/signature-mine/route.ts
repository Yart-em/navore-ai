import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { fireWorker } from "@/lib/ops/dispatch";
import { mineSignatures, signatureMineChainBody, type SignatureMineStats } from "@/lib/contacts/signature-mining";

export const runtime = "nodejs";
export const maxDuration = 300;

/** X48.2: the caller's time budget, clamped to maxDuration−20 s — the last
 *  20 s belong to the marking writes and the chain dispatch. */
const MAX_DEADLINE_MS = maxDuration * 1000 - 20_000;

// X11.2 heartbeat projection: claimed = messages claim-stamped this run,
// processed = messages whose signature pass completed (yielded people or
// honestly empty); the no-yield counters ride the response, not the error
// rail — they are outcomes, not failures. X48.2: deadline_hit/queue_empty
// ride the persisted stats blob (a deadline stop is an outcome, not an
// error); claimed/processed keep their meaning, so the projection stays
// coherent unchanged.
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
    deadline_hit: s.deadline_hit,
    errors: s.errors.slice(0, 30),
  };
}

interface AimBody {
  tenant_id?: string;
  limit?: number;
  deadline_ms?: number;
  sender_domains?: unknown;
  message_ids?: unknown;
  chain_depth?: unknown;
}

function parseAim(body: AimBody) {
  const tenantId = typeof body.tenant_id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.tenant_id) ? body.tenant_id : undefined;
  const limit = typeof body.limit === "number" && body.limit >= 1 ? Math.floor(body.limit) : undefined;
  const deadlineMs = typeof body.deadline_ms === "number" && body.deadline_ms >= 1000
    ? Math.min(Math.floor(body.deadline_ms), MAX_DEADLINE_MS)
    : undefined;
  const senderDomains = Array.isArray(body.sender_domains)
    ? (body.sender_domains.filter((d): d is string => typeof d === "string").slice(0, 25) as string[])
    : undefined;
  const messageIds = Array.isArray(body.message_ids)
    ? (body.message_ids.filter((x): x is string => typeof x === "string").slice(0, 500) as string[])
    : undefined;
  const chainDepth = typeof body.chain_depth === "number" && body.chain_depth >= 0 ? Math.floor(body.chain_depth) : 0;
  return {
    opts: {
      ...(tenantId ? { tenantId } : {}),
      ...(limit ? { limit } : {}),
      ...(deadlineMs ? { deadlineMs } : {}),
      ...(senderDomains?.length ? { senderDomains } : {}),
      ...(messageIds?.length ? { messageIds } : {}),
    },
    aim: { tenantId, limit, deadlineMs, senderDomains, messageIds },
    chainDepth,
  };
}

/**
 * X46.9 — /api/workers/signature-mine. The mail miner reads the envelope and
 * stops: 22,453 messages carry mined_at while the person — name, direct
 * line, mobile — sits in the signature block of the R2 body, never parsed.
 * This worker pages that backlog (mined_at set, mine_signature_at null,
 * raw_ref present), cuts the signature deterministically, extracts the
 * signing people BATCHED (one schema-forced call per ≤10 blocks, X48.2),
 * and writes person-level contacts with source='signature_mining'
 * attributed to the sending company.
 *
 * X48.2 — the worker can now be AIMED and it can FINISH:
 *  - POST accepts sender_domains[] (SQL-side sender suffix match) and
 *    message_ids[] — an aimed POST processes ONLY matching messages,
 *    newest first (created_at DESC; fresh signatures are current people).
 *    The board's contact pick fires this for a shortlist company with no
 *    named human (X42.8/X42.35 — the read path is the real trigger).
 *  - deadline_ms is honoured up to maxDuration−20 s; when the queue remains
 *    after a run the worker SELF-CHAINS (ownership-directory precedent,
 *    signatureMineChainBody carries the aim) — the backlog drains in nights,
 *    not months. The nightly cron (41 2 * * *) stays as sweep-up only.
 *  - deadline_hit and queue_empty are both reported, and are never both
 *    true (the silent-zero family).
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = (await req.json().catch(() => ({}))) as AimBody;
  const { opts, aim, chainDepth } = parseAim(body);
  try {
    const stats = await withHeartbeat("signature-mine", () => mineSignatures(supabaseAdmin(), opts), signatureMap);
    // X48.2: the queue remains → fire the next slice carrying the SAME aim
    // (timeout-confirmed dispatch; the chained invocation runs untethered)
    const next = signatureMineChainBody(stats, aim, chainDepth);
    let chained = false;
    if (next) {
      const fire = await fireWorker(process.env.APP_ORIGIN ?? req.nextUrl.origin, secret, "/api/workers/signature-mine", next);
      chained = fire.dispatched;
    }
    return NextResponse.json({ status: "ok", ...summarize(stats), chained });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

/** Vercel Cron calls GET with Authorization: Bearer $CRON_SECRET. The cron is
 *  the sweep-up (X48.2): unaimed, full backlog, self-chaining until drained. */
export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "", cronSecret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const stats = await withHeartbeat("signature-mine", () => mineSignatures(supabaseAdmin(), {}), signatureMap);
    const next = signatureMineChainBody(stats, {}, 0);
    let chained = false;
    if (next) {
      // the chain hops authenticate with the ingest secret, not the cron one
      const ingestSecret = process.env.INGEST_WEBHOOK_SECRET;
      if (ingestSecret) {
        const fire = await fireWorker(process.env.APP_ORIGIN ?? req.nextUrl.origin, ingestSecret, "/api/workers/signature-mine", next);
        chained = fire.dispatched;
      }
    }
    return NextResponse.json({ status: "ok", ...summarize(stats), chained });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
