import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { runEmailSync, miningTenantsAfterSync, type SyncStats } from "@/lib/email/sync";
import { fireWorker } from "@/lib/ops/dispatch";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * /api/workers/email-sync — X42.29: the standing live email source, cron every minute.
 * Per ACTIVE email channel_account: folder-tiered delta-sync (flat + spam
 * every cycle; full rotation every 10th), items through the SAME idempotent
 * ingest path, per-folder high-water marks on channel_accounts.sync_state,
 * and the X42.24(c) hot path fired from inside the loop (the webhook's
 * thread-trigger is dead in production — this replaces it).
 * Self-chains when the account set overruns the budget — the first corpus
 * run is bigger than a minute.
 */

const SYNC_BUDGET_MS = 240_000;

const syncMap = (all: SyncStats[]) => ({
  claimed: all.reduce((s, r) => s + r.items_seen, 0),
  processed: all.reduce((s, r) => s + r.ingested, 0),
  errors: all.flatMap((r) => r.errors.map((e) => `${r.account_id.slice(0, 8)}: ${e}`)).slice(0, 10),
});

async function syncAccounts(req: NextRequest, accountIds: string[] | null): Promise<{ runs: SyncStats[]; remaining: string[] }> {
  const db = supabaseAdmin();
  let ids = accountIds;
  if (!ids) {
    const { data, error } = await db
      .from("channel_accounts")
      .select("provider_account_id")
      .eq("channel", "email")
      .eq("status", "active")
      .limit(50);
    if (error) throw new Error(`account scan: ${error.message}`);
    ids = (data ?? []).map((r) => r.provider_account_id as string);
  }
  const runs: SyncStats[] = [];
  const remaining: string[] = [];
  const deadline = Date.now() + SYNC_BUDGET_MS;
  for (const id of ids) {
    if (Date.now() >= deadline) { remaining.push(id); continue; }
    try {
      runs.push(await runEmailSync(id, {
        db,
        deadlineMs: Math.max(0, deadline - Date.now()),
        hotEnv: { origin: process.env.APP_ORIGIN ?? req.nextUrl.origin, secret: process.env.INGEST_WEBHOOK_SECRET! },
      }));
    } catch (e) {
      runs.push({
        account_id: id, tenant_id: "", cycles: 0, folders_swept: [], pages: 0,
        items_seen: 0, ingested: 0, duplicates: 0, unassigned: 0, hot_fired: 0,
        page_cap_hits: [], errors: [(e as Error).message],
      });
    }
  }
  return { runs, remaining };
}

async function respond(req: NextRequest, accountIds: string[] | null) {
  let remaining: string[] = [];
  const runs = await withHeartbeat("email-sync", async () => {
    const r = await syncAccounts(req, accountIds);
    remaining = r.remaining;
    return r.runs;
  }, syncMap);
  let chained: { dispatched: boolean; detail: string } | null = null;
  if (remaining.length) {
    try {
      const res = await fetch(`${process.env.APP_ORIGIN ?? req.nextUrl.origin}/api/workers/email-sync`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ingest-secret": process.env.INGEST_WEBHOOK_SECRET! },
        body: JSON.stringify({ account_ids: remaining }),
        signal: AbortSignal.timeout(5_000),
      });
      chained = { dispatched: true, detail: `http ${res.status}` };
    } catch (e) {
      const timeout = /abort|timeout/i.test((e as Error).name + " " + (e as Error).message);
      chained = timeout
        ? { dispatched: true, detail: "dispatch confirmed by timeout — the remainder runs untethered" }
        : { dispatched: false, detail: (e as Error).message.slice(0, 120) };
    }
  }
  // X55.6: the mining residual duties (mined_at marker, suppression writes,
  // contact materialization) are THIS cascade's event-fired step now — the
  // hourly mine-mailbox cron is dead. New mail landed → that tenant's mining
  // fires (tenant-scoped, the 5 s dispatch doctrine); zero ingest → no fire.
  // The mining run's own extract parity fire (X42.25c) chains on from there.
  const miningTenants = miningTenantsAfterSync(runs);
  let miningFired: { tenant_id: string; dispatched: boolean; detail: string }[] | null = null;
  if (miningTenants.length) {
    const origin = process.env.APP_ORIGIN ?? req.nextUrl.origin;
    const secret = process.env.INGEST_WEBHOOK_SECRET;
    miningFired = [];
    for (const tenant_id of miningTenants) {
      if (!secret) {
        miningFired.push({ tenant_id, dispatched: false, detail: "INGEST_WEBHOOK_SECRET unset — the mining step could not be dispatched (named, never silent)" });
        continue;
      }
      const fired = await fireWorker(origin, secret, "/api/workers/mine-mailbox", { tenant_id });
      miningFired.push({ tenant_id, ...fired });
    }
  }
  return NextResponse.json({
    status: "ok",
    accounts: runs.map((r) => ({
      account_id: r.account_id, cycle: r.cycles, folders_swept: r.folders_swept, pages: r.pages,
      items_seen: r.items_seen, ingested: r.ingested, duplicates: r.duplicates, unassigned: r.unassigned,
      hot_fired: r.hot_fired, page_cap_hits: r.page_cap_hits, errors: r.errors.slice(0, 5),
    })),
    ...(miningFired ? { mining_fired: miningFired } : {}),
    ...(remaining.length ? { remaining_accounts: remaining.length, chained } : {}),
  });
}

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const Body = z.object({ account_id: z.string().optional(), account_ids: z.array(z.string()).max(50).optional() });
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "invalid body" }, { status: 400 });
  try {
    return await respond(req, parsed.data.account_ids ?? (parsed.data.account_id ? [parsed.data.account_id] : null));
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
    return await respond(req, null);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
