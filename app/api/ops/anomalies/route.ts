import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { excludePrivate, quarantineWindows } from "@/lib/ops/rates";
import { loadPrivateDenylist } from "@/lib/ops/auth";
import { authenticateOperator, fetchAllComplete, fetchAllPrivate, fetchUpTo, logOpsView, privateDenylist } from "@/lib/ops/auth";
import { appendAuditLog } from "@/lib/audit";
import { numberParam } from "@/lib/http-query";
import {
  detectWorkerSilent,
  detectWorkerDry,
  detectPoolConcurrency,
  POOLED_LANES,
  detectExtractionFailureSpike,
  detectQuarantineSpike,
  detectIngestSilence,
  detectReleaseLag,
  detectCopilotDegraded,
  detectPoolIdentity,
  detectLiveExtractLag,
  detectExtractStarved,
  detectAuthAnomaly,
  detectOutreachAnomaly,
  detectCanaryRed,
  detectFlowStall,
  detectKeyGrantLost,
  detectReceiptsFlowing,
  detectPartitionRunway,
  PARTITIONED_TABLES,
  foldIncidents,
  OPS_DETECTORS,
  type OpsDetector,
  type OpsEvent,
  type OpsIncident,
  type OpsKind,
  type RateWindow,
  type IngestAccountInput,
  type WorkerRunRow,
  type WorkerSilenceInput,
  type WorkerDryInput,
  type UnreleasedContributionRow,
  type CopilotDegradedInput,
  type FlowStallInput,
} from "@/lib/ops/detect";
import { OPS_PAGE_MIN_SEVERITY, INGEST_SILENCE_MIN_BASELINE_HOURS, COPILOT_DEGRADED_BASELINE_DAYS, LIVE_EXTRACT_LIVE_WINDOW_HOURS, RECEIPTS_FLOWING_WINDOW_HOURS } from "@/lib/ops/thresholds";
import { keyHealthSnapshot } from "@/lib/vendors/keys";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * `/api/ops/anomalies` — cockpit tab 5 (Market-Execution-SOW X11.3.5), and the
 * only writer of `ops_incidents` besides an operator's own ack.
 *
 * GET runs one DETECTION CYCLE: fetch the detector inputs, run the pure
 * detectors from `lib/ops/detect.ts`, fold this cycle's events into the open
 * incidents, upsert, auto-resolve what stopped firing, and return what is open.
 * POST acknowledges or resolves one incident, recording the operator.
 *
 * It follows `app/api/ops/tenants/route.ts` for the X11.1 rules — gate first,
 * `ops:view` before the first data query, metadata only — and adds the two that
 * are specific to a cockpit that WRITES:
 *
 *  1. AUTO-RESOLVE IS CONDITIONAL ON HAVING LOOKED. X11 acceptance #1 is "kill
 *     the cron → incident; restore → auto-resolves", so an incident whose
 *     condition stopped firing must clear itself. But "stopped firing" and "we
 *     could not tell" are different states, and only the first may clear an
 *     alarm. Every input fetch below therefore records whether it SUCCEEDED, and
 *     a detector whose inputs failed leaves its incidents exactly as they were.
 *     A cockpit that goes green during a database incident is worse than no
 *     cockpit: it is a cockpit that lies during precisely the event it exists
 *     for.
 *
 *  2. NOTHING EXCLUDED BY THE P&C RULE IS EVER COUNTED. X8.2 lets a desk mark a
 *     thread or a deal private; X11.1 says those rows and their derivatives do
 *     not appear in ops views "at all, even redacted". A COUNT is not a
 *     loophole — "4 rows past embargo" computed over rows a desk withdrew is
 *     both a wrong number (they are dark by the desk's own claim, not by our
 *     breach) and a disclosure that the desk has claimed P&C. So the exclusion
 *     is joined in on every counting path, and a failure to resolve it is fatal
 *     to that detector rather than silently treated as "nothing excluded".
 */

// ─────────────────────────────────────────────────────────────────────────────
// The cron registry
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Every worker that writes a heartbeat, with the cron expression `vercel.json`
 * schedules it on and the interval `worker_silent` takes 2× of.
 *
 * Written out rather than derived from `vercel.json` at runtime: a route that
 * reads a repo file at request time is a route that behaves differently once
 * bundled, and the failure mode — an empty registry — is a fleet of workers
 * that can never alarm, which reads as a healthy platform. The pin is a test
 * instead (`tests/ops-incidents.test.ts`): the cron strings must equal
 * `vercel.json`'s exactly, and the minutes must equal what the expression
 * means. A worker added to `vercel.json` and not to this list is CAUGHT there,
 * because the missing alarm is invisible everywhere else.
 *
 * `queue` is what "waiting for this worker" means, and it is null wherever this
 * route cannot count it EXACTLY. That is not laziness: `worker_dry` fires on
 * "processed 0 while the queue was non-empty", so a queue depth that is too low
 * mutes the detector permanently and one that is too high fires it forever. An
 * unknown queue is reported as unknown in the response and the worker is left
 * out of `worker_dry` — visible, rather than silently exempt.
 */
type QueueKind = "extract_backlog" | "release_overdue" | null;

interface WorkerReg {
  worker: string;
  cron: string;
  intervalMinutes: number;
  queue: QueueKind;
}

const WORKERS: readonly WorkerReg[] = [
  { worker: "extract",         cron: "*/5 * * * *",     intervalMinutes: 5,     queue: "extract_backlog" },
  { worker: "resolve",         cron: "*/15 * * * *",    intervalMinutes: 15,    queue: null },
  { worker: "anonymize",       cron: "57 * * * *",      intervalMinutes: 60,    queue: null },
  { worker: "detect-fixtures", cron: "11 * * * *",      intervalMinutes: 60,    queue: null },
  { worker: "watch",           cron: "17 * * * *",      intervalMinutes: 60,    queue: null },
  // X55.4: chain-watch is DELIBERATELY absent — the X44 chain relay it
  // resurrected is RETIRED (the loop drives the lane's phases; the loop-wake
  // sweep's stalled-running resurrection covers the platform-kill case). The
  // route stays as the manual door and is declared in the pipeline tab's
  // UNSCHEDULED_WORKERS (the X55.2/X55.6 precedent). A registry entry here
  // would watch a scheduler that never calls.
  { worker: "signals-fit",     cron: "47 3 * * 0",      intervalMinutes: 10080, queue: null },
  { worker: "calibration-fit", cron: "53 3 1 * *",      intervalMinutes: 43200, queue: null },
  { worker: "backtest-eval",   cron: "59 4 * * *",      intervalMinutes: 1440,  queue: null },
  { worker: "ais",             cron: "9,29,49 * * * *", intervalMinutes: 20,    queue: null },
  // X14.1: the discovery sweep. Distinct from `ais` (the verifier) — daily,
  // budget-capped by SWEEP_MAX_AREAS_PER_RUN, and its "queue" is the basin
  // rotation, not a table.
  { worker: "ais-sweep",       cron: "23 5 * * *",      intervalMinutes: 1440,  queue: null },
  // X42.34(ii): the rolling AIS feed. Its cron is PAUSED (88c0751, pool
  // recovery), so it is declared in UNSCHEDULED_WORKERS instead — this
  // registry must mirror vercel.json exactly or the overdue detector watches
  // a worker the scheduler never calls.
  { worker: "news-refresh",    cron: "41 */12 * * *",    intervalMinutes: 720,   queue: null },
  { worker: "outreach-send",   cron: "7 * * * *",       intervalMinutes: 60,    queue: null },
  { worker: "release",         cron: "13 * * * *",      intervalMinutes: 60,    queue: "release_overdue" },
  // A3: the vessel⇄contact graph + access-ledger publish (:29) advances a
  // per-tenant watermark — the queue is per-tenant state, so worker_dry's
  // heartbeat watch is the guard.
  // X55.6: mine-mailbox is DELIBERATELY absent — its hourly cron is dead
  // (redundant with email-sync since X42.29). The mining residual duties are
  // an EVENT-FIRED step of the email-sync cascade now (new mail → the tenant's
  // mining fires; zero ingest → no fire) and the route stays the on-demand
  // door. A registry entry here would watch a scheduler that never calls —
  // the pipeline tab's UNSCHEDULED_WORKERS names the gap instead (the X55.2
  // vessel-find precedent).
  { worker: "graph-update",    cron: "*/15 * * * *",    intervalMinutes: 15,    queue: null },
  // X35's vessel-find is DELIBERATELY absent (X55.2, Artem 2026-08-23): identity
  // resolution went demand-driven — the cron is dead, the ladder survives as the
  // on-demand instrument (a circle entry or a desk ask fires it). A registry
  // entry here would watch a scheduler that never calls — the pipeline tab's
  // UNSCHEDULED_WORKERS names the gap instead.
  // X37.2: the reply-resolution worker — chips, tombstones, referrals, and
  // the pending→unresponsive decay (never against a thread that ends on
  // THEIR message).
  { worker: "reply-resolve",   cron: "39 * * * *",      intervalMinutes: 60,    queue: null },
  // X29: counterparty role resolution (X38-pooled at RESOLVE_POOL=16).
  { worker: "counterparty-resolve", cron: "45 * * * *", intervalMinutes: 60,    queue: null },
  // X42.19(d): F9's nightly derivation — the trigger that never fired until
  // the cron landed (the capability's derive-on-first-read covers the day).
  { worker: "client-profile",   cron: "47 3 * * *",     intervalMinutes: 1440,  queue: null },
  // X42.29: the standing live email source — every minute, self-chaining on
  // overrun. Its silence is the desk going deaf, so the 2× rule fits exactly.
  { worker: "email-sync",      cron: "*/5 * * * *",     intervalMinutes: 5,     queue: null },
  // X42.33(s): the company-link backfill — weekly over the existing book's
  // unlinked contacts, biggest lane first. Its backlog IS countable
  // (contacts.company_id null), but company_link_backlog() also filters to
  // those carrying an email, so a plain count would overstate the queue and
  // pin worker_dry on forever — reported unknown rather than wrong.
  { worker: "company-link-backfill", cron: "37 4 * * 1", intervalMinutes: 10080, queue: null },
  // X46.9: the signature-mining pass — nightly off-peak over the mined-but-
  // never-signature-read backlog (mine_signature_at null). Its queue IS
  // countable and rides /api/ops/pipeline's QUEUES; here the heartbeat watch
  // is the guard (the pre-X55.6 parity shape mine-mailbox carried).
  { worker: "signature-mine",  cron: "41 2 * * *",      intervalMinutes: 1440,  queue: null },
  // X46.4: the bulugo hub-price poll. A silent refresh does NOT read as a
  // dead feed at 2×3h — prices age into the labelled last-known band first
  // (12h), so the alarm watches the heartbeat while the read path names the age.
  { worker: "bunker-refresh",  cron: "13 */3 * * *",    intervalMinutes: 180,   queue: null },
  // X51.2: the resolution loop's wake dispatcher. Its queue IS countable —
  // parked loops whose timer is due — and rides /api/ops/pipeline's QUEUES;
  // here the heartbeat watch is the guard, because a dead wake cron means
  // every parked resolution sleeps forever with nothing saying so.
  { worker: "loop-wake",       cron: "*/5 * * * *",     intervalMinutes: 5,     queue: null },
] as const;

// ─────────────────────────────────────────────────────────────────────────────
// Scan bounds
// ─────────────────────────────────────────────────────────────────────────────

/** Heartbeats pulled per worker. `worker_dry`'s escalation needs 4; 8 shows the streak has an end. */
const RUNS_PER_WORKER = 8;

/** The spike window and the trailing baseline it is compared against (disjoint). */
const SPIKE_WINDOW_HOURS = 6;
const SPIKE_BASELINE_HOURS = 72;

/**
 * Messages read for the two rate detectors. Truncation is NOT tolerated: a
 * partial baseline understates the trailing rate and manufactures a spike, and
 * a partial window understates the current one and hides a real campaign. Hit
 * the cap and both detectors are reported undetermined instead of guessing.
 */
const MESSAGE_SCAN = 20_000;
const EXTRACTION_RUN_SCAN = 20_000;
const PRIVATE_THREAD_SCAN = 5_000;

/**
 * `lib/pipeline/extract.ts` reclaims a run after `CLAIM_STALE_MS` (1h) and
 * dead-letters at `MAX_ATTEMPTS` (3). Both are private to that module, so they
 * are restated here with the reason rather than exported and coupled: this
 * route needs a definition of "this extraction FAILED", and the two states that
 * are unambiguously that are (a) claimed, never completed, past the stale
 * horizon and (b) dead-lettered. A run that is 10 minutes old and incomplete is
 * a run in progress, and counting it would make every busy hour look like an
 * outage.
 */
const EXTRACTION_STALE_MINUTES = 60;
const EXTRACTION_MAX_ATTEMPTS = 3;

/** Trailing window for an ingest account's "normal" traffic rate. */
const INGEST_TRAILING_HOURS = 168;

/** Ingest accounts resolved per cycle — each costs two queries. */
const INGEST_ACCOUNT_CAP = 200;

/** Overdue market rows examined per table. See the release-lag note on truncation. */
const RELEASE_SCAN = 2_000;

/** PostgREST `in.()` chunk — a URL, not a bind array. */
const IN_CHUNK = 200;

const INCIDENTS_DEFAULT = 200;
const INCIDENTS_MAX = 500;

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/**
 * The six detectors this route has inputs for. The other four in
 * `OPS_DETECTORS` are named in the response as unimplemented rather than being
 * quietly absent — a detector nobody wired looks exactly like a detector that
 * found nothing, and the whole doctrine of this file is that those must never
 * be the same shape on screen.
 */
const WIRED_DETECTORS: readonly OpsDetector[] = [
  "worker_silent", "worker_dry", "extraction_failure_spike",
  // X38 R8: the pooled lanes' observed_concurrency — a lane at 1 is an anomaly
  "pool_concurrency",
  "quarantine_spike", "ingest_silence", "release_lag",
  // X12.6: reads the chat-turn heartbeats written since the wrap landed.
  "copilot_degraded",
  "key_grant_lost",
  // the 2026-07-29 round: all four wired (auth:rejected counter, outreach
  // block rates, eval_runs regression, lean flow derivation)
  "auth_anomaly", "outreach_anomaly", "canary_red", "flow_stall",
  // X42.22: the own-pool identity completeness — the acceptance metric,
  // tab-only (a data-quality signal, not a desk-facing outage)
  "pool_identity",
  // X42.24(b): the live-lane SLA — oldest unextracted live inbound past 1 h
  "live_extract_lag",
  // X42.25(b): the mining→extraction deadlock, loud
  "extract_starved_by_mining",
  // X52.1: the receipt ledger watched for absence — sends with no receipts
  // over 48 h is the dead-leg signature, not a quiet desk
  "receipts_flowing",
  // X52.5: the monthly partition series ending < 120 days out — the
  // verify-applied 90-day runway warning, on a clock (tab-only: the fix is
  // one migration at human pace)
  "partition_runway",
];

// ─────────────────────────────────────────────────────────────────────────────
// Input gathering
// ─────────────────────────────────────────────────────────────────────────────

/** Why a detector could not be evaluated this cycle. Reported; never inferred as health. */
interface Undetermined {
  detector: OpsDetector;
  reason: string;
}

interface Gathered {
  events: OpsEvent[];
  /** Detectors whose inputs were fully resolved — ONLY these may auto-resolve. */
  determined: Set<OpsDetector>;
  undetermined: Undetermined[];
  /**
   * What a determined answer does NOT cover. Kept apart from `undetermined`
   * deliberately: that list gates auto-resolve and must mean exactly "this cycle
   * could not tell". Folding coverage notes into it would put permanent entries
   * in a list an operator reads as "something is wrong right now", and the two
   * would stop being distinguishable within a week.
   */
  caveats: Undetermined[];
  /** Per-worker queue depth as reported to the tab: `null` means "not counted here". */
  queueDepths: Record<string, number | null>;
}

const iso = (d: Date) => d.toISOString();
const chunksOf = <T,>(xs: T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};

/**
 * The P&C exclusion set, resolved ONCE and shared by every counting path.
 *
 * Two independent sources, because they are written by different routes and
 * neither implies the other (the same reasoning `/api/ops/tenants` records): a
 * thread flagged through the chat hatch — whose cascade to the deal rows can
 * partially fail, as `PATCH /api/chat/threads` says in its own response — and a
 * row flagged directly through `/api/market/private` with no thread at all.
 *
 * `privateDenylist()` is `lib/ops/auth.ts`'s, so this route and the tenants view
 * cannot drift about what "private" reaches. Its sibling `isPrivateDerivative()`
 * is deliberately NOT used: it scans an `audit_log` payload, and this route
 * reads no ledger rows. Applying an audit-shaped filter to a market row would
 * be a confidentiality control that only looks like one.
 *
 * Throws on failure. A denylist short by the rows we could not read is worse
 * than none, because everything downstream would then filter with it and report
 * the result as filtered.
 */

/**
 * Run every detector whose inputs this route can fetch, and record — per
 * detector — whether the inputs were actually resolved.
 *
 * Each block is independently guarded. One broken table must not blank the
 * whole cockpit: a dead `messages` partition should cost the two rate detectors
 * and nothing else, and `worker_silent` — the alarm most likely to be the
 * reason someone opened this page — must survive everything around it failing.
 */
async function gather(db: SupabaseClient, now: Date, denylist: Set<string>): Promise<Gathered> {
  const events: OpsEvent[] = [];
  const determined = new Set<OpsDetector>();
  const undetermined: Undetermined[] = [];
  const caveats: Undetermined[] = [];
  const queueDepths: Record<string, number | null> = {};
  const miss = (detector: OpsDetector, reason: string) => undetermined.push({ detector, reason });
  const caveat = (detector: OpsDetector, reason: string) => caveats.push({ detector, reason });

  // ── heartbeats: worker_silent + the runs worker_dry folds over ────────────
  const runsByWorker = new Map<string, WorkerRunRow[]>();
  const lastFinished = new Map<string, string | null>();
  let heartbeatsOk = true;
  const heartbeatRes = await Promise.all(
    WORKERS.map((w) =>
      db.from("worker_runs")
        .select("worker, started_at, finished_at, rows_claimed, rows_processed, rows_failed, stats")
        .eq("worker", w.worker)
        .order("started_at", { ascending: false })
        .limit(RUNS_PER_WORKER),
    ),
  );
  heartbeatRes.forEach((res, i) => {
    const w = WORKERS[i];
    if (res.error) {
      heartbeatsOk = false;
      miss("worker_silent", `worker_runs read failed for ${w.worker}: ${res.error.message}`);
      // verify NEW-2: the X38 detector must not vanish silently with the
      // read — an unread heartbeat is undetermined, never green
      miss("pool_concurrency", `worker_runs read failed for ${w.worker}: ${res.error.message}`);
      return;
    }
    const rows = (res.data ?? []) as (WorkerRunRow & { finished_at: string | null })[];
    // `detect.ts` takes runs OLDEST → NEWEST; the query is newest-first because
    // that is what the index serves.
    runsByWorker.set(w.worker, [...rows].reverse());
    lastFinished.set(w.worker, rows[0]?.finished_at ?? null);
  });

  if (heartbeatsOk) {
    const silenceInputs: WorkerSilenceInput[] = WORKERS.map((w) => ({
      worker: w.worker,
      cronIntervalMinutes: w.intervalMinutes,
      lastFinishedAt: lastFinished.get(w.worker) ?? null,
      // NOTHING RECORDS A DEPLOY TIME. `expectedSince` is honestly null rather
      // than faked from the oldest heartbeat (which would be circular: a worker
      // that never ran has none) or from `now` (which would make every
      // never-ran worker permanently not-yet-due). `detectWorkerSilent` has a
      // designed branch for this and reports it at severity 1 — visible, not
      // paging — which is the correct weight for "the condition is real, the
      // evidence for 'should have run by now' is not".
      expectedSince: null,
    }));
    events.push(...detectWorkerSilent(silenceInputs, now));
    determined.add("worker_silent");
  }

  // ── copilot_degraded (X12.6): the chat-turn heartbeats' memory-only rate ──
  try {
    const { data: chatRuns, error: chatRunsErr } = await db.from("worker_runs")
      .select("started_at, rows_failed")
      .eq("worker", "chat-turn")
      .gte("started_at", new Date(now.getTime() - (COPILOT_DEGRADED_BASELINE_DAYS + 1) * 86_400_000).toISOString())
      .order("started_at", { ascending: false })
      .limit(2000);
    if (chatRunsErr) {
      miss("copilot_degraded", `worker_runs chat-turn read failed: ${chatRunsErr.message}`);
    } else if ((chatRuns ?? []).length >= 2000) {
      // Truncated input, undetermined detector — the route's own doctrine:
      // a rate computed over a recent-biased tail is a guess, and
      // `determined` (which drives auto-resolve) must never rest on one.
      miss("copilot_degraded", `chat-turn read hit the 2000-row cap over 8d — the baseline window is truncated; not evaluated this cycle`);
    } else {
      events.push(...detectCopilotDegraded((chatRuns ?? []) as CopilotDegradedInput[], now));
      determined.add("copilot_degraded");
    }
  } catch (e) {
    miss("copilot_degraded", (e as Error).message);
  }

  // ── pool_identity (X42.22, re-scoped by X55.2): identity completeness of
  //    BOARD members — the open_tonnage_current rows a live order's circle can
  //    actually serve (heard ≤10 d, declared window unexpired — the view's own
  //    gates), never every row the pool heard. Demand-driven identity means a
  //    hull no board can surface is nobody's resolution job. The old 30-day
  //    pool-wide number survives below as a labeled context line. ──
  try {
    const { data: boardRows, error: boardErr } = await db.from("open_tonnage_current")
      .select("tenant_id, imo, dwt")
      .limit(5000);
    if (boardErr) {
      miss("pool_identity", `open_tonnage_current read failed: ${boardErr.message}`);
    } else if ((boardRows ?? []).length >= 5000) {
      miss("pool_identity", "board read hit the 5000-row cap — the completeness rate would be a guess; not evaluated this cycle");
    } else {
      const perTenant = new Map<string, { tenant_id: string; total: number; with_identity: number }>();
      for (const r of boardRows ?? []) {
        const t = r.tenant_id as string;
        const acc = perTenant.get(t) ?? { tenant_id: t, total: 0, with_identity: 0 };
        acc.total++;
        // the view's vessels join supplies dwt — identity = imo AND a
        // resolvable dwt, the same typed columns the matcher reads
        if (r.imo != null && r.dwt != null) acc.with_identity++;
        perTenant.set(t, acc);
      }
      events.push(...detectPoolIdentity([...perTenant.values()].map((r) => ({ ...r, scope: "board" })), now));
      determined.add("pool_identity");
    }
  } catch (e) {
    miss("pool_identity", (e as Error).message);
  }
  // the pool-wide number, kept as a clearly-labeled SECOND line (the pre-X55.2
  // scope the backfill worker answered to) — context for the board-scoped
  // target, never the target itself.
  try {
    const { data: facetRows, error: facetErr } = await db.from("evidence_facets")
      .select("tenant_id, imo")
      .eq("fact_type", "open_tonnage")
      .gte("window_to", new Date(now.getTime() - 30 * 86_400_000).toISOString())
      .limit(5000);
    if (facetErr) {
      caveat("pool_identity", `the pool-wide context line could not be computed: evidence_facets read failed: ${facetErr.message}`);
    } else if ((facetRows ?? []).length >= 5000) {
      caveat("pool_identity", "the pool-wide context line hit the 5000-row cap — not reported this cycle (the board-scoped target stands)");
    } else {
      const imos = [...new Set((facetRows ?? []).map((r) => r.imo as number | null).filter((x): x is number => x != null))];
      const dwtByImo = new Map<number, number | null>();
      let vesselsFailed: string | null = null;
      if (imos.length) {
        const { data: vesselRows, error: vErr } = await db.from("vessels").select("imo, dwt").in("imo", imos).limit(5000);
        if (vErr) vesselsFailed = vErr.message;
        else for (const v of vesselRows ?? []) dwtByImo.set(v.imo as number, (v.dwt as number | null) ?? null);
      }
      if (vesselsFailed) {
        caveat("pool_identity", `the pool-wide context line could not be computed: vessels read failed: ${vesselsFailed}`);
      } else {
        const poolTotal = (facetRows ?? []).length;
        const poolIdentified = (facetRows ?? []).filter((r) => r.imo != null && (dwtByImo.get(r.imo as number) ?? null) != null).length;
        caveat("pool_identity",
          `pool-wide context (the pre-X55.2 scope: every open-tonnage facet heard in 30 d, board-reachable or not): ` +
          `${poolIdentified}/${poolTotal} identified (${poolTotal ? Math.round((poolIdentified / poolTotal) * 1000) / 10 : 0}%). ` +
          `The detector's ≥90% target reads BOARD members only (open_tonnage_current) — this line is context, never the target`);
      }
    }
  } catch (e) {
    caveat("pool_identity", `the pool-wide context line failed: ${(e as Error).message}`);
  }

  // ── live_extract_lag (X42.24b): the oldest unextracted LIVE inbound per tenant ──
  try {
    const liveSince = new Date(now.getTime() - LIVE_EXTRACT_LIVE_WINDOW_HOURS * 3600_000).toISOString();
    const { data: liveRows, error: liveErr } = await db.from("messages")
      .select("tenant_id, received_at")
      .eq("direction", "inbound")
      .is("processed_at", null)
      .gte("received_at", liveSince)
      .order("received_at", { ascending: true })
      .limit(5000);
    if (liveErr) {
      miss("live_extract_lag", `messages read failed: ${liveErr.message}`);
    } else if ((liveRows ?? []).length >= 5000) {
      miss("live_extract_lag", "live unextracted read hit the 5000-row cap — the lag would be a guess; not evaluated this cycle");
    } else {
      const perTenant = new Map<string, { tenant_id: string; oldest_live_age_min: number | null; live_waiting: number }>();
      for (const r of liveRows ?? []) {
        const t = r.tenant_id as string;
        const acc = perTenant.get(t) ?? { tenant_id: t, oldest_live_age_min: null, live_waiting: 0 };
        acc.live_waiting++;
        if (acc.oldest_live_age_min == null) {
          acc.oldest_live_age_min = (now.getTime() - Date.parse(r.received_at as string)) / 60_000; // rows arrive oldest-first
        }
        perTenant.set(t, acc);
      }
      events.push(...detectLiveExtractLag([...perTenant.values()], now));
      determined.add("live_extract_lag");
    }
  } catch (e) {
    miss("live_extract_lag", (e as Error).message);
  }

  // ── extract_starved_by_mining (X42.25b): held population × claimed-nothing streak ──
  try {
    const nowIso = now.toISOString();
    const { count: heldNow, error: heldErr } = await db.from("messages")
      .select("id", { count: "exact", head: true })
      .is("processed_at", null)
      .eq("direction", "inbound")
      .gt("triage_labels->>gate_held_until", nowIso);
    if (heldErr) {
      miss("extract_starved_by_mining", `held count failed: ${heldErr.message}`);
    } else {
      const { data: extractRuns, error: runErr } = await db.from("worker_runs")
        .select("rows_claimed, finished_at")
        .eq("worker", "extract")
        .not("finished_at", "is", null)
        .order("finished_at", { ascending: false })
        .limit(5);
      if (runErr) {
        miss("extract_starved_by_mining", `worker_runs read failed: ${runErr.message}`);
      } else {
        events.push(...detectExtractStarved({
          held_now: heldNow ?? 0,
          recent_claimed: (extractRuns ?? []).map((r) => r.rows_claimed as number).filter((n) => typeof n === "number"),
        }, now));
        determined.add("extract_starved_by_mining");
      }
    }
  } catch (e) {
    miss("extract_starved_by_mining", (e as Error).message);
  }

  // ── the P&C-aware release backlog: release_lag, and release's queue depth ──
  let overdueLive = 0;
  try {
    const rows: UnreleasedContributionRow[] = [];
    let truncated = false;
    for (const table of ["market_tonnage", "market_cargoes", "market_negos", "market_fixtures"] as const) {
      /*
       * Paged to the ceiling rather than capped at it.
       *
       * This scan does not refuse on truncation — it reports `overdue_rows` as
       * a FLOOR and says so in a caveat. But `pending.length >= RELEASE_SCAN`
       * was 2 000 against a 1 000-row ceiling, so `truncated` was permanently
       * FALSE: the floor was presented as a total, and the caveat that would
       * have corrected it never appeared. A number labelled complete when it is
       * partial is worse here than an admitted floor, because the whole panel
       * is a contractual measure of data desks are owed.
       */
      // Crossing the ceiling is NOT fatal here and must not drop the table:
      // this panel is allowed to report a floor so long as it admits to being
      // one, and skipping would report ZERO overdue rows — understating a
      // contractual breach far worse than an honest floor does.
      /*
       * Keyset on `id`, then sorted by `release_at` here.
       *
       * The walk cannot be ordered by `release_at` — a keyset cursor must be
       * UNIQUE, and two rows can share a release timestamp, which would either
       * skip the rest of a tie or loop on it. `id` is the primary key. The
       * ordering this panel actually needs is applied to the collected rows
       * below, where ties cost nothing.
       */
      const scan = await fetchUpTo<{ id: string; release_at: string }>(
        `${table} overdue scan`,
        "overdue_rows would be reported as a total when it is a floor",
        (r) => r.id,
        (after, limit) => {
          let q = db
            .from(table)
            .select("id, release_at")
            .eq("is_released", false)
            .lte("release_at", iso(now))
            .order("id")
            .limit(limit);
          if (after) q = q.gt("id", after);
          return q as unknown as PromiseLike<{
            data: { id: string; release_at: string }[] | null; error: { message: string } | null;
          }>;
        },
        RELEASE_SCAN,
      );
      const pending = [...scan.rows].sort((a, b) => a.release_at.localeCompare(b.release_at));
      if (scan.truncated) truncated = true;
      if (pending.length === 0) continue;

      /**
       * THE P&C JOIN, and the reason this detector is not a `count(*)`.
       *
       * `lib/market/release.ts` leaves a market row unreleased FOREVER when
       * every contributor behind it took the P&C hatch — "stays dark" is the
       * designed outcome, not a backlog. Counting those rows would report a
       * permanent, unfixable embargo breach that no operator can act on, and
       * the number itself would disclose that a desk claimed P&C.
       *
       * A contribution is live only if the release worker has not excluded it
       * (`excluded_at is null`) AND its source is not on the denylist. The
       * second half is not redundant: `excluded_at` is stamped at FLIP time, so
       * a row flagged private since the last flip attempt — or one whose cascade
       * failed — still reads as live in that column alone.
       */
      const live = new Set<string>();
      const allContribs: { market_row_id: string; source_id: string; source_table: string }[] = [];
      for (const chunk of chunksOf(pending.map((r) => r.id), IN_CHUNK)) {
        const { data: contribs, error: cErr } = await db
          .from("market_contributions")
          .select("market_row_id, source_id, source_table")
          .eq("market_table", table)
          .is("excluded_at", null)
          .in("market_row_id", chunk);
        if (cErr) throw new Error(`market_contributions ${table}: ${cErr.message}`);
        allContribs.push(...((contribs ?? []) as typeof allContribs));
      }

      /*
       * ROUND ids resolved to their NEGOTIATION before the denylist is asked.
       *
       * `privateDenylist` holds thread ids and the `linked_refs` keys —
       * `negotiation_id` among them — but for `source_table =
       * "negotiation_rounds"` the contribution's `source_id` is a ROUND id.
       * A round id is never in the denylist, so `denylist.has(source_id)` was
       * ALWAYS false for negotiations: the exclusion was a no-op for the one
       * market table whose embargo rung is shortest, and every P&C-flagged
       * negotiation was counted as a live overdue contribution.
       *
       * That is the disclosure this block exists to prevent. The count is a
       * breach we can never fix — the row is dark because a desk claimed P&C —
       * and reporting it says a claim exists.
       *
       * `lib/market/release.ts:827-835` already resolves this the same way, by
       * joining rounds to `negotiations.private`. Privacy lives on the
       * negotiation, never on the round, so any check that stops at the round
       * is answering a question about the wrong row.
       */
      const roundIds = [...new Set(
        allContribs.filter((c) => c.source_table === "negotiation_rounds").map((c) => c.source_id),
      )];
      const roundToNegotiation = new Map<string, string>();
      for (const chunk of chunksOf(roundIds, IN_CHUNK)) {
        const { data, error: rErr } = await db
          .from("negotiation_rounds").select("id, negotiation_id").in("id", chunk);
        // Fail CLOSED, as the release worker does: if we cannot resolve the
        // parent we cannot prove the negotiation is not flagged, and a count
        // that might disclose a claim is not worth reporting.
        if (rErr) throw new Error(`P&C round resolution: ${rErr.message}`);
        for (const r of (data ?? []) as { id: string; negotiation_id: string | null }[]) {
          if (r.negotiation_id) roundToNegotiation.set(r.id, r.negotiation_id);
        }
      }

      for (const c of allContribs) {
        const sourceId = String(c.source_id).toLowerCase();
        const parent = roundToNegotiation.get(c.source_id);
        if (denylist.has(sourceId)) continue;
        if (parent && denylist.has(String(parent).toLowerCase())) continue;
        // An unresolvable round is treated as private, for the same reason the
        // release worker's `privacyCheckFailed` marks every source private.
        if (c.source_table === "negotiation_rounds" && !parent) continue;
        live.add(c.market_row_id);
      }
      for (const r of pending) {
        // A row with no live contribution is dark by a desk's own claim, or is
        // an orphan with no contribution record at all — and an orphan is a data
        // bug, not a breach we can attribute to a desk. Neither is counted.
        if (!live.has(r.id)) continue;
        rows.push({ marketTable: table, marketRowId: r.id, releaseAt: r.release_at, isReleased: false });
      }
    }
    events.push(...detectReleaseLag(rows, now));
    overdueLive = rows.length;
    queueDepths.release = overdueLive;
    // Truncation still fires the alarm (a scan cap is only reached when the
    // backlog is enormous) but the COUNT in the incident is then a floor. The
    // envelope says so; the detector is still determined, because "there is a
    // breach" was established even if "how many" was not.
    determined.add("release_lag");
    if (truncated) caveat("release_lag", `overdue scan hit ${RELEASE_SCAN}/table — overdue_rows is a floor, not a total`);
  } catch (e) {
    queueDepths.release = null;
    miss("release_lag", `${(e as Error).message} — embargo state not determined, existing incidents left open`);
  }

  // ── extract's backlog: its own batch filter, verbatim ─────────────────────
  try {
    const { count, error } = await db
      .from("messages")
      .select("id", { count: "exact", head: true })
      .is("processed_at", null)
      .eq("direction", "inbound");
    if (error) throw new Error(error.message);
    queueDepths.extract = count ?? 0;
  } catch (e) {
    queueDepths.extract = null;
    undetermined.push({ detector: "worker_dry", reason: `extract queue depth: ${(e as Error).message}` });
  }

  // ── worker_dry, over the workers whose queue is actually countable ────────
  if (heartbeatsOk) {
    const dryInputs: WorkerDryInput[] = [];
    let anyUnknown = false;
    for (const w of WORKERS) {
      if (w.queue === null) { queueDepths[w.worker] ??= null; continue; }
      const depth = queueDepths[w.worker];
      if (typeof depth !== "number") { anyUnknown = true; continue; }
      dryInputs.push({ worker: w.worker, runs: runsByWorker.get(w.worker) ?? [], queueDepth: depth });
    }
    events.push(...detectWorkerDry(dryInputs, now));

    // X38 R8 — the pooled lanes report observed_concurrency in their stats;
    // a lane doing real work at concurrency 1 is the anomaly the doctrine
    // names. Reads the LATEST run per lane (the tail), thin evidence (sev 1).
    const poolInputs = Object.keys(POOLED_LANES).map((worker) => {
      const latest = (runsByWorker.get(worker) ?? []).at(-1) as (WorkerRunRow & { stats?: { latency?: { observed_concurrency?: number } } }) | undefined;
      return {
        worker,
        observedConcurrency: latest?.stats?.latency?.observed_concurrency ?? null,
        rowsProcessed: latest?.rows_processed ?? null,
      };
    });
    events.push(...detectPoolConcurrency(poolInputs, now));
    determined.add("pool_concurrency");
    // `worker_dry` is only ever determined for the workers it could measure. A
    // worker whose queue is uncountable keeps whatever incident it already has:
    // clearing it would be asserting a queue we did not read.
    if (!anyUnknown) determined.add("worker_dry");
    else miss("worker_dry", "one or more queue depths were unavailable — those workers' incidents are neither raised nor cleared");
    const exempt = WORKERS.filter((w) => w.queue === null).map((w) => w.worker);
    if (exempt.length > 0) {
      caveat("worker_dry",
        `no exactly-countable claim queue in v1 for: ${exempt.join(", ")} — these workers are EXEMPT from ` +
        `worker_dry, which is not the same as clean. A queue depth guessed too low mutes the detector forever`);
    }
  }

  // ── receipts_flowing (X52.1): sends > 0 with the receipt ledger at 0 ──────
  // Two exact head-counts over the window — the detector a 2026-08-23 audit
  // showed missing: the table sat at zero for nineteen days of sends.
  try {
    const receiptsSince = new Date(now.getTime() - RECEIPTS_FLOWING_WINDOW_HOURS * HOUR_MS).toISOString();
    const [sendsRes, receiptsRes] = await Promise.all([
      db.from("outreach_log").select("id", { count: "exact", head: true }).not("sent_at", "is", null).gte("sent_at", receiptsSince),
      db.from("message_receipts").select("id", { count: "exact", head: true }).gte("received_at", receiptsSince),
    ]);
    if (sendsRes.error || receiptsRes.error) {
      miss("receipts_flowing", `count read failed: ${(sendsRes.error ?? receiptsRes.error)!.message}`);
    } else {
      events.push(...detectReceiptsFlowing({ sends: sendsRes.count ?? 0, receipts: receiptsRes.count ?? 0 }, now));
      determined.add("receipts_flowing");
    }
  } catch (e) {
    miss("receipts_flowing", (e as Error).message);
  }

  // ── partition_runway (X52.5): the monthly series end vs the 120-day floor ──
  // The verify-applied.sql 90-day warning as a detector: partition_runway()
  // (0121) reads the catalogs; every partitioned parent gets an input row —
  // one ABSENT from the probe's result is reported with lastMonth null (the
  // no-partitions class), never silently skipped.
  try {
    const { data: runwayRows, error: runwayErr } = await db.rpc("partition_runway");
    if (runwayErr) {
      miss("partition_runway", `partition_runway() call failed: ${runwayErr.message}`);
    } else {
      const byTable = new Map(
        ((runwayRows ?? []) as { parent_table: string; last_partition_month: string }[])
          .map((r) => [r.parent_table, r.last_partition_month]),
      );
      events.push(...detectPartitionRunway(
        PARTITIONED_TABLES.map((table) => ({ table, lastMonth: byTable.get(table) ?? null })),
        now,
      ));
      determined.add("partition_runway");
    }
  } catch (e) {
    miss("partition_runway", (e as Error).message);
  }

  // ── ingest_silence, per connected account ─────────────────────────────────
  try {
    const { data: accountRows, error } = await db
      .from("channel_accounts")
      // Neither `provider_account_id` nor `identity`: the first is a live handle
      // into the desk's mailbox, the second is the desk's own addresses. X11.1
      // grants the cockpit status, not reach.
      .select("id, tenant_id, channel, status, connected_at")
      .eq("status", "active")
      .limit(INGEST_ACCOUNT_CAP + 1);
    if (error) throw new Error(error.message);
    const accounts = (accountRows ?? []) as {
      id: string; tenant_id: string; channel: string; status: string; connected_at: string;
    }[];
    if (accounts.length > INGEST_ACCOUNT_CAP) {
      throw new Error(`more than ${INGEST_ACCOUNT_CAP} active accounts — per-account resolution refused rather than sampled`);
    }

    /**
     * `messages` CARRIES NO ACCOUNT ID — only `(tenant_id, channel)`. So where a
     * tenant has two active accounts on one channel, this route cannot tell
     * whose traffic is whose, and attributing the live account's messages to the
     * dead one would MASK the dead webhook. That is the exact failure the
     * detector exists to catch, so those accounts are dropped from the input and
     * named in the response as unmeasurable — not quietly passed through as
     * healthy.
     */
    const perPair = new Map<string, string[]>();
    for (const a of accounts) perPair.set(`${a.tenant_id}|${a.channel}`, [...(perPair.get(`${a.tenant_id}|${a.channel}`) ?? []), a.id]);
    const ambiguous = accounts.filter((a) => (perPair.get(`${a.tenant_id}|${a.channel}`) ?? []).length > 1);
    const measurable = accounts.filter((a) => (perPair.get(`${a.tenant_id}|${a.channel}`) ?? []).length === 1);

    const trailStart = new Date(now.getTime() - INGEST_TRAILING_HOURS * HOUR_MS);
    const inputs: IngestAccountInput[] = [];
    for (const a of measurable) {
      const [lastRes, countRes] = await Promise.all([
        db.from("messages").select("received_at")
          .eq("tenant_id", a.tenant_id).eq("channel", a.channel).eq("direction", "inbound")
          .order("received_at", { ascending: false }).limit(1),
        db.from("messages").select("id", { count: "exact", head: true })
          .eq("tenant_id", a.tenant_id).eq("channel", a.channel).eq("direction", "inbound")
          .gte("received_at", iso(trailStart)),
      ]);
      if (lastRes.error) throw new Error(`last message: ${lastRes.error.message}`);
      if (countRes.error) throw new Error(`trailing count: ${countRes.error.message}`);
      const connectedMs = new Date(a.connected_at).getTime();
      // The trailing window cannot be longer than the account has existed, or
      // its messages/day is divided by hours it could not have carried traffic
      // in — which understates the rate and drops a busy new account below the
      // watch floor. Clamped here; the detector's own 72h floor then skips
      // accounts too young to have a rhythm at all.
      const trailingHours = Number.isFinite(connectedMs)
        ? Math.min(INGEST_TRAILING_HOURS, Math.max(0, (now.getTime() - connectedMs) / HOUR_MS))
        : INGEST_TRAILING_HOURS;
      inputs.push({
        accountId: a.id,
        tenantId: a.tenant_id,
        channel: a.channel,
        status: a.status,
        connectedAt: a.connected_at,
        lastMessageAt: (lastRes.data?.[0] as { received_at: string } | undefined)?.received_at ?? null,
        trailingMessages: countRes.count ?? 0,
        trailingHours,
      });
    }
    events.push(...detectIngestSilence(inputs, now));
    if (ambiguous.length === 0) determined.add("ingest_silence");
    else {
      miss("ingest_silence",
        `${ambiguous.length} account(s) share a (tenant, channel) with another active account; messages carry no account id, ` +
        `so their traffic cannot be attributed — they are unmeasured, not healthy`);
    }
    // Stated even when everything resolved: the detector's own threshold file
    // records that an account quieter than the baseline floor is never watched,
    // and an operator reading an empty list should know what that list excludes.
    caveat("ingest_silence",
      `accounts connected under ${INGEST_SILENCE_MIN_BASELINE_HOURS}h, or carrying less than the baseline floor of ` +
      `traffic, are outside this detector by design (lib/ops/thresholds.ts) — silence only means something against a rhythm`);
  } catch (e) {
    miss("ingest_silence", `${(e as Error).message} — ingest state not determined, existing incidents left open`);
  }

  // ── the two rate detectors, per tenant ────────────────────────────────────
  try {
    const windowStart = new Date(now.getTime() - SPIKE_WINDOW_HOURS * HOUR_MS);
    const baselineStart = new Date(windowStart.getTime() - SPIKE_BASELINE_HOURS * HOUR_MS);

    /**
     * THE P&C EXCLUSION ON THE COUNTING PATH.
     *
     * A message whose extracted evidence a desk has marked private is P&C
     * material, and a per-tenant "17/40 failed" computed over it reports a count
     * of exactly what X11.1 says must not appear. Both directions are collected:
     * evidence flagged in the period, and evidence ids reached through a flagged
     * thread's `linked_refs` (the denylist), because a cascade that partially
     * failed leaves the row unflagged while the desk believes otherwise.
     *
     * FAIL CLOSED, INCLUDING ON TRUNCATION. Hitting the scan cap means the
     * exclusion set is short by an unknown amount, and a filter that is short is
     * a filter that discloses while reporting that it filtered.
     */
    const excludedMessageIds = new Set<string>();
    /*
     * PAGED, not capped — the fifth instance of this bug, found by the test
     * written after the fourth.
     *
     * The guard below used to be `length >= 5_000` against PostgREST's
     * `db-max-rows` of 1 000: the response was truncated at 1 000, the
     * comparison was against 5 000, and so the refusal the comment above
     * promises could never fire. The exclusion set came back short and the
     * route reported that it had held. Paging removes the choice between
     * serving an incomplete filter and serving nothing.
     */
    const privEv = await fetchAllComplete<{ id: string; source_message_id: string | null }>(
      "the P&C exclusion could not be resolved (anomalies:evidence)",
      "serving a filter we cannot promise is complete would disclose while reporting that it filtered",
      (r) => r.id,
      (after, limit) => {
        let q = db
          .from("evidence")
          .select("id, source_message_id")
          .eq("private", true)
          .gte("extracted_at", iso(baselineStart))
          .order("id")
          .limit(limit);
        if (after) q = q.gt("id", after);
        return q as never;
      },
    );
    for (const r of privEv) {
      if (r.source_message_id) excludedMessageIds.add(r.source_message_id.toLowerCase());
    }
    for (const chunk of chunksOf([...denylist], IN_CHUNK)) {
      const { data, error } = await db.from("evidence").select("source_message_id").in("id", chunk);
      if (error) throw new Error(`P&C linked evidence: ${error.message}`);
      for (const r of (data ?? []) as { source_message_id: string | null }[]) {
        if (r.source_message_id) excludedMessageIds.add(r.source_message_id.toLowerCase());
      }
    }

    /*
     * PAGED — the SIXTH instance of the unreachable-guard bug, and the one that
     * did the most damage while looking the most careful.
     *
     * `.limit(MESSAGE_SCAN)` was 20 000 with a `length >= 20_000` refusal behind
     * it, against PostgREST's `db-max-rows` of 1 000. The guard could never
     * fire. Worse than a silent truncation: this read is ordered
     * `received_at DESC`, so the 1 000 rows that came back were the NEWEST —
     * concentrated in the 6h spike window, starving the 72h baseline it is
     * measured against. That is precisely the failure the comment on
     * MESSAGE_SCAN describes ("a partial baseline understates the trailing rate
     * and manufactures a spike"), and the route was doing it on every cycle
     * above ~1 000 inbound messages in 78 hours.
     *
     * The ceiling is passed to the pager, where crossing it THROWS on the page
     * that crosses it — reachable, unlike a `.limit()` the database silently
     * lowers.
     */
    const messages = await fetchAllComplete<{
      id: string; tenant_id: string; received_at: string; processed_at: string | null; quarantined: boolean;
    }>(
      "message scan",
      "a truncated baseline manufactures spikes, so no rate is reported",
      /*
       * Ordered by `id`, not by `received_at desc`.
       *
       * The DESC order existed to make a `.limit()` truncation "recent-first",
       * which was itself the bug: it starved the 72h baseline. Now that the
       * walk is exhaustive the order is irrelevant to the caller — every row is
       * bucketed into window or baseline by its own timestamp — and `id` is the
       * unique cursor a keyset walk requires.
       */
      (r) => r.id,
      (after, limit) => {
        let q = db
          .from("messages")
          .select("id, tenant_id, received_at, processed_at, quarantined")
          .eq("direction", "inbound")
          .gte("received_at", iso(baselineStart))
          .order("id")
          .limit(limit);
        if (after) q = q.gt("id", after);
        return q as unknown as PromiseLike<{
          data: { id: string; tenant_id: string; received_at: string; processed_at: string | null; quarantined: boolean }[] | null;
          error: { message: string } | null;
        }>;
      },
      MESSAGE_SCAN,
    );

    const kept = excludePrivate(messages, excludedMessageIds);
    const byId = new Map(kept.map((m) => [m.id, m]));
    const inWindow = (t: string) => new Date(t).getTime() >= windowStart.getTime();
    const blank = (tenantId: string): RateWindow => ({
      tenantId, windowHits: 0, windowTotal: 0, baselineHits: 0, baselineTotal: 0,
      windowHours: SPIKE_WINDOW_HOURS, baselineHours: SPIKE_BASELINE_HOURS,
    });

    events.push(...detectQuarantineSpike(quarantineWindows(kept, windowStart), now));
    determined.add("quarantine_spike");

    // extraction_failure_spike: `extraction_runs` carries no tenant, so the
    // tenant comes from the message the run claimed.
    // Paged, for the same reason as the message scan above: ordered
    // `started_at DESC` behind an unreachable guard, this returned the newest
    // 1 000 runs and starved the baseline it is measured against.
    const runs = await fetchAllComplete<{
      message_id: string; started_at: string; completed_at: string | null; attempts: number | null;
    }>(
      "extraction_runs scan",
      "truncated, so no failure rate is reported",
      // `message_id` is the primary key (0006), so it is the unique cursor.
      (r) => r.message_id,
      (after, limit) => {
        let q = db
          .from("extraction_runs")
          .select("message_id, started_at, completed_at, attempts")
          .gte("started_at", iso(baselineStart))
          .order("message_id")
          .limit(limit);
        if (after) q = q.gt("message_id", after);
        return q as unknown as PromiseLike<{
          data: { message_id: string; started_at: string; completed_at: string | null; attempts: number | null }[] | null;
          error: { message: string } | null;
        }>;
      },
      EXTRACTION_RUN_SCAN,
    );

    const staleBefore = now.getTime() - EXTRACTION_STALE_MINUTES * MINUTE_MS;
    const eWindows = new Map<string, RateWindow>();
    let unattributed = 0;
    for (const r of runs) {
      const m = byId.get(r.message_id);
      // Either the message is outside the scanned period, or it is one the P&C
      // exclusion removed. Both must be dropped, and the first is counted and
      // reported so a large unattributed tail is visible rather than being a
      // silently smaller denominator.
      if (!m) { if (!excludedMessageIds.has(r.message_id.toLowerCase())) unattributed++; continue; }
      const startedMs = new Date(r.started_at).getTime();
      const failed =
        (r.completed_at === null && Number.isFinite(startedMs) && startedMs < staleBefore) ||
        (r.attempts ?? 0) >= EXTRACTION_MAX_ATTEMPTS;
      const w = eWindows.get(m.tenant_id) ?? blank(m.tenant_id);
      if (inWindow(r.started_at)) { w.windowTotal++; if (failed) w.windowHits++; }
      else { w.baselineTotal++; if (failed) w.baselineHits++; }
      eWindows.set(m.tenant_id, w);
    }
    events.push(...detectExtractionFailureSpike([...eWindows.values()], now));
    determined.add("extraction_failure_spike");
    if (unattributed > 0) {
      caveat("extraction_failure_spike",
        `${unattributed} extraction run(s) could not be attributed to a message inside the scanned period and were excluded from both ` +
        `numerator and denominator — the reported rates cover the attributable runs only`);
    }
  } catch (e) {
    const reason = `${(e as Error).message} — no rate determined, existing incidents left open`;
    miss("extraction_failure_spike", reason);
    miss("quarantine_spike", reason);
  }

  // ── auth_anomaly: auth:rejected entries per route (X11.4; the counter is
  // written by the secret-gated routes themselves — see lib/ops/auth-events) ──
  try {
    const { data: rejects, error: rjErr } = await db.from("audit_log")
      .select("created_at, actor")
      .like("actor", "auth:rejected:%")
      .gte("created_at", new Date(now.getTime() - 8 * 86_400_000).toISOString())
      .order("created_at", { ascending: false })
      .limit(5000);
    if (rjErr) throw new Error(`audit_log auth:rejected: ${rjErr.message}`);
    // the route rides the actor column (audit_log has no action column) —
    // metadata only, tool_call never selected (X11.1)
    const rows = (rejects ?? []).map((r) => ({
      route: String(r.actor).slice("auth:rejected:".length),
      at: r.created_at as string,
      hint: null,
    }));
    events.push(...detectAuthAnomaly(rows, now));
    determined.add("auth_anomaly");
    if (rows.length === 0) {
      caveat("auth_anomaly",
        "zero auth:rejected rows in 8 d — honest quiet IF the rejection counter is wired; it currently lands on the newest " +
        "worker routes only (chat-turn, ais-history, ais-filter-probe). The other ~40 secret-gated routes do not record yet — named, not assumed covered");
    }
  } catch (e) {
    miss("auth_anomaly", `${(e as Error).message} — not determined, existing incidents left open`);
  }

  // ── outreach_anomaly: guardrail block-rate spike per DESK ─────────────────
  try {
    const windowStart = new Date(now.getTime() - SPIKE_WINDOW_HOURS * HOUR_MS);
    const baselineStart = new Date(windowStart.getTime() - SPIKE_BASELINE_HOURS * HOUR_MS);
    // 0064: created_at exists from the migration forward; pre-migration rows
    // carry the apply time (a bound — the rate window treats them honestly)
    const { data: oRows, error: oErr } = await db.from("outreach_log")
      .select("tenant_id, desk_id, status, created_at")
      .gte("created_at", iso(baselineStart))
      .limit(5000);
    if (oErr) throw new Error(`outreach_log: ${oErr.message}`);
    // X11.4 says per-DESK: group by desk_id when the row carries one (0032),
    // tenant otherwise — a two-desk tenant's rates must not merge
    const oWindows = new Map<string, RateWindow>();
    const oBlank = (subject: string): RateWindow => ({
      tenantId: subject, windowHits: 0, windowTotal: 0, baselineHits: 0, baselineTotal: 0,
      windowHours: SPIKE_WINDOW_HOURS, baselineHours: SPIKE_BASELINE_HOURS,
    });
    for (const r of oRows ?? []) {
      if (!["proposed", "approved", "sent", "blocked"].includes(r.status as string)) continue;
      const subject = (r.desk_id as string | null) ?? (r.tenant_id as string);
      const w = oWindows.get(subject) ?? oBlank(subject);
      const blocked = r.status === "blocked";
      if (new Date(r.created_at as string).getTime() >= windowStart.getTime()) {
        w.windowTotal++;
        if (blocked) w.windowHits++;
      } else {
        w.baselineTotal++;
        if (blocked) w.baselineHits++;
      }
      oWindows.set(subject, w);
    }
    events.push(...detectOutreachAnomaly([...oWindows.values()], now));
    determined.add("outreach_anomaly");
  } catch (e) {
    miss("outreach_anomaly", `${(e as Error).message} — not determined, existing incidents left open`);
  }

  // ── canary_red: an eval task failing after passing (D1, escalated) ───────
  try {
    const { data: evalRows, error: evErr } = await db.from("eval_runs")
      .select("task, passed, ran_at, model_id, path")
      .order("ran_at", { ascending: false })
      .limit(300);
    if (evErr) throw new Error(`eval_runs: ${evErr.message}`);
    events.push(...detectCanaryRed((evalRows ?? []) as { task: string; passed: boolean | null; ran_at: string; model_id: string | null; path: string | null }[], now));
    determined.add("canary_red");
  } catch (e) {
    miss("canary_red", `${(e as Error).message} — not determined, existing incidents left open`);
  }

  // ── flow_stall: no funnel progress in N days (lean derivation — the flows
  // tab owns the full one; same tables, same timestamps, P&C excluded) ──────
  try {
    const { data: tenants, error: tErr } = await db.from("tenants").select("id, created_at").limit(200);
    if (tErr) throw new Error(`tenants: ${tErr.message}`);
    const earliest = async (table: string, col: string, tenantId: string, extra?: (q: never) => unknown) => {
      let q = db.from(table as never).select(col).eq("tenant_id", tenantId).order(col, { ascending: true }).limit(1) as never;
      if (extra) q = extra(q) as never;
      const res = await (q as unknown as Promise<{ data: Record<string, unknown>[] | null; error: { message: string } | null }>);
      if (res.error) throw new Error(`${table}: ${res.error.message}`);
      const v = res.data?.[0]?.[col];
      return typeof v === "string" ? v : null;
    };
    const stallInputs: FlowStallInput[] = [];
    for (const t of tenants ?? []) {
      const id = t.id as string;
      const [inboxStamp, messageStamp, evidenceStamp, runStamp, estimateStamp, approveStamp, fixtureStamp] = await Promise.all([
        earliest("channel_accounts", "connected_at", id),
        earliest("messages", "received_at", id),
        earliest("evidence", "observed_at", id),
        earliest("matching_runs", "created_at", id),
        earliest("estimates", "created_at", id),
        // stage 7: first-class from the row (0064 approved_at) — pre-migration
        // approvals have it NULL; approved_by presence is reached-but-undated,
        // which the flows route says too
        db.from("outreach_log").select("approved_at, approved_by").eq("tenant_id", id).not("approved_by", "is", null)
          .order("approved_at", { ascending: true, nullsFirst: false }).limit(1)
          .then((r) => {
            if (r.error) throw new Error(`outreach approvals: ${r.error.message}`);
            const row = r.data?.[0];
            // reached-but-undated for pre-0064 approvals (approved_by set,
            // approved_at null) — the stage counts, no fake date is invented
            return { stamp: (row?.approved_at as string) ?? null, reached: row != null };
          }),
        // P&C: the denylist decides in CODE (private=true rows are collected,
        // never a private=false filter that inverts silently — the ops lint)
        db.from("fixtures").select("id, heard_at").eq("tenant_id", id).order("heard_at", { ascending: true }).limit(10)
          .then((r) => {
            if (r.error) throw new Error(`fixtures: ${r.error.message}`);
            const row = (r.data ?? []).find((f) => !denylist.has(f.id as string));
            return (row?.heard_at as string) ?? null;
          }),
      ]);
      const stamps = [inboxStamp, messageStamp, evidenceStamp, runStamp, estimateStamp, approveStamp.stamp, fixtureStamp];
      const reached = [t.created_at as string, ...stamps.filter((s): s is string => s != null)];
      stallInputs.push({
        tenantId: id,
        // signup counts (stage 1 of 8): a complete funnel is 8/8 — an
        // off-by-one here false-fires every fully-activated tenant forever
        stagesReached: reached.length + (approveStamp.reached && !approveStamp.stamp ? 1 : 0),
        totalStages: 8,
        lastProgressAt: stamps.filter((s): s is string => s != null).sort().pop() ?? null,
        tenantCreatedAt: t.created_at as string,
      });
    }
    events.push(...detectFlowStall(stallInputs, now));
    determined.add("flow_stall");
  } catch (e) {
    miss("flow_stall", `${(e as Error).message} — not determined, existing incidents left open`);
  }

  // ── key_grant_lost (X22.3): depended-on keys unset or unhealthy ──────────
  try {
    const snapshot = await keyHealthSnapshot();
    events.push(...detectKeyGrantLost(snapshot.map((k) => ({
      env: k.env,
      configured: k.configured,
      hasVerifiedDependencies: k.datasets.some((d) => d.status === "verified"),
      health: k.health,
    })), now));
    determined.add("key_grant_lost");
  } catch (e) {
    miss("key_grant_lost", `${(e as Error).message} — not determined, existing incidents left open`);
  }

  return { events, determined, undetermined, caveats, queueDepths };
}

// ─────────────────────────────────────────────────────────────────────────────
// Persistence
// ─────────────────────────────────────────────────────────────────────────────

const INCIDENT_COLUMNS =
  "incident_key, detector, subject, kind, severity, pages, title, note, facts, source_refs, " +
  "first_seen, last_seen, count, acked_by, acked_at, resolved_at";

interface IncidentRow {
  incident_key: string;
  detector: string;
  subject: string;
  kind: string;
  severity: number;
  pages: boolean;
  title: string;
  note: string;
  facts: Record<string, string | number | null>;
  source_refs: Record<string, unknown>;
  first_seen: string;
  last_seen: string;
  count: number;
  acked_by: string | null;
  acked_at: string | null;
  resolved_at: string | null;
}

const KNOWN_DETECTORS = new Set<string>(OPS_DETECTORS);
const KNOWN_KINDS = new Set<string>(["operational", "security", "contractual"]);

/** A stored row back into the fold's shape. Rows written by a newer schema are skipped by the caller. */
function toIncident(r: IncidentRow): OpsIncident | null {
  if (!KNOWN_DETECTORS.has(r.detector) || !KNOWN_KINDS.has(r.kind)) return null;
  return {
    incidentKey: r.incident_key,
    detector: r.detector as OpsDetector,
    subject: r.subject,
    kind: r.kind as OpsKind,
    severity: Math.min(3, Math.max(1, r.severity)) as 1 | 2 | 3,
    pages: r.pages,
    title: r.title,
    note: r.note,
    facts: r.facts ?? {},
    sourceRefs: r.source_refs ?? {},
    firstSeen: r.first_seen,
    lastSeen: r.last_seen,
    count: r.count,
  };
}

function toRow(i: OpsIncident, nowIso: string): Omit<IncidentRow, "acked_by" | "acked_at" | "resolved_at"> & { updated_at: string } {
  return {
    incident_key: i.incidentKey,
    detector: i.detector,
    subject: i.subject,
    kind: i.kind,
    severity: i.severity,
    pages: i.pages,
    title: i.title,
    note: i.note,
    facts: i.facts,
    source_refs: i.sourceRefs,
    first_seen: i.firstSeen,
    last_seen: i.lastSeen,
    count: i.count,
    updated_at: nowIso,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// GET — one detection cycle
// ─────────────────────────────────────────────────────────────────────────────

export async function GET(req: NextRequest) {
  const auth = await authenticateOperator(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const db = auth.db;

  const p = req.nextUrl.searchParams;
  const limit = Math.min(Math.max(Math.floor(numberParam(p.get("limit"), INCIDENTS_DEFAULT)), 1), INCIDENTS_MAX);

  // THE LEDGER ENTRY GOES FIRST — before the first data query, and the request
  // is refused if it fails. Nothing is disclosed at this point, so a failed
  // append can still be answered by disclosing nothing (see `logOpsView`).
  // This cycle also WRITES, which makes the ordering stricter rather than
  // looser: an unlogged operator read that also mutated state is two gaps.
  const logged = await logOpsView(db, auth.operatorId, {
    view: "anomalies",
    tenantFilter: null,
    params: { limit, detectors: WIRED_DETECTORS.length },
  });
  if (!logged.ok) return NextResponse.json({ error: logged.error }, { status: logged.status });

  const now = new Date();
  const nowIso = iso(now);

  try {
    const denylist = await loadPrivateDenylist(db);

    // Prior OPEN incidents. If this read fails the cycle is abandoned before it
    // writes anything: folding against an empty prior would reset every
    // `first_seen` to now and every `count` to 1, which silently erases "how
    // long has this been true" for every live incident — the one question the
    // table exists to answer.
    // PAGED, not capped. `.limit(INCIDENTS_MAX)` made the paragraph above true
    // only up to 500 open incidents: past that the fold saw a live incident as
    // brand new, reset its `first_seen` and `count`, and — because fresh rows
    // upsert with `acked_by: null` — threw away an operator's ack and re-armed
    // paging for something a human had already picked up. A failed read was
    // fatal here for precisely this reason; a truncated one was silent.
    const priorAll = await fetchAllComplete<{ incident_key: string }>(
      "open incidents could not be read",
      "folding against a partial prior resets first_seen and count and discards operator acks",
      (r) => r.incident_key,
      (after, limit) => {
        let q = db
          .from("ops_incidents").select(INCIDENT_COLUMNS).is("resolved_at", null)
          .order("incident_key").limit(limit);
        if (after) q = q.gt("incident_key", after);
        return q as unknown as PromiseLike<{ data: { incident_key: string }[] | null; error: { message: string } | null }>;
      },
    ) as unknown as IncidentRow[];
    const prior = priorAll.map(toIncident).filter((x): x is OpsIncident => x !== null);
    const priorKeys = new Set(prior.map((i) => i.incidentKey));

    const { events, determined, undetermined, caveats, queueDepths } = await gather(db, now, denylist);

    const folded = foldIncidents(events, prior);
    const firedKeys = new Set(events.map((e) => e.incidentKey));

    /**
     * AUTO-RESOLVE (X11 acceptance #1), with its one precondition.
     *
     * An open incident clears when its condition did not fire this cycle — AND
     * its detector actually ran on real inputs. The second half is the whole
     * safety property: if `worker_runs` is unreadable, `worker_silent` produced
     * no events, and resolving on "no events" would mark every dead worker
     * healthy at the exact moment the database is in trouble. Not firing and
     * not knowing are different, and only one of them is good news.
     */
    const resolving = folded.filter((i) => !firedKeys.has(i.incidentKey) && determined.has(i.detector));
    const fresh = folded.filter((i) => firedKeys.has(i.incidentKey) && !priorKeys.has(i.incidentKey));
    const continuing = folded.filter((i) => firedKeys.has(i.incidentKey) && priorKeys.has(i.incidentKey));

    const writeErrors: string[] = [];
    // Two upserts, differing only in whether they touch the ack columns.
    // PostgREST builds its `on conflict do update set` list from the keys
    // present in the payload, so omitting them is how a still-firing incident
    // keeps an operator's acknowledgement instead of re-alerting every cycle.
    if (continuing.length > 0) {
      const { error } = await db.from("ops_incidents")
        .upsert(continuing.map((i) => toRow(i, nowIso)), { onConflict: "incident_key" });
      if (error) writeErrors.push(`update open incidents: ${error.message}`);
    }
    if (fresh.length > 0) {
      // New, or RE-OPENED after a resolve — `prior` holds only open rows, so a
      // previously-resolved condition arrives here with count 1 and a fresh
      // `first_seen`, which is correct: it is a new occurrence. Clearing the ack
      // is deliberate for the same reason. A flapping fault that inherited its
      // last acknowledgement would never be seen again.
      const { error } = await db.from("ops_incidents")
        .upsert(fresh.map((i) => ({ ...toRow(i, nowIso), acked_by: null, acked_at: null, resolved_at: null })),
          { onConflict: "incident_key" });
      if (error) writeErrors.push(`insert new incidents: ${error.message}`);
    }
    if (resolving.length > 0) {
      const { error } = await db.from("ops_incidents")
        .update({ resolved_at: nowIso, updated_at: nowIso })
        .in("incident_key", resolving.map((i) => i.incidentKey))
        .is("resolved_at", null);
      if (error) writeErrors.push(`auto-resolve: ${error.message}`);
    }

    const { data: openRows, error: openErr } = await db
      .from("ops_incidents").select(INCIDENT_COLUMNS)
      .is("resolved_at", null)
      .order("severity", { ascending: false })
      .order("last_seen", { ascending: false })
      .limit(limit);
    if (openErr) throw new Error(`open incidents read-back: ${openErr.message}`);
    const open = (openRows ?? []) as unknown as IncidentRow[];

    const unwired = OPS_DETECTORS.filter((d) => !WIRED_DETECTORS.includes(d));

    return NextResponse.json({
      view: "anomalies",
      cycle_at: nowIso,
      count: open.length,
      incidents: open,
      fired_this_cycle: [...firedKeys],
      resolved_this_cycle: resolving.map((i) => i.incidentKey),
      queue_depths: queueDepths,
      detectors: {
        ran: [...determined].sort(),
        // Reported as first-class output, not as an absence. Everything in here
        // is a question this cycle could not answer, and its incidents were
        // therefore neither raised nor cleared.
        undetermined,
        // What a determined answer does not cover — permanent by nature, and
        // kept out of `undetermined` so that list keeps meaning "right now".
        caveats,
        not_implemented: unwired,
      },
      // X11.4 routes these to email via Resend. Delivery is NOT wired in this
      // route — the flag says which incidents qualify, and saying so is the
      // difference between "nobody was paged" and "nobody needed paging".
      paging: open
        .filter((i) => i.pages && i.severity >= OPS_PAGE_MIN_SEVERITY && i.acked_at === null)
        .map((i) => i.incident_key),
      write_errors: writeErrors,
      ...envelope(writeErrors.length > 0, undetermined.length > 0, unwired.length > 0),
    });
  } catch (e) {
    // Upstream text never reaches the caller — constraint and table names ride
    // out on it (the /api/admin rule). The operator is the person with the log.
    console.error(`[ops:anomalies] cycle failed operator=${auth.operatorId}`, e);
    return NextResponse.json(
      { error: "the detection cycle could not be completed — it has been logged, and no incident was resolved" },
      { status: 500 },
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// POST — acknowledge / resolve
// ─────────────────────────────────────────────────────────────────────────────

const ACTIONS = new Set(["ack", "resolve"]);

export async function POST(req: NextRequest) {
  const auth = await authenticateOperator(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const db = auth.db;

  let body: { incident_key?: unknown; action?: unknown; note?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "a JSON body is required" }, { status: 400 });
  }

  const incidentKey = typeof body.incident_key === "string" ? body.incident_key.trim() : "";
  const action = typeof body.action === "string" ? body.action : "";
  if (!incidentKey || incidentKey.length > 300) {
    return NextResponse.json({ error: "incident_key is required" }, { status: 400 });
  }
  // Validated against the detector list before it is logged or queried, for the
  // reason the tenants route validates its uuid: a junk key would be recorded in
  // the ledger as the read that happened, and the entry is supposed to describe
  // reality. Split on the FIRST colon — a subject may contain colons.
  if (!KNOWN_DETECTORS.has(incidentKey.slice(0, Math.max(0, incidentKey.indexOf(":"))))) {
    return NextResponse.json({ error: "incident_key must be <detector>:<subject> with a known detector" }, { status: 400 });
  }
  if (!ACTIONS.has(action)) {
    return NextResponse.json({ error: "action must be 'ack' or 'resolve'" }, { status: 400 });
  }

  // Same rule as GET: the ledger entry precedes the query. An operator ack is a
  // read of one incident followed by a write to it, and X11.1 exempts neither.
  const logged = await logOpsView(db, auth.operatorId, {
    view: `anomalies:${action}`,
    tenantFilter: null,
    params: { incident_key: incidentKey },
  });
  if (!logged.ok) return NextResponse.json({ error: logged.error }, { status: logged.status });

  const nowIso = iso(new Date());
  try {
    const { data: existing, error: readErr } = await db
      .from("ops_incidents")
      .select("incident_key, detector, subject, severity, acked_by, acked_at, resolved_at")
      .eq("incident_key", incidentKey)
      .maybeSingle();
    if (readErr) throw new Error(readErr.message);
    if (!existing) return NextResponse.json({ error: "no such incident" }, { status: 404 });
    const row = existing as Pick<IncidentRow, "incident_key" | "detector" | "subject" | "severity" | "acked_by" | "acked_at" | "resolved_at">;

    if (row.resolved_at !== null) {
      // Not an error worth a 500 and not a silent no-op: a resolved incident is
      // a closed record, and re-opening one by acking it would let an operator
      // resurrect an incident the detector cycle has already cleared. If the
      // condition is still true, the next cycle raises it again as a NEW
      // incident, which is the honest representation of a recurrence.
      return NextResponse.json(
        { error: "this incident is already resolved; if the condition is still live the next cycle will raise it again" },
        { status: 409 },
      );
    }

    // A manual resolve IS an acknowledgement — the operator looked and decided.
    // Recording only `resolved_at` would leave a closed incident with nobody's
    // name on it, and "who closed this and when" is the first postmortem
    // question. An existing ack is never overwritten: the first person to pick
    // it up is the one who picked it up.
    const patch: Record<string, unknown> = { updated_at: nowIso };
    if (row.acked_by === null) { patch.acked_by = auth.operatorId; patch.acked_at = nowIso; }
    if (action === "resolve") patch.resolved_at = nowIso;

    const { data: updated, error: upErr } = await db
      .from("ops_incidents")
      .update(patch)
      .eq("incident_key", incidentKey)
      .is("resolved_at", null)   // lost-update guard: a concurrent cycle may have auto-resolved it
      .select(INCIDENT_COLUMNS);
    if (upErr) throw new Error(upErr.message);
    const affected = (updated ?? []) as unknown as IncidentRow[];
    if (affected.length === 0) {
      return NextResponse.json(
        { error: "the incident was resolved by another writer before this update landed" },
        { status: 409 },
      );
    }

    /**
     * The mutation record goes AFTER the write, and its failure is reported
     * rather than raised — the inverse of the `ops:view` ordering above, for
     * `/api/admin`'s reason: the state change has committed, so a 500 here would
     * tell an operator their ack did not happen when it did. The read that
     * preceded this is already in the ledger; what can be lost is only the
     * record of the decision, and that is what `audited: false` says out loud.
     */
    let audited = true;
    try {
      await appendAuditLog(db, `ops:incident_${action}`, {
        operator_id: auth.operatorId,
        incident_key: incidentKey,
        detector: row.detector,
        // `subject` can be a tenant id or an account id — an identifier, which
        // the cockpit is permitted. No `title`/`note`/`facts`: those carry
        // per-desk rates and counts, and the ledger is not an ops view.
        subject: row.subject,
        severity: row.severity,
      });
    } catch (e) {
      console.error(`[ops:anomalies] audit append failed operator=${auth.operatorId} key=${incidentKey}`, e);
      audited = false;
    }

    return NextResponse.json({ view: "anomalies", action, incident: affected[0], audited });
  } catch (e) {
    console.error(`[ops:anomalies] ${action} failed operator=${auth.operatorId} key=${incidentKey}`, e);
    return NextResponse.json({ error: "the incident could not be updated — it has been logged" }, { status: 500 });
  }
}

/**
 * The envelope. UNCONDITIONAL, every field, whatever the cycle looked like.
 *
 * The `silence` clause is the one that matters and is why it ships even on a
 * perfectly clean cycle: an empty `incidents` array means "no detector fired",
 * and a reader who takes that for "the platform is healthy" has been misled by
 * a true statement. Four of the ten detectors have no inputs at all yet, two
 * more are exempt for most workers, and any of them can be undetermined. The
 * response says all three, always.
 */
function envelope(hadWriteErrors: boolean, hadUndetermined: boolean, hadUnwired: boolean) {
  return {
    silence:
      "An empty incidents list means NO DETECTOR FIRED — it does not mean the platform is healthy. " +
      "Read detectors.undetermined (conditions this cycle could not evaluate, whose incidents were neither " +
      "raised nor cleared), detectors.caveats (what a determined answer does not cover) and " +
      "detectors.not_implemented (X11.4 detectors with no inputs wired yet) before concluding anything from quiet." +
      (hadUndetermined ? " THIS CYCLE HAS UNDETERMINED DETECTORS." : "") +
      (hadUnwired ? " Some X11.4 detectors are not implemented." : ""),
    auto_resolve:
      "resolved_this_cycle lists incidents whose condition stopped firing AND whose detector ran on real " +
      "inputs this cycle (X11 acceptance #1: restore the cron, the alarm clears itself). An incident whose " +
      "detector is undetermined is never auto-resolved — failing to observe a fault is not observing its absence.",
    dedup:
      "One row per CONDITION, keyed detector:subject. count is detection cycles that observed it, not a " +
      "number of faults: a worker dead for a weekend is one row with a large count. An acknowledged " +
      "incident keeps its ack while it keeps firing; a resolved one that recurs comes back as a NEW " +
      "incident with the ack cleared.",
    redaction:
      "X11.1: metadata and identifiers only. facts and note carry counts, rates and timestamps — never " +
      "message bodies, extracted evidence payloads or audit_log.tool_call. Content drill-down is a " +
      "separate action requiring a non-empty reason (ops:content_access) and is not served here.",
    private_exclusion:
      "Nothing excluded by the P&C rule (X8.2) is counted anywhere in this response: market rows with no " +
      "live contribution are dark by a desk's own claim and are not an embargo breach, and messages behind " +
      "privately-flagged evidence are outside both the numerator and the denominator of every rate. No " +
      "count of what was excluded is reported — that count would itself disclose the claim. This notice is " +
      "unconditional and says nothing about whether anything was excluded.",
    coverage:
      "queue_depths is null for every worker whose claim queue this route cannot count exactly; those " +
      "workers are exempt from worker_dry, which is not the same as clean. release_lag's overdue_rows is a " +
      "floor when the scan cap is reported in detectors.undetermined.",
    ...(hadWriteErrors
      ? {
          write_warning:
            "Some incident writes failed (see write_errors). The incidents list below is the table's CURRENT " +
            "state, so a failed write means it is behind this cycle's detection — re-run before acting on quiet.",
        }
      : {}),
  };
}
