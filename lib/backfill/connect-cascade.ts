/**
 * X27.6 — the connect hook. When ANY source connects (email, WhatsApp,
 * Telegram, future channels), the platform runs — with no manual trigger —
 * the sequence: (1) channel-aware history backfill through the standard
 * ingest (senders stamped, suppression enforced at the door); (2) the
 * X27/X28 mining cascade over the ingested corpus; (3) X29 resolution of
 * the survivors. Thereafter the path applies only to new inbound from
 * non-blacklisted senders. The per-message evidence lane (X29 evidence) is
 * a SEPARATE, explicitly-invoked process and is never implied by connect.
 *
 * Mechanics: one bounded slice per invocation, chained over HTTP.
 *  - backfill: CASCADE_BACKFILL_PAGES pages per slice; chains to itself
 *    until `reached_since`, then to mine.
 *  - mine: one cursor-bounded run per slice; chains to itself while it is
 *    still making progress (messages_scanned > 0), then to resolve.
 *  - resolve: CASCADE_RESOLVE_LIMIT candidates per slice; chains while full,
 *    then completes. The hourly crons backstop mine/resolve; the audit
 *    ledger carries every transition, so a broken chain is diagnosable.
 *
 * Dispatch doctrine (chat-turn, 2026-07-29): an awaited fetch that TIMES
 * OUT means the next invocation is dispatched and running — the 202 rule:
 * "a promise needs a dispatched request, not a hope". An immediate ERROR
 * means it never dispatched: named in the result and the audit ledger,
 * never silently dropped.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "crypto";
import { appendAuditLog } from "@/lib/audit";
import { runBackfill, type BackfillStats } from "@/lib/backfill/unipile-history";
import { runMining, type MineStats } from "@/lib/mining/mine";
import { runExtractionBatch, type BatchStats as ExtractBatchStats } from "@/lib/pipeline/extract";
import { runGraphUpdate, type GraphStats } from "@/lib/mining/graph";
import { runCounterpartyResolve, type ResolveStats } from "@/lib/mining/resolve";

export type CascadeStage = "backfill" | "mine" | "extract" | "graph" | "resolve";

export const CASCADE_BACKFILL_PAGES = 10; // 1,000 events per slice
export const CASCADE_RESOLVE_LIMIT = 25;
/**
 * X42.13: the corpus defines the bound, not the cap — a 16k-message mailbox
 * is ~55 mine slices plus extract/graph/resolve slices, all within the
 * connect-time hour. The cap stays only as the runaway guard, at 200.
 */
export const CASCADE_MAX_DEPTH = 200;
export const CASCADE_DEDUP_MINUTES = 30; // one chain per account per window
export const CASCADE_PATH = "/api/workers/connect-cascade";
/** See the dispatch doctrine above: within the window an answer means the
 *  next stage already ran (fast stages answer); a timeout means dispatched. */
const DISPATCH_CONFIRM_MS = 5_000;

export interface CascadeStats {
  run_id: string;
  account_id: string;
  tenant_id: string | null;
  stage: CascadeStage;
  depth: number;
  /** Set when a guard stopped the run before any work (with the reason). */
  skipped: string | null;
  /** The next invocation fired, if any. */
  chained: CascadeStage | null;
  /** Set when a chain link failed to dispatch — the reason, never silent. */
  interrupted: string | null;
  backfill: BackfillStats | null;
  mine: { messages_scanned: number; survivors: number; model_calls: number } | null;
  /** X42.13: the extract stage's slice (chains until the eligible queue is empty). */
  extract: { claimed: number; evidence_written: number; held_unmined: number; queue_empty: boolean } | null;
  graph: { evidence_scanned: number; links_written: number; fresh_orders: number } | null;
  resolve: { candidates: number; resolved: number; model_calls: number } | null;
}

export interface CascadeRunners {
  backfill: (accountId: string, o: { maxPages: number }) => Promise<BackfillStats>;
  mine: (tenantId: string) => Promise<MineStats>;
  /** X42.13: one loop-mode slice of the gated extract lane, tenant-scoped. */
  extract: (tenantId: string) => Promise<ExtractBatchStats>;
  graph: (tenantId: string) => Promise<GraphStats>;
  resolve: (tenantId: string, limit: number) => Promise<ResolveStats>;
}

export interface CascadeOpts {
  accountId: string;
  stage?: CascadeStage;
  runId?: string;
  depth?: number;
  /** Bypass the dedup window (ops re-trigger). */
  force?: boolean;
  /** Where chain links are POSTed — the route passes APP_ORIGIN (trusted),
   *  never a request-Host derivative on a public surface. */
  origin: string;
  secret: string;
  fetchImpl?: typeof fetch;
  runners?: CascadeRunners;
  audit?: typeof appendAuditLog;
  now?: () => Date;
}

const realRunners: CascadeRunners = {
  backfill: (accountId, o) => runBackfill(accountId, { maxPages: o.maxPages }),
  mine: (tenantId) => runMining(tenantId),
  // X42.13: loop-mode slice, tenant-scoped, 16-wide inside the 240 s budget —
  // the connect-time digestion engine, not the hourly trickle's pace.
  extract: (tenantId) => runExtractionBatch(25, { loop: true, deadlineMs: 240_000, tenantId }),
  graph: (tenantId) => runGraphUpdate(tenantId, undefined, { deadlineMs: 240_000 }),
  resolve: (tenantId, limit) => runCounterpartyResolve(tenantId, limit),
};

const AUDIT_PREFIX = "channel_account.connect_cascade";

/** POST one chain link. Dispatched-or-named, per the doctrine. */
async function fireChainLink(
  opts: CascadeOpts,
  next: { account_id: string; stage: CascadeStage; run_id: string; depth: number },
): Promise<{ dispatched: boolean; detail: string }> {
  const fetcher = opts.fetchImpl ?? fetch;
  try {
    const res = await fetcher(`${opts.origin}${CASCADE_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ingest-secret": opts.secret },
      body: JSON.stringify(next),
      signal: AbortSignal.timeout(DISPATCH_CONFIRM_MS),
    });
    // A full answer inside the window: the next stage already ran (fast
    // stages — an idle mine answers in well under a second). Either way the
    // link landed.
    return { dispatched: true, detail: `http ${res.status}` };
  } catch (e) {
    const timeout = /abort|timeout/i.test((e as Error).name + " " + (e as Error).message);
    if (timeout) return { dispatched: true, detail: "dispatch confirmed by timeout — the next stage runs untethered" };
    return { dispatched: false, detail: (e as Error).message.slice(0, 200) };
  }
}

export async function runConnectCascade(db: SupabaseClient, opts: CascadeOpts): Promise<CascadeStats> {
  const stage: CascadeStage = opts.stage ?? "backfill";
  const depth = opts.depth ?? 0;
  const runId = opts.runId ?? randomUUID();
  const now = opts.now ?? (() => new Date());
  const audit = opts.audit ?? appendAuditLog;
  const runners = opts.runners ?? realRunners;
  const stats: CascadeStats = {
    run_id: runId, account_id: opts.accountId, tenant_id: null,
    stage, depth, skipped: null, chained: null, interrupted: null,
    backfill: null, mine: null, extract: null, graph: null, resolve: null,
  };

  // The account decides the tenant — and whether it may cascade at all.
  const { data: account, error: acctErr } = await db
    .from("channel_accounts")
    .select("tenant_id, status")
    .eq("provider", "unipile")
    .eq("provider_account_id", opts.accountId)
    .maybeSingle();
  if (acctErr) throw new Error(`connect-cascade account read: ${acctErr.message}`);
  if (!account) {
    stats.skipped = "unknown account — nothing to cascade";
    return stats;
  }
  stats.tenant_id = account.tenant_id as string;
  if (account.status !== "active") {
    stats.skipped = `account status is ${account.status} — only active accounts cascade (a revoked connection asked us to stop reading)`;
    return stats;
  }

  // Dedup: one chain per account per window. Chain links carry depth > 0 and
  // are never deduped — only STARTS are (Unipile may notify more than once).
  if (depth === 0) {
    if (!opts.force) {
      const cutoff = new Date(now().getTime() - CASCADE_DEDUP_MINUTES * 60_000).toISOString();
      const { data: recent, error: dedupErr } = await db
        .from("audit_log")
        .select("id, created_at, tool_call")
        .eq("tenant_id", stats.tenant_id)
        .eq("actor", `${AUDIT_PREFIX}.started`)
        .gte("created_at", cutoff)
        .limit(5);
      if (dedupErr) throw new Error(`connect-cascade dedup read: ${dedupErr.message}`);
      const dupe = (recent ?? []).find(
        (r) => (r.tool_call as { provider_account_id?: unknown })?.provider_account_id === opts.accountId,
      );
      if (dupe) {
        stats.skipped = `cascade already started at ${(dupe as { created_at?: string }).created_at} (dedup window ${CASCADE_DEDUP_MINUTES}m — force:true overrides)`;
        return stats;
      }
    }
    await audit(db, `${AUDIT_PREFIX}.started`, {
      run_id: runId, tenant_id: stats.tenant_id, provider_account_id: opts.accountId,
      ...(opts.force ? { forced: true } : {}),
    });
  }

  // ── stage work (X42.13: mine → gate/extract → graph → resolve, self-chained) ──
  let next: CascadeStage | null = null;
  if (stage === "backfill") {
    stats.backfill = await runners.backfill(opts.accountId, { maxPages: CASCADE_BACKFILL_PAGES });
    next = stats.backfill.reached_since ? "mine" : "backfill";
  } else if (stage === "mine") {
    const m = await runners.mine(stats.tenant_id);
    stats.mine = { messages_scanned: m.messages_scanned, survivors: m.survivors, model_calls: m.model_calls };
    // The cursor persists progress — another slice while there is progress,
    // the gate/extract stage once the corpus is mined (mining has judged
    // every sender BEFORE extraction runs — the X27.6 ordering, and the
    // gate-hold re-evaluation at connect time falls out of it for free).
    next = m.messages_scanned > 0 ? "mine" : "extract";
  } else if (stage === "extract") {
    const x = await runners.extract(stats.tenant_id);
    stats.extract = {
      claimed: x.claimed, evidence_written: x.evidence_written,
      held_unmined: x.held_unmined ?? 0, queue_empty: x.queue_empty === true,
    };
    // chain while the eligible queue has rows the budget didn't reach
    next = x.queue_empty === true ? "graph" : "extract";
  } else if (stage === "graph") {
    const g = await runners.graph(stats.tenant_id);
    stats.graph = {
      evidence_scanned: g.evidence_scanned,
      links_written: g.links_written + g.links_refreshed,
      fresh_orders: (g.fresh_orders_written ?? 0) + (g.fresh_orders_refreshed ?? 0),
    };
    next = g.evidence_scanned > 0 ? "graph" : "resolve";
  } else {
    const r = await runners.resolve(stats.tenant_id, CASCADE_RESOLVE_LIMIT);
    stats.resolve = { candidates: r.candidates, resolved: r.resolved, model_calls: r.model_calls };
    next = r.resolved >= CASCADE_RESOLVE_LIMIT ? "resolve" : null;
  }

  // ── chain or finish ──
  if (next === null) {
    await audit(db, `${AUDIT_PREFIX}.completed`, {
      run_id: runId, tenant_id: stats.tenant_id, provider_account_id: opts.accountId, stage, depth,
    });
    return stats;
  }
  if (depth + 1 >= CASCADE_MAX_DEPTH) {
    stats.interrupted = `max depth ${CASCADE_MAX_DEPTH} reached at stage ${stage} — the hourly crons continue mine/resolve; re-trigger backfill manually if pages remain`;
    await audit(db, `${AUDIT_PREFIX}.interrupted`, {
      run_id: runId, tenant_id: stats.tenant_id, provider_account_id: opts.accountId, stage, depth, reason: "max_depth",
    });
    return stats;
  }

  await audit(db, `${AUDIT_PREFIX}.stage`, {
    run_id: runId, tenant_id: stats.tenant_id, provider_account_id: opts.accountId,
    stage, depth, next,
    ...(stage === "backfill" && stats.backfill ? { ingested: stats.backfill.ingested, events_seen: stats.backfill.events_seen, reached_since: stats.backfill.reached_since } : {}),
  });
  const link = await fireChainLink(opts, {
    account_id: opts.accountId, stage: next, run_id: runId, depth: depth + 1,
  });
  if (link.dispatched) {
    stats.chained = next;
  } else {
    stats.interrupted = `chain to ${next} failed to dispatch: ${link.detail} — the hourly crons continue mine/resolve; re-trigger for backfill`;
    await audit(db, `${AUDIT_PREFIX}.interrupted`, {
      run_id: runId, tenant_id: stats.tenant_id, provider_account_id: opts.accountId, stage, depth, reason: link.detail,
    });
  }
  return stats;
}

/**
 * The trigger half, for the connect callback: fire the first invocation.
 * The caller passes APP_ORIGIN + the worker secret (server-side only — the
 * callback is a PUBLIC route, and a request-Host derivative would hand the
 * secret to a forged Host header).
 */
export async function triggerConnectCascade(opts: {
  origin: string;
  secret: string;
  accountId: string;
  /** X42.13: any backfill fires the chain at mine (its pull just ran). */
  stage?: CascadeStage;
  fetchImpl?: typeof fetch;
}): Promise<{ dispatched: boolean; detail: string }> {
  return fireChainLink(
    { origin: opts.origin, secret: opts.secret, accountId: opts.accountId, fetchImpl: opts.fetchImpl },
    { account_id: opts.accountId, stage: opts.stage ?? "backfill", run_id: randomUUID(), depth: 0 },
  );
}
