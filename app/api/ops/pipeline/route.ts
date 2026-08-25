import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { authenticateOperator, logOpsView } from "@/lib/ops/auth";
import { numberParam } from "@/lib/http-query";
import {
  WORKER_SILENT_INTERVAL_MULTIPLE,
  WORKER_SILENT_ESCALATE_MULTIPLE,
  WORKER_DRY_MIN_QUEUE,
  RELEASE_LAG_GRACE_MINUTES,
  RELEASE_LAG_SEVERE_MINUTES,
  RELEASE_LAG_SEVERE_ROWS,
  EXTRACTION_SPIKE_MIN_SAMPLE,
} from "@/lib/ops/thresholds";
import vercelConfig from "@/vercel.json";
import { x40Config } from "@/lib/engine/matching/x40-config";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * GET /api/ops/pipeline — cockpit tab 4 (Market-Execution-SOW X11.3.4).
 *
 * Follows `/api/ops/tenants` exactly on the X11.1 boundary: `authenticateOperator`
 * first, `logOpsView` BEFORE the first data query and a refusal if it fails,
 * metadata only: it reads `worker_runs`, claim tables and counters, never a
 * message body, an evidence payload or `audit_log.tool_call`.
 *
 * ⚠️ ONE EXCEPTION, STATED RATHER THAN GLOSSED. `error_tail` returns
 * `worker_runs.errors` VERBATIM, and those strings are unbounded free text
 * written by some forty call sites. Several interpolate tenant-derived values:
 * `lib/pipeline/resolve.ts:465` builds `${tenantId}|${factType}|${sKey}: …`,
 * where the subject key is a vessel or counterparty name. So "no tenant content
 * at all" was FALSE, and it was false in the envelope the operator is invited
 * to trust.
 *
 * We do not scrub them, and we do not claim to. A best-effort scrubber over
 * free text written by forty call sites would let us repeat the same promise
 * with a thinner excuse, and the error tail is the one thing on this tab that
 * makes an incident diagnosable. The claim is corrected instead — the same
 * choice `lib/market/terms.ts` makes about the headline-terms line, for the
 * same reason: a promise a reader relies on must not be aspirational.
 *
 * ── THE STATE THIS SCREEN EXISTS FOR ────────────────────────────────────────
 *
 * Not "which worker is slow". It is: WHICH WORKER IS NOT REPORTING AT ALL.
 * A cron that never fires, or a worker that never writes `worker_runs`, is the
 * one failure that produces no error anywhere — the queue simply ages and every
 * dashboard downstream stays green. So `never_reported` is its own status,
 * emitted for a worker with a `vercel.json` entry and zero heartbeat rows, and
 * it is deliberately NOT collapsed into `overdue` (which means "it has run, and
 * then stopped" — a different fault with a different first question) nor into a
 * blank row (which reads as "nothing to say here").
 *
 * The fleet is derived from `vercel.json` at build time, imported rather than
 * hand-copied. A second list of workers in this file would drift from the
 * scheduler within one PR, and the drift would be silent in the direction that
 * matters: a worker deleted from the copy stops being watched while its cron
 * keeps running, and a worker added to the scheduler is never watched at all.
 *
 * Two adjacent states are reported alongside it, because a cron entry is only
 * half the question:
 *   - `unscheduled_workers` — a cron-SHAPED worker (a GET handler gated on
 *     CRON_SECRET) with NO `vercel.json` entry. It cannot run. Nothing about it
 *     will ever appear in `worker_runs`, so a fleet derived from the scheduler
 *     alone would render it as "not our problem" by omitting it entirely. Two
 *     live examples ship today and are named below.
 *   - `orphan_heartbeats` — a `worker_runs.worker` value with no cron entry.
 *     Either a cron was removed and something is still invoking the route, or a
 *     worker is writing heartbeats under a name that does not match its cron
 *     path stem — in which case its real cron looks `never_reported` forever.
 *
 * ── SILENCE IS NOT HEALTH ───────────────────────────────────────────────────
 *
 * Every sub-query here can fail on its own. A failed heartbeat read renders the
 * worker `unknown`, never `healthy` and never `never_reported`: "we could not
 * ask" and "we asked and it has never run" are opposite facts and conflating
 * them is treated as a defect in this codebase. Failures are also collected into
 * `degraded` (per worker and top level) with `ok:false`, so a client cannot
 * accidentally render a partial answer as a complete one.
 */

// ─────────────────────────────── shape of the fleet ───────────────────────────

/** `/api/workers/extract` → `extract`, the value `withHeartbeat` writes to `worker_runs.worker`. */
function workerStem(cronPath: string): string {
  return cronPath.replace(/^\/api\/workers\//, "").replace(/\/+$/, "");
}

/**
 * Workers with a cron-shaped GET handler and NO `vercel.json` entry — they
 * cannot run, ever, and the SOW's own framing is that "a worker that cannot run
 * is exactly what this tab exists to reveal".
 *
 * Hand-maintained ON PURPOSE, and paired with a test that walks
 * `app/api/workers/*` and fails if a cron-shaped worker is in neither this list
 * nor `vercel.json`. The alternative — deriving it here by reading the app
 * directory at request time — cannot work in a serverless bundle, and deriving
 * nothing at all is how these two stayed invisible in the first place.
 */
const UNSCHEDULED_WORKERS: { worker: string; reason: string }[] = [
  {
    worker: "sanctions",
    reason:
      "Cron REMOVED deliberately (69fa503, Artem): screening is on-demand, not on a clock — it runs at the " +
      "subs stage and before outreach, where it is mandatory and fail-closed. Declared so the tab shows a " +
      "worker with no scheduler rather than a worker nobody watches.",
  },
  {
    worker: "voyage-progress",
    reason:
      "Cron REMOVED deliberately (69fa503, Artem): recomputed on demand per voyage rather than sweeping every " +
      "tenant hourly.",
  },
  {
    worker: "ais-stream",
    reason:
      "Cron PAUSED deliberately (88c0751) during the 2026-08-07 pool-saturation recovery — the route " +
      "stays deployed and the worker is sound; it simply has no scheduler entry right now. Declared " +
      "rather than deleted so the pause stays visible on the tab instead of looking like a worker " +
      "nobody watches. Re-enable = restore the vercel.json entry and drop this row.",
  },
  {
    worker: "vessel-find",
    reason:
      "Cron REMOVED deliberately (X55.2, Artem 2026-08-23): identity resolution went DEMAND-DRIVEN — the " +
      "hourly queue drain became a hull entering a live order's circle (the lane fires the route with " +
      "{names}) or the desk/loop asking (lane_trigger). The route stays as the on-demand instrument, the " +
      "X35.0 7d/30d backoff is now a DEDUP (a same-window re-ask answers from the cache), and the queue " +
      "depth below still counts pending aliases — it drains on demand, not on a clock.",
  },
  {
    worker: "mine-mailbox",
    reason:
      "Cron REMOVED deliberately (X55.6, Artem 2026-08-24): the hourly sweep was redundant with email-sync " +
      "since X42.29. The residual duties (the per-row mined_at marker, suppression writes, contact/vCard " +
      "materialization, company linking) are an EVENT-FIRED step of the email-sync cascade now — a sync run " +
      "that lands new mail fires this route with {tenant_id}, a zero-ingest run fires nothing (X42.35 " +
      "fire-on-work). The route stays the manual/on-demand door; its heartbeats below are the event-fired " +
      "runs, not a removed cron still being invoked.",
  },
  {
    worker: "chain-watch",
    reason:
      "Cron REMOVED deliberately (X55.4, Artem 2026-08-24): the X44 chain relay it resurrected is RETIRED — " +
      "the lane's phases no longer self-dispatch (the resolution loop drives them as instrument executions " +
      "through run_matching), so there are no recorded handoffs to refire. The resurrection JOB moved to the " +
      "loop-wake sweep: a `running` resolution_loops row with no live hop is re-fired there (the " +
      "stalled-running resurrection, lib/copilot/loop/wake.ts). The route stays as the manual door for " +
      "pre-retirement stranded intents and quiet sweep circles; its queue depth below can only ever surface " +
      "one of those, never a live chain.",
  },
  {
    worker: "client-profile",
    reason:
      "GET handler is gated on CRON_SECRET like every other cron worker, but there is no vercel.json entry — " +
      "nothing invokes it, it writes no heartbeat, and client profiles are silently never derived.",
  },
  {
    worker: "relationship-notes",
    reason:
      "Same shape: a cron-gated GET with no vercel.json entry. It also does not call withHeartbeat, " +
      "so adding the cron alone would leave it reporting nothing.",
  },
];

interface CronWorker {
  worker: string;
  cronPath: string;
  schedule: string;
}

const FLEET: CronWorker[] = (vercelConfig.crons ?? []).map((c) => ({
  worker: workerStem(c.path),
  cronPath: c.path,
  schedule: c.schedule,
}));

// ───────────────────────────── cron interval ──────────────────────────────────

/**
 * The interval is not a constant per worker — it is derived from the schedule,
 * because "overdue" for `9,29,49 * * * *` (20 minutes) and for `53 3 1 * *`
 * (a month) are four orders of magnitude apart. A single fleet-wide "late after
 * N minutes" would page for the monthly calibration job every single day and
 * would take a month to notice AIS dying.
 *
 * WHAT IS COMPUTED IS THE LARGEST GAP BETWEEN CONSECUTIVE FIRES, not the
 * average. `9,29,49` fires three times an hour but the gap is 20 minutes; a
 * schedule with an uneven minute list would have a largest gap bigger than its
 * average, and using the average would alarm inside a gap the schedule itself
 * creates. Over-estimating the interval delays an alarm; under-estimating it
 * manufactures one, and `lib/ops/thresholds.ts` states why that direction is
 * the more expensive one: an operator who has learned to ignore this tab has no
 * monitoring at all.
 */
const CRON_LOOKAHEAD_DAYS = 70; // two full months — enough to see a monthly cron fire twice
const MINUTES_PER_DAY = 1440;

/** Expand one cron field to its matching values, or null if we cannot read it. */
function expandField(field: string, min: number, max: number): number[] | null {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const [range, stepRaw] = part.split("/");
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) return null;
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = min;
      hi = max;
    } else if (range.includes("-")) {
      const [a, b] = range.split("-");
      lo = Number(a);
      hi = Number(b);
    } else {
      lo = Number(range);
      hi = lo;
    }
    // Names (`MON`, `JAN`) and every other alias are deliberately UNREADABLE
    // here rather than half-supported. A parser that guesses returns a number,
    // and a wrong interval is worse than no interval: it decides whether an
    // alarm fires. Unreadable returns null and the worker is reported `unknown`.
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out.size > 0 ? [...out].sort((a, b) => a - b) : null;
}

interface CronParse {
  /** Largest gap between consecutive fires, in minutes. */
  intervalMinutes: number;
  /** Fires per 24h on a matching day — context for the sparkline density. */
  firesPerMatchingDay: number;
}

/**
 * Nothing in this file is exported except GET and the two route config values.
 * Next validates a route module's export surface, so a helper exported for a
 * test would break `next build` for everyone sharing this tree — which is why
 * tests/ops-pipeline.test.ts asserts the schedule grammar against vercel.json
 * rather than calling `parseCron` directly.
 */
function parseCron(schedule: string, from: Date): CronParse | { unreadable: string } {
  const f = schedule.trim().split(/\s+/);
  if (f.length !== 5) return { unreadable: `expected 5 fields, got ${f.length}` };
  const minutes = expandField(f[0], 0, 59);
  const hours = expandField(f[1], 0, 23);
  const dom = f[2] === "*" ? "*" : expandField(f[2], 1, 31);
  const month = f[3] === "*" ? "*" : expandField(f[3], 1, 12);
  // 0 and 7 are both Sunday in cron. Normalised so `* * * * 7` is not read as
  // an out-of-range field and silently rejected.
  const dowRaw = f[4] === "*" ? "*" : expandField(f[4], 0, 7);
  const dow = dowRaw === "*" ? "*" : dowRaw === null ? null : [...new Set(dowRaw.map((d) => d % 7))];
  if (!minutes || !hours || dom === null || month === null || dow === null) {
    return { unreadable: `unsupported field syntax in "${schedule}"` };
  }

  const fireMinutes: number[] = [];
  for (const h of hours) for (const m of minutes) fireMinutes.push(h * 60 + m);
  fireMinutes.sort((a, b) => a - b);

  // dom/dow OR semantics: when BOTH are restricted, cron fires if EITHER matches.
  const dayMatches = (d: Date): boolean => {
    if (month !== "*" && !month.includes(d.getUTCMonth() + 1)) return false;
    const domOk = dom === "*" || dom.includes(d.getUTCDate());
    const dowOk = dow === "*" || dow.includes(d.getUTCDay());
    if (dom === "*") return dowOk;
    if (dow === "*") return domOk;
    return domOk || dowOk;
  };

  const matchingDayOffsets: number[] = [];
  for (let i = 0; i <= CRON_LOOKAHEAD_DAYS; i++) {
    const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate() + i));
    if (dayMatches(d)) matchingDayOffsets.push(i);
  }
  // Fewer than two matching days in ten weeks means an annual-ish schedule whose
  // period we cannot bound from this window. Saying so beats returning the
  // window length, which would read as a 70-day interval and never alarm.
  if (matchingDayOffsets.length < 2) {
    return { unreadable: `fewer than 2 matching days in the next ${CRON_LOOKAHEAD_DAYS}d — period not bounded` };
  }

  let maxDayGap = 0;
  for (let i = 1; i < matchingDayOffsets.length; i++) {
    maxDayGap = Math.max(maxDayGap, matchingDayOffsets[i] - matchingDayOffsets[i - 1]);
  }

  let intraDayMax = 0;
  for (let i = 1; i < fireMinutes.length; i++) {
    intraDayMax = Math.max(intraDayMax, fireMinutes[i] - fireMinutes[i - 1]);
  }
  // The gap that straddles midnight: last fire of one matching day to the first
  // fire of the next matching day. For a daily 23:00 cron this is the ONLY gap,
  // and omitting it would leave intervalMinutes at 0.
  const crossDayGap = maxDayGap * MINUTES_PER_DAY - fireMinutes[fireMinutes.length - 1] + fireMinutes[0];

  return {
    intervalMinutes: Math.max(intraDayMax, crossDayGap),
    firesPerMatchingDay: fireMinutes.length,
  };
}

// ───────────────────────────── the route ──────────────────────────────────────

/** Runs per worker in the sparkline. Bounded: one query per worker, and the tab renders a strip. */
const SPARKLINE_RUNS_DEFAULT = 24;
const SPARKLINE_RUNS_MAX = 100;

/** Error tail per worker. The heartbeat writer already caps each run's array at 20. */
const ERROR_TAIL_MAX = 25;

/** Trailing window for the rate panels (signals hit rate, position-check mismatches). */
const RATE_WINDOW_DAYS = 30;

/** Latest eval runs scanned to derive the per-task canary state. */
const EVAL_RUNS_SCAN = 25;

/** Heartbeats from names outside the fleet. Bounded — this is a diagnostic, not a feed. */
const ORPHAN_SCAN = 200;

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

type WorkerStatus = "healthy" | "overdue" | "never_reported" | "unknown";

interface HeartbeatRunRow {
  started_at: string;
  finished_at: string;
  ok: boolean;
  rows_claimed: number | null;
  rows_processed: number | null;
  rows_failed: number | null;
  errors: unknown;
}

export async function GET(req: NextRequest) {
  const auth = await authenticateOperator(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const db = auth.db;

  const p = req.nextUrl.searchParams;
  const runs = Math.min(Math.max(Math.floor(numberParam(p.get("runs"), SPARKLINE_RUNS_DEFAULT)), 1), SPARKLINE_RUNS_MAX);

  // The ledger entry goes first — nothing has been disclosed yet, so a failed
  // append can still be answered by not disclosing anything (X11.1, and the
  // ordering `/api/ops/tenants` establishes for every ops route).
  const logged = await logOpsView(db, auth.operatorId, { view: "pipeline", tenantFilter: null, params: { runs } });
  if (!logged.ok) return NextResponse.json({ error: logged.error }, { status: logged.status });

  const now = new Date();
  const degraded: string[] = [];

  try {
    const workers = await Promise.all(FLEET.map((w) => buildWorker(db, w, now, runs)));
    for (const w of workers) for (const d of w.degraded) degraded.push(`${w.worker}: ${d}`);

    const [orphans, releaseLag, evalCanary, signalsHitRate, positionChecks, graphLinks, adjudication, marketVault] = await Promise.all([
      loadOrphanHeartbeats(db),
      loadReleaseLag(db, now),
      loadEvalCanary(db),
      loadSignalsHitRate(db, now),
      loadPositionChecks(db, now),
      loadGraphLinks(db, now),
      loadAdjudication(db),
      loadMarketVault(db, now),
    ]);
    for (const d of [orphans.error, releaseLag.error, evalCanary.error, signalsHitRate.error, positionChecks.error, graphLinks.error, adjudication.error, marketVault.error]) {
      if (d) degraded.push(d);
    }

    const counts = {
      cron_scheduled: workers.length,
      healthy: workers.filter((w) => w.status === "healthy").length,
      overdue: workers.filter((w) => w.status === "overdue").length,
      never_reported: workers.filter((w) => w.status === "never_reported").length,
      unknown: workers.filter((w) => w.status === "unknown").length,
      unscheduled: UNSCHEDULED_WORKERS.length,
    };

    return NextResponse.json({
      view: "pipeline",
      generated_at: now.toISOString(),
      // `ok:false` at the top so a client that renders nothing else still cannot
      // present a partial read as a complete one.
      ok: degraded.length === 0,
      degraded,
      counts,
      workers,
      unscheduled_workers: UNSCHEDULED_WORKERS,
      orphan_heartbeats: orphans.rows,
      release_lag: releaseLag.value,
      eval_canary: evalCanary.value,
      signals_hit_rate: signalsHitRate.value,
      position_checks: positionChecks.value,
      graph_links: graphLinks.value,
      adjudication: adjudication.value,
      market_vault: marketVault.value,
      // X40.10 "calibration, not constants": the tonnage lane's tunables are
      // config, surfaced here verbatim — miss/relist economics, the war-risk
      // allowance, the motivation discounts and τ defaults, never buried in code
      tonnage_lane_config: x40Config(),
      ...envelope(),
    });
  } catch (e) {
    console.error(`[ops:pipeline] operator=${auth.operatorId}`, e);
    return NextResponse.json({ error: "the ops view could not be loaded — it has been logged" }, { status: 500 });
  }
}

// ───────────────────────────── per worker ─────────────────────────────────────

async function buildWorker(db: SupabaseClient, w: CronWorker, now: Date, runs: number) {
  const workerDegraded: string[] = [];

  const cron = parseCron(w.schedule, now);
  const intervalMinutes = "unreadable" in cron ? null : cron.intervalMinutes;
  if ("unreadable" in cron) workerDegraded.push(`cron schedule "${w.schedule}" is unreadable: ${cron.unreadable}`);

  const queueSpec = QUEUES[w.worker];
  const [runsRes, queue] = await Promise.all([
    db
      .from("worker_runs")
      .select("started_at, finished_at, ok, rows_claimed, rows_processed, rows_failed, errors, stats")
      .eq("worker", w.worker)
      .order("started_at", { ascending: false })
      .limit(runs),
    resolveQueue(db, w.worker, queueSpec, now),
  ]);
  if (queue.error) workerDegraded.push(`queue depth: ${queue.error}`);

  /**
   * THE THREE-WAY SPLIT, and the reason it is three ways.
   *
   *   unknown        — the heartbeat read itself failed. We know nothing. This
   *                    must never fall through to `never_reported`, which is a
   *                    positive claim ("we looked, there is nothing"), nor to
   *                    `healthy`, which is the failure this whole tab exists to
   *                    prevent. It is also NOT a thrown 500: one unreadable
   *                    worker must not blank the other twelve.
   *   never_reported — the read succeeded and returned zero rows. The cron has
   *                    never fired, or the worker is not writing worker_runs.
   *   overdue        — it has run, and then stopped. Different fault, different
   *                    first question ("what changed at that timestamp").
   */
  if (runsRes.error) {
    return {
      worker: w.worker,
      cron_path: w.cronPath,
      schedule: w.schedule,
      cron_interval_minutes: intervalMinutes,
      status: "unknown" as WorkerStatus,
      status_note: "the worker_runs read failed — this worker's state is UNKNOWN, which is not the same as healthy and not the same as never-reported.",
      last_run: null,
      overdue_by_minutes: null,
      silent_multiple: null,
      sparkline: [],
      window: { runs_returned: 0, runs_requested: runs },
      totals: null,
      error_tail: { errors: [], total: 0, truncated: false, note: "not read" },
      queue,
      degraded: [...workerDegraded, `worker_runs read failed: ${runsRes.error.message}`],
    };
  }

  // Newest-first from the database (that is the index's direction); flipped to
  // oldest→newest here because that is the order a sparkline is drawn in AND
  // the order `detectWorkerDry` documents for its `runs` input. Handing a UI a
  // reversed series is a chart that reads backwards and nobody notices.
  const rows = ((runsRes.data ?? []) as HeartbeatRunRow[]).slice().reverse();
  const latest = rows.length > 0 ? rows[rows.length - 1] : null;

  let status: WorkerStatus;
  let statusNote: string;
  let overdueBy: number | null = null;
  let silentMultiple: number | null = null;

  if (!latest) {
    status = "never_reported";
    statusNote =
      `${w.worker} has a cron entry (${w.schedule}) and ZERO rows in worker_runs. Either the cron has never fired, or ` +
      `the worker is not calling withHeartbeat. Everything downstream of it has never been produced, and no error was ` +
      `raised anywhere — this is the state the tab exists for, not a blank row.`;
  } else if (intervalMinutes === null) {
    status = "unknown";
    statusNote = "the cron schedule could not be parsed, so 'late' has no definition for this worker — reported unknown rather than assumed healthy.";
  } else {
    /**
     * FINISHED, not started. A run that began and never returned (hung on a
     * provider call, OOM-killed mid-batch) is a dead worker for every purpose
     * this screen serves; keying on `started_at` would let a permanently hung
     * worker look alive forever. Same rule `detectWorkerSilent` documents for
     * its input, kept identical here so the tab and the alarm cannot disagree
     * about which workers are late.
     */
    const finished = Date.parse(latest.finished_at);
    if (!Number.isFinite(finished)) {
      status = "unknown";
      statusNote = `the latest heartbeat's finished_at ("${latest.finished_at}") is unparseable — a corrupt timestamp must not certify a worker as healthy.`;
    } else {
      const elapsedMin = (now.getTime() - finished) / MINUTE_MS;
      silentMultiple = Math.round((elapsedMin / intervalMinutes) * 100) / 100;
      // Strictly greater, and the multiple IS the grace — no second slack term.
      // Both rules come from WORKER_SILENT_INTERVAL_MULTIPLE's own comment, and
      // the threshold is imported so this tab and the detector move together.
      if (elapsedMin > WORKER_SILENT_INTERVAL_MULTIPLE * intervalMinutes) {
        status = "overdue";
        overdueBy = Math.round(elapsedMin - WORKER_SILENT_INTERVAL_MULTIPLE * intervalMinutes);
        statusNote =
          `Last completed run ${latest.finished_at} — ${silentMultiple}× its ${intervalMinutes}m interval, past the ` +
          `${WORKER_SILENT_INTERVAL_MULTIPLE}× line. ${silentMultiple >= WORKER_SILENT_ESCALATE_MULTIPLE ? "Past " + WORKER_SILENT_ESCALATE_MULTIPLE + "× as well: sustained, not one late tick." : "One missed cycle sits inside scheduler jitter; this is past that."}`;
      } else {
        status = "healthy";
        statusNote = `Last completed run ${latest.finished_at}, ${silentMultiple}× its ${intervalMinutes}m interval — inside the ${WORKER_SILENT_INTERVAL_MULTIPLE}× line.`;
      }
    }
  }

  const totals = rows.length
    ? {
        runs: rows.length,
        runs_ok: rows.filter((r) => r.ok).length,
        runs_threw: rows.filter((r) => !r.ok).length,
        rows_claimed: sumOrNull(rows.map((r) => r.rows_claimed)),
        rows_processed: sumOrNull(rows.map((r) => r.rows_processed)),
        rows_failed: sumOrNull(rows.map((r) => r.rows_failed)),
      }
    : null;

  return {
    worker: w.worker,
    cron_path: w.cronPath,
    schedule: w.schedule,
    cron_interval_minutes: intervalMinutes,
    fires_per_matching_day: "unreadable" in cron ? null : cron.firesPerMatchingDay,
    status,
    status_note: statusNote,
    last_run: latest
      ? {
          started_at: latest.started_at,
          finished_at: latest.finished_at,
          ok: latest.ok,
          duration_ms: durationMs(latest.started_at, latest.finished_at),
          rows_claimed: latest.rows_claimed,
          rows_processed: latest.rows_processed,
          rows_failed: latest.rows_failed,
          // X38 R8: the pooled lanes' latency + observed concurrency, ON the
          // cockpit surface — "slow" is a number here, not a feeling
          latency: (latest as { stats?: { latency?: unknown } }).stats?.latency ?? null,
        }
      : null,
    overdue_by_minutes: overdueBy,
    silent_multiple: silentMultiple,
    sparkline: rows.map((r) => ({
      started_at: r.started_at,
      duration_ms: durationMs(r.started_at, r.finished_at),
      ok: r.ok,
      claimed: r.rows_claimed,
      processed: r.rows_processed,
      failed: r.rows_failed,
    })),
    window: { runs_returned: rows.length, runs_requested: runs },
    totals,
    error_tail: errorTail(rows),
    queue,
    /**
     * The dry-run shape, surfaced next to the numbers that produce it rather
     * than left for the reader to compute. `detectWorkerDry` owns the alarm
     * (and its consecutive-run rule); this is the same fact rendered, so an
     * operator reading the tab and an operator reading the anomaly see one
     * story. Only asserted when the depth is a real number — a null depth
     * cannot support the claim, and WORKER_DRY_MIN_QUEUE is the detector's own
     * "one waiting row is still a waiting row" floor.
     */
    dry_last_run:
      latest && typeof queue.depth === "number" && queue.depth >= WORKER_DRY_MIN_QUEUE
        ? (latest.rows_processed ?? 0) === 0
        : null,
    degraded: workerDegraded,
  };
}

// ───────────────────────────── queue depth ────────────────────────────────────

/**
 * QUEUE DEPTH IS PER-WORKER AND SHAPED LIKE THAT WORKER'S ACTUAL CLAIM.
 *
 * There is no shared claim column in this codebase — `messages.processed_at`,
 * `evidence.anonymized_at`, `market_*.is_released`, `watch_cursors.cursor_id`
 * and `signals_predictions.evaluated_at` are five different mechanisms. A
 * generic "count the unprocessed rows" would be wrong for four of them, and
 * wrong quietly: it would return a plausible integer.
 *
 * `kind` is part of the answer, not decoration:
 *   claim       — rows wait until a worker takes them. Depth means backlog.
 *   cursor      — rows past a stored cursor. Depth means unconsumed.
 *   working_set — every run reprocesses the same live rows. Depth is NOT a
 *                 backlog; a worker holding steady at 40 is healthy.
 *   none        — this worker has no queue at all. `depth` is NULL, which is
 *                 the whole point: `worker_dry` reads `queue > 0`, so reporting
 *                 0 here would certify a broken worker as correctly idle, and
 *                 reporting 0 in a UI reads as "drained" rather than "n/a".
 *
 * Where a depth is an upper or lower bound (a filter the worker applies that we
 * cannot cheaply reproduce), the bound is stated on the row rather than rounded
 * away. A number without its caveat is how an operator concludes the queue is
 * fine.
 */
type QueueKind = "claim" | "cursor" | "working_set" | "none";

interface QueueResult {
  kind: QueueKind;
  depth: number | null;
  /** What "waiting" means for this worker, and any bound on the number. */
  note: string;
  error?: string;
}

type Counter = (db: SupabaseClient, now: Date) => Promise<{ depth: number | null; error?: string }>;

/** One exact count. `head: true` so a depth probe never ships the rows themselves. */
async function count(
  build: () => PromiseLike<{ count: number | null; error: { message: string } | null }>,
): Promise<{ depth: number | null; error?: string }> {
  try {
    const { count: n, error } = await build();
    // supabase-js RESOLVES on a database error rather than rejecting. An
    // undestructured error here would leave `n` null and, with a `?? 0`
    // anywhere downstream, print a drained queue for a table we could not read.
    if (error) return { depth: null, error: error.message };
    return { depth: typeof n === "number" ? n : null, error: typeof n === "number" ? undefined : "no count returned" };
  } catch (e) {
    return { depth: null, error: e instanceof Error ? e.message : String(e) };
  }
}

async function sumCounts(parts: { depth: number | null; error?: string }[]): Promise<{ depth: number | null; error?: string }> {
  const errors = parts.filter((p) => p.error).map((p) => p.error!);
  // A PARTIAL SUM IS NOT A DEPTH. If one of four market tables could not be
  // counted, the total is smaller than the truth by an unknown amount and
  // reporting it would understate a backlog — the exact direction that makes an
  // embargo breach look survivable.
  if (errors.length > 0) return { depth: null, error: errors.join("; ") };
  return { depth: parts.reduce((a, p) => a + (p.depth ?? 0), 0) };
}

const MARKET_TABLES = ["market_tonnage", "market_cargoes", "market_negos", "market_fixtures"] as const;

const QUEUES: Record<string, { kind: QueueKind; note: string; counter?: Counter }> = {
  "email-sync": {
    kind: "cursor",
    note:
      "Per-folder high-water marks on channel_accounts.sync_state (X42.29) — the sync over-fetches and dedup " +
      "absorbs it, so a lost cursor is slow, never loss. The intake dimension: per-folder age-of-newest-unsynced.",
    counter: (db) =>
      count(() => db.from("channel_accounts").select("id", { count: "exact", head: true }).eq("channel", "email").eq("status", "active")),
  },
  "company-link-backfill": {
    kind: "claim",
    note:
      "UPPER BOUND. Unlinked contacts (company_id null) for the tenant. The worker only considers those carrying an " +
      "email address — company_link_backlog() filters on channel_ids->'email' — and a contact whose only address is " +
      "freemail is a permanent resident of this count (no company is derivable from gmail, correctly). So the depth " +
      "does NOT drain to zero and must not be read as a backlog that should. Stated rather than silently rounded: " +
      "the signal is the count GROWING between weekly passes (X42.33s).",
    counter: (db) =>
      count(() => db.from("contacts").select("id", { count: "exact", head: true }).is("company_id", null)),
  },
  "client-profile": {
    kind: "none",
    note:
      "No queue. The nightly derivation sweeps every desk and rewrites its row; a desk with no row is " +
      "covered by the copilot capability's derive-on-first-read (X42.19d). depth is null, not 0.",
  },
  "signature-mine": {
    kind: "claim",
    note:
      "EXACT. X46.9: inbound messages the miner envelope-read (mined_at set) whose R2 body was never " +
      "signature-parsed (mine_signature_at null, raw_ref present) — precisely the worker's scan filter, " +
      "so the depth drains to zero as the nightly pass runs.",
    counter: (db) =>
      count(() =>
        db
          .from("messages")
          .select("id", { count: "exact", head: true })
          .eq("direction", "inbound")
          .not("mined_at", "is", null)
          .is("mine_signature_at", null)
          .not("raw_ref", "is", null),
      ),
  },
  extract: {
    kind: "claim",
    note: "messages awaiting extraction: direction=inbound, processed_at is null (lib/pipeline/extract.ts's own claim filter).",
    counter: (db) =>
      count(() => db.from("messages").select("id", { count: "exact", head: true }).is("processed_at", null).eq("direction", "inbound")),
  },
  "detect-fixtures": {
    kind: "claim",
    note:
      "UPPER BOUND. Inbound messages triaged fixture_report with extraction complete. The worker additionally skips " +
      "any message with a COMPLETED fixture_detection_runs row, which is a per-message lookup and is not subtracted " +
      "here — so this counts candidates, not strictly unclaimed rows. Stated rather than silently rounded: a depth " +
      "that only ever grows is the signal, and the bound does not hide it.",
    counter: (db) =>
      count(() =>
        db
          .from("messages")
          .select("id", { count: "exact", head: true })
          .not("processed_at", "is", null)
          .eq("direction", "inbound")
          .contains("triage_labels", { labels: ["fixture_report"] }),
      ),
  },
  anonymize: {
    kind: "claim",
    note:
      "UPPER BOUND. Evidence with anonymized_at null, is_own_origin false, quarantined false — the cursor the worker " +
      "advances. Its publishable-fact-type list and 24h delay window are module-private constants in " +
      "lib/pipeline/anonymize.ts, so they are not applied here; re-typing them would be a second copy that drifts.",
    counter: (db) =>
      count(() =>
        db
          .from("evidence")
          .select("id", { count: "exact", head: true })
          .is("anonymized_at", null)
          .eq("is_own_origin", false)
          .eq("quarantined", false),
      ),
  },
  "outreach-send": {
    kind: "claim",
    note: "outreach_log rows approved and unsent (status='approved', sent_at is null) — the worker's exact claim filter.",
    counter: (db) =>
      count(() => db.from("outreach_log").select("id", { count: "exact", head: true }).eq("status", "approved").is("sent_at", null)),
  },
  "mine-mailbox": {
    kind: "none",
    note:
      "No global claim queue. The X34.1 mining pass claims per-row (messages.mined_at is null, X42.10): " +
      "its backlog is unmined inbound history PER TENANT, not a count this tab can honestly total. " +
      "X55.6: the cron is DEAD — the lane is event-fired by email-sync on new mail ({tenant_id}-scoped) " +
      "plus this route on demand. X38: the lane pools RAW_SCAN_POOL=16 (raw reads) + JUDGE_POOL=16 " +
      "(cascade judgments); p50/p95 latency and observed concurrency ride the heartbeat stats (R8 — a " +
      "lane at concurrency 1 is the anomaly to watch).",
  },
  "counterparty-resolve": {
    kind: "claim",
    note:
      "Unresolved companies: role/can_supply_tonnage null — the X29 resolver's exact claim filter " +
      "(lib/mining/resolve.ts). X38: RESOLVE_POOL=16 per invocation (hours → minutes); latency + observed " +
      "concurrency ride the heartbeat stats (R8).",
    counter: (db) =>
      count(() => db.from("companies").select("id", { count: "exact", head: true }).is("can_supply_tonnage", null)),
  },
  "graph-update": {
    kind: "none",
    note:
      "No global claim queue. The X30.3 graph writer advances a per-tenant watermark (mining_cursor.graphed_before) " +
      "behind extraction; the access-ledger publish rides the same run. Its backlog is evidence newer than the " +
      "cursor — per-tenant state. A cursor stuck behind a growing extraction queue is what worker_dry watches.",
  },
  "vessel-find": {
    kind: "claim",
    note:
      "Pending aliases awaiting resolution: vessel_aliases rows with imo null — the X35 lane's exact queue " +
      "(lib/pipeline/vessel-find.ts). X55.2: the cron is DEAD — the queue drains ON DEMAND (a hull entering " +
      "a live order's circle fires the instrument; the desk/loop asks via lane_trigger), and the X35.0 " +
      "backoff (7d, then 30d) is now a DEDUP on the fire, not a metronome — a same-window re-ask answers " +
      "from the cache. X38: VESSEL_FIND_POOL=16 (aliases pooled, the ladder serial within each) with " +
      "latency + observed concurrency in the heartbeat (R8).",
    counter: (db) =>
      count(() => db.from("vessel_aliases").select("id", { count: "exact", head: true }).is("imo", null)),
  },
  "reply-resolve": {
    kind: "none",
    note:
      "No global claim queue. The X37.2 worker advances a per-tenant watermark (mining_cursor.replied_before) " +
      "behind ingest: its backlog is inbound replies newer than that cursor from counterparties we wrote to — " +
      "per-tenant state. X38: REPLY_POOL=16 for judgments (verdicts then apply serially per contact); latency " +
      "in the heartbeat stats (R8). The verdict mix (chips vs noise) is the health signal.",
  },
  sanctions: {
    kind: "claim",
    note:
      "LOWER BOUND. Companies + contacts + vessels never screened (sanctions_checked_at is null). The worker also " +
      "re-screens entities whose check has gone stale; that staleness window is module-private, so the re-screen " +
      "backlog is not counted. A zero here therefore means 'nothing unscreened', not 'nothing due'.",
    counter: async (db) =>
      sumCounts([
        await count(() => db.from("companies").select("id", { count: "exact", head: true }).is("sanctions_checked_at", null)),
        await count(() => db.from("contacts").select("id", { count: "exact", head: true }).is("sanctions_checked_at", null)),
        await count(() => db.from("vessels").select("imo", { count: "exact", head: true }).is("sanctions_checked_at", null)),
      ]),
  },
  release: {
    kind: "claim",
    note:
      "Market rows due for release across all four market tables: is_released=false and release_at <= now — Phase B's " +
      "own filter in lib/market/release.ts. Distinct from release_lag below, which applies the grace period.",
    counter: async (db, now) =>
      sumCounts(
        await Promise.all(
          MARKET_TABLES.map((t) =>
            count(() =>
              db.from(t).select("id", { count: "exact", head: true }).eq("is_released", false).lte("release_at", now.toISOString()),
            ),
          ),
        ),
      ),
  },
  "backtest-eval": {
    kind: "claim",
    note: "signals_predictions awaiting evaluation (evaluated_at is null) — the partial index 0022 creates for exactly this scan.",
    counter: (db) =>
      count(() => db.from("signals_predictions").select("id", { count: "exact", head: true }).is("evaluated_at", null)),
  },
  watch: {
    kind: "cursor",
    note:
      "Source rows past the watcher's stored cursors (watch_cursors), summed over its three sources. This is the " +
      "watcher's claim mechanism: detection advances the cursor, so unconsumed rows here mean detection is stalled — " +
      "which a heartbeat reporting events_detected=0 cannot distinguish from a genuinely quiet market.",
    counter: async (db) => {
      const { data, error } = await db.from("watch_cursors").select("source, cursor_id");
      if (error) return { depth: null, error: `watch_cursors: ${error.message}` };
      const cursor = new Map<string, number>();
      for (const r of (data ?? []) as { source: string; cursor_id: number | string }[]) {
        cursor.set(r.source, Number(r.cursor_id) || 0);
      }
      // A missing cursor row means the watcher has never consumed that source —
      // cursor 0, so every row counts. Defaulting to "skip this source" would
      // hide precisely the never-started case.
      const parts = await Promise.all([
        count(() => db.from("route_risk_events").select("id", { count: "exact", head: true }).gt("id", cursor.get("route_risk_events") ?? 0)),
        count(() => db.from("port_context").select("id", { count: "exact", head: true }).gt("id", cursor.get("port_context") ?? 0)),
        count(() =>
          db
            .from("market_index_snapshots")
            .select("id", { count: "exact", head: true })
            .eq("is_published", true)
            .gt("id", cursor.get("market_index_snapshots") ?? 0),
        ),
      ]);
      return sumCounts(parts);
    },
  },
  "chain-watch": {
    kind: "claim",
    note:
      "Recorded lane handoffs past the 10-min stall window with no successor (lane_run_intents: next_phase set and " +
      "not done, resurrections under the cap). X55.4: the chain relay is RETIRED — the lane no longer writes " +
      "next_phase, so a depth here can only ever be a PRE-RETIREMENT stranded intent (the window closes 6 h " +
      "after the last one stalled). The live counterpart is the loop-wake sweep's stalled-running resurrection.",
    counter: (db) =>
      count(() =>
        db
          .from("lane_run_intents")
          .select("id", { count: "exact", head: true })
          .not("next_phase", "is", null)
          .neq("next_phase", "done")
          .lt("last_phase_at", new Date(Date.now() - 10 * 60_000).toISOString())
          .gt("last_phase_at", new Date(Date.now() - 6 * 3600_000).toISOString())
          .lt("resurrections", 4),
      ),
  },
  "voyage-progress": {
    kind: "working_set",
    note:
      "Active voyages (status != 'complete'). NOT a backlog: every run reprocesses the whole set, so a steady number " +
      "here is the healthy shape. It is reported because worker_dry keys on queue > 0 — a run that progresses zero " +
      "voyages while voyages are live is still the silent failure the detector is for.",
    counter: (db) => count(() => db.from("voyages").select("id", { count: "exact", head: true }).neq("status", "complete")),
  },
  resolve: {
    kind: "none",
    note:
      "No claim queue. resolve re-scans a rolling 30-day evidence window every run and recomputes; there is no " +
      "unclaimed set to count. depth is null, not 0 — 0 would tell worker_dry the queue is drained and exempt a " +
      "broken resolve run from the silent-failure alarm forever.",
  },
  ais: {
    kind: "none",
    note:
      "No claim queue. The watched fleet is assembled per run from active voyages, recent matching candidates and " +
      "open-tonnage evidence, then capped — a priority slice, not a backlog. Depth is not defined for it.",
  },
  "news-refresh": {
    kind: "none",
    note:
      "No claim queue. The X17 situation layer fetches whitelisted sources twice daily; notes and bans land as " +
      "rows, not as a queue waiting to drain.",
  },
  "ais-sweep": {
    kind: "none",
    note:
      "No claim queue. The X14.1 discovery sweep rotates the sweep_geometry doctrine circles by day (X42.20f — " +
      "WATCHED_BASINS is deleted), capped at SWEEP_MAX_AREAS_PER_RUN per run (credit budget) — the circle " +
      "rotation is the backlog, and it is a named constant, not a table. Circles skipped today are in " +
      "basins_skipped_budget on the heartbeat stats; order-commissioned sweeps (X42.20b) run beside it.",
  },
  // X42.34(ii): the rolling AIS feed — no claim queue; the window's frames
  // and positions_written on the heartbeat ARE the liveness signal.
  "ais-stream": {
    kind: "none",
    note:
      "No claim queue. The X42.34(ii) rolling feed holds one 240 s websocket window per run (cron every 5 min), " +
      "bounded by open-order circles ∪ sweep_geometry; frames/positions_written on the heartbeat are the liveness signal.",
  },
  "signals-fit": {
    kind: "none",
    note: "No claim queue. A weekly refit over the whole fixture/evidence history; nothing waits for it in a countable sense.",
  },
  "bunker-refresh": {
    kind: "none",
    note:
      "No claim queue. X46.4: the bulugo poll APPENDS to bunker_prices every 3h; staleness is a read-path " +
      "property (bunkerQuote serves last-known with the age NAMED past 12h, then the labelled env/config " +
      "chain), so the liveness signal is the heartbeat's rows_written + as_of, not a table depth.",
  },
  "calibration-fit": {
    kind: "none",
    note: "No claim queue. A monthly refit over trailing estimates vs fixtures; nothing waits for it in a countable sense.",
  },
  "loop-wake": {
    kind: "claim",
    note:
      "EXACT. X51.2: parked resolution loops whose TIMER is due (status='parked', wake_at <= now) — precisely the " +
      "dispatcher's own scan, so the depth drains to zero as it runs. Loops parked on an EVENT are deliberately NOT " +
      "counted: they are waiting on a worker completion, not on this cron, and counting them would show a backlog " +
      "the cron cannot drain. A depth that stays high means the wake fired and the hop did not — read loop_steps.",
    counter: (db) =>
      count(() =>
        db
          .from("resolution_loops")
          .select("id", { count: "exact", head: true })
          .eq("status", "parked")
          .not("wake_at", "is", null)
          .lte("wake_at", new Date().toISOString()),
      ),
  },
};

async function resolveQueue(
  db: SupabaseClient,
  worker: string,
  spec: { kind: QueueKind; note: string; counter?: Counter } | undefined,
  now: Date,
): Promise<QueueResult> {
  /**
   * A worker in `vercel.json` with no entry in QUEUES is a gap in THIS file, and
   * it says so. The alternative — defaulting to kind "none" — would make a
   * forgotten mapping indistinguishable from a deliberate "this worker has no
   * queue", and the forgotten one would never be found.
   */
  if (!spec) {
    return {
      kind: "none",
      depth: null,
      note: `no queue mapping for "${worker}" in /api/ops/pipeline — a gap in the cockpit, not a statement that the worker has no queue.`,
      error: "unmapped queue",
    };
  }
  if (!spec.counter) return { kind: spec.kind, depth: null, note: spec.note };
  const r = await spec.counter(db, now);
  return { kind: spec.kind, depth: r.error ? null : r.depth, note: spec.note, ...(r.error ? { error: r.error } : {}) };
}

/**
 * The error tail, bounded AND labelled.
 *
 * `withHeartbeat` already caps each run's array at 20 entries and appends its
 * own "…and N more" marker, so a single row is bounded — but a 24-run window is
 * not, and a poisoned batch across a day would ship hundreds of strings to a
 * browser. The cap here is over the flattened tail, newest run first, and
 * `truncated` plus `total` ride along: a tail that silently ends looks like a
 * worker that stopped erroring, which is the opposite of what it means.
 */
function errorTail(rowsOldestFirst: HeartbeatRunRow[]) {
  const collected: { at: string; error: string }[] = [];
  let total = 0;
  for (let i = rowsOldestFirst.length - 1; i >= 0; i--) {
    const r = rowsOldestFirst[i];
    const errs = Array.isArray(r.errors) ? r.errors.filter((e): e is string => typeof e === "string") : [];
    total += errs.length;
    for (const e of errs) if (collected.length < ERROR_TAIL_MAX) collected.push({ at: r.started_at, error: e });
  }
  const truncated = total > collected.length;
  return {
    errors: collected,
    total,
    truncated,
    note: truncated
      ? `showing the ${collected.length} most recent of ${total} errors across this window — the tail is CUT, not exhausted.`
      : `all ${total} errors in this window are shown.`,
  };
}

/** Sum, but null if every entry is null: "no worker reported this" is not zero work done. */
function sumOrNull(values: (number | null)[]): number | null {
  const nums = values.filter((v): v is number => typeof v === "number");
  return nums.length === 0 ? null : nums.reduce((a, b) => a + b, 0);
}

function durationMs(startedAt: string, finishedAt: string): number | null {
  const a = Date.parse(startedAt);
  const b = Date.parse(finishedAt);
  return Number.isFinite(a) && Number.isFinite(b) ? b - a : null;
}

// ───────────────────────── platform-wide panels ───────────────────────────────

/**
 * Heartbeats written under a name the scheduler does not know.
 *
 * The join between `vercel.json` and `worker_runs` is a STRING — the cron path
 * stem against `withHeartbeat`'s first argument — and nothing enforces it. A
 * worker that passes "release-worker" where its cron path says "release" writes
 * heartbeats forever while this tab reports `release` as never-reported. That
 * pair of rows, side by side, is the only thing that makes the typo visible.
 */
async function loadOrphanHeartbeats(db: SupabaseClient) {
  const known = FLEET.map((w) => w.worker);
  const { data, error } = await db
    .from("worker_runs")
    .select("worker, started_at")
    .not("worker", "in", `(${known.join(",")})`)
    .order("started_at", { ascending: false })
    .limit(ORPHAN_SCAN);
  /*
   * `rows: null` on failure, NOT `rows: []`.
   *
   * An empty array renders as "0 / none", which is a POSITIVE claim — "we
   * looked, there are no orphan heartbeats" — made from a query that failed.
   * That is the exact substitution this whole tab exists to prevent, and the
   * error only reached the operator via the top-level `degraded` list, several
   * panels away from the confident zero it contradicts. `null` means "we could
   * not tell", which the renderer shows as unknown rather than as clean.
   */
  if (error) return { rows: null, error: `orphan_heartbeats: ${error.message}` };
  const seen = new Map<string, string>();
  for (const r of (data ?? []) as { worker: string; started_at: string }[]) {
    if (!seen.has(r.worker)) seen.set(r.worker, r.started_at);
  }
  return {
    rows: [...seen.entries()].map(([worker, last_started_at]) => ({
      worker,
      last_started_at,
      note: "writes heartbeats under a name with no vercel.json cron entry — a removed cron still being invoked, or a name that does not match its cron path stem.",
    })),
    error: null as string | null,
  };
}

/**
 * Release-cursor lag: the oldest row past its embargo deadline, per market table.
 *
 * X11.3.4 is explicit that this is not a backlog metric — "an embargo backlog is
 * a product breach, desks are entitled to that data". The market plane is
 * give-to-get: a desk contributed its own fixtures against a stated ladder
 * (negos 3h, fixtures 12h) and a row past `release_at` is data it is owed.
 *
 * Computed from the MARKET TABLES, not from `market_contributions`, because
 * `is_released=false AND release_at <= now` is literally the release worker's
 * own Phase-B claim (lib/market/release.ts) — the same rows it would flip. The
 * contributions table carries a per-contribution `release_at` for the P&C
 * re-check at flip time; measuring lag there would answer a different question
 * (which contributor is owed) and would diverge from the worker's own view of
 * what is due. `detectReleaseLag` takes contribution rows; that difference is
 * deliberate on its side and stated here so nobody "fixes" one to match the
 * other without deciding which question they are answering.
 *
 * The grace is RELEASE_LAG_GRACE_MINUTES — 15m release bucket plus one cron
 * tick — imported, not re-typed, so the tab cannot quietly disagree with the
 * alarm about what "late" means.
 */
async function loadReleaseLag(db: SupabaseClient, now: Date) {
  const cutoff = new Date(now.getTime() - RELEASE_LAG_GRACE_MINUTES * MINUTE_MS).toISOString();
  const results = await Promise.all(
    MARKET_TABLES.map(async (table) => {
      // One query answers both halves: an exact count over the whole filter plus
      // the single oldest row. A second query for the oldest could see a
      // different snapshot and report a count and a row that disagree.
      const { data, error, count: n } = await db
        .from(table)
        .select("id, release_at", { count: "exact" })
        .eq("is_released", false)
        .lte("release_at", cutoff)
        .order("release_at", { ascending: true })
        .limit(1);
      if (error) return { table, error: error.message };
      const oldest = ((data ?? []) as { id: string; release_at: string }[])[0] ?? null;
      const overdueMinutes = oldest ? Math.round((now.getTime() - Date.parse(oldest.release_at)) / MINUTE_MS) : null;
      return {
        table,
        overdue_rows: typeof n === "number" ? n : null,
        oldest_release_at: oldest?.release_at ?? null,
        oldest_row_id: oldest?.id ?? null,
        oldest_overdue_minutes: overdueMinutes,
        breach:
          (overdueMinutes ?? 0) >= RELEASE_LAG_SEVERE_MINUTES || (typeof n === "number" && n >= RELEASE_LAG_SEVERE_ROWS),
      };
    }),
  );
  const errs = results.filter((r) => "error" in r && r.error).map((r) => `${r.table}: ${(r as { error: string }).error}`);
  return {
    value: {
      grace_minutes: RELEASE_LAG_GRACE_MINUTES,
      severe_after_minutes: RELEASE_LAG_SEVERE_MINUTES,
      severe_after_rows: RELEASE_LAG_SEVERE_ROWS,
      tables: results,
      note:
        "Rows past release_at plus the grace period (15m release bucket + one cron tick). This is a CONTRACTUAL " +
        "measure, not a queue: every row here is data a contributing desk is entitled to under the embargo ladder it " +
        "signed and is not receiving. `breach` marks a table overdue by a whole embargo period (the shortest rung, " +
        "3h) or across enough rows that the release worker is stopped rather than slow.",
    },
    error: errs.length ? `release_lag: ${errs.join("; ")}` : null,
  };
}

/**
 * Eval canary — the last `eval_runs` verdict, per task and overall.
 *
 * Per task as well as overall because a single "last run passed" is answerable
 * by whichever task happened to run most recently; the extraction golden set
 * going red is invisible behind a green laytime run five minutes later. A task
 * whose latest run is a FAILURE is what X11.4's `canary_red` escalates, and this
 * panel is the same fact in the tab.
 */
async function loadEvalCanary(db: SupabaseClient) {
  const { data, error } = await db
    .from("eval_runs")
    .select("id, task, model_id, path, golden_set_version, prompt_version, passed, ran_at")
    .order("ran_at", { ascending: false })
    .limit(EVAL_RUNS_SCAN);
  if (error) return { value: null, error: `eval_canary: ${error.message}` };
  const rows = (data ?? []) as {
    id: number; task: string; model_id: string; path: string;
    golden_set_version: number | null; prompt_version: string | null; passed: boolean | null; ran_at: string;
  }[];
  const latestPerTask = new Map<string, (typeof rows)[number]>();
  for (const r of rows) if (!latestPerTask.has(r.task)) latestPerTask.set(r.task, r);
  return {
    value: {
      last_run: rows[0] ?? null,
      per_task: [...latestPerTask.values()],
      // `passed: null` is a THIRD state in this column and it is not a pass.
      // An eval run that recorded no verdict tells us nothing about the model,
      // and counting it as green is how drift ships.
      red_tasks: [...latestPerTask.values()].filter((r) => r.passed !== true).map((r) => r.task),
      scanned: rows.length,
      note:
        `Latest verdict per task from the last ${EVAL_RUNS_SCAN} eval_runs. A task is listed red when its latest run ` +
        `did not pass, INCLUDING passed=null — a run with no recorded verdict is untested, not passed. A task with no ` +
        `run inside the scan window does not appear here at all; absence is not a green.`,
    },
    error: null as string | null,
  };
}

/**
 * Signals hit-rate trend: the last window against the one before it.
 *
 * Two windows, not a series, because the question this tab answers is "did the
 * signals engine get worse recently" and a two-point comparison answers it
 * without pretending to a resolution the sample does not support. The sample
 * floor is EXTRACTION_SPIKE_MIN_SAMPLE — the repo's stated MIN_N of 10, shared
 * with PrecisionView and pressureNote — imported rather than re-typed, and a
 * window below it is marked `thin_sample` instead of quoting a percentage that
 * is, in that file's words, noise wearing a percentage.
 */
async function loadSignalsHitRate(db: SupabaseClient, now: Date) {
  const recentFrom = new Date(now.getTime() - RATE_WINDOW_DAYS * DAY_MS).toISOString();
  const priorFrom = new Date(now.getTime() - 2 * RATE_WINDOW_DAYS * DAY_MS).toISOString();
  const win = (from: string, to: string | null) => {
    let q = db.from("signals_predictions").select("id", { count: "exact", head: true }).not("evaluated_at", "is", null).gte("evaluated_at", from);
    if (to) q = q.lt("evaluated_at", to);
    return q;
  };
  const [recentTotal, recentHits, priorTotal, priorHits] = await Promise.all([
    count(() => win(recentFrom, null)),
    count(() => win(recentFrom, null).eq("hit", true)),
    count(() => win(priorFrom, recentFrom)),
    count(() => win(priorFrom, recentFrom).eq("hit", true)),
  ]);
  const errs = [recentTotal, recentHits, priorTotal, priorHits].filter((r) => r.error).map((r) => r.error!);
  if (errs.length) return { value: null, error: `signals_hit_rate: ${errs.join("; ")}` };
  const bucket = (hits: number | null, total: number | null) => ({
    evaluated: total,
    hits,
    rate: typeof hits === "number" && typeof total === "number" && total > 0 ? Math.round((hits / total) * 1000) / 1000 : null,
    thin_sample: typeof total === "number" && total < EXTRACTION_SPIKE_MIN_SAMPLE,
  });
  return {
    value: {
      window_days: RATE_WINDOW_DAYS,
      min_sample: EXTRACTION_SPIKE_MIN_SAMPLE,
      recent: bucket(recentHits.depth, recentTotal.depth),
      prior: bucket(priorHits.depth, priorTotal.depth),
      note:
        `Evaluated predictions only (evaluated_at not null) — an unevaluated prediction is neither a hit nor a miss, ` +
        `and counting it as a miss would make a backlogged backtest-eval worker look like a broken signals engine. ` +
        `thin_sample marks a window under ${EXTRACTION_SPIKE_MIN_SAMPLE} observations; read direction, not a rate.`,
    },
    error: null as string | null,
  };
}

/**
 * position_checks mismatch rate — how often the AIS layer contradicts the
 * ledger's claimed position. `stale` and `contradicts` are counted separately
 * as well as together: `stale` says the CLAIM is old (over 21 days, per
 * `verdictFor`), `contradicts` says the vessel is somewhere else. One is a data
 * freshness problem and the other is a counterparty telling us something untrue,
 * and a combined rate hides which of those moved.
 */
async function loadPositionChecks(db: SupabaseClient, now: Date) {
  const from = new Date(now.getTime() - RATE_WINDOW_DAYS * DAY_MS).toISOString();
  const base = () => db.from("position_checks").select("id", { count: "exact", head: true }).gte("checked_at", from);
  const [total, stale, contradicts] = await Promise.all([
    count(() => base()),
    count(() => base().eq("verdict", "stale")),
    count(() => base().eq("verdict", "contradicts")),
  ]);
  const errs = [total, stale, contradicts].filter((r) => r.error).map((r) => r.error!);
  if (errs.length) return { value: null, error: `position_checks: ${errs.join("; ")}` };
  const n = total.depth;
  const mismatches = (stale.depth ?? 0) + (contradicts.depth ?? 0);
  return {
    value: {
      window_days: RATE_WINDOW_DAYS,
      checks: n,
      stale: stale.depth,
      contradicts: contradicts.depth,
      mismatch_rate: typeof n === "number" && n > 0 ? Math.round((mismatches / n) * 1000) / 1000 : null,
      thin_sample: typeof n === "number" && n < EXTRACTION_SPIKE_MIN_SAMPLE,
      min_sample: EXTRACTION_SPIKE_MIN_SAMPLE,
      note:
        "stale = the ledger's claimed position is over 21 days old regardless of the fix; contradicts = the vessel is " +
        "over 300nm from where it claims to be. Reported apart as well as together because they are different " +
        "problems: one is our data aging, the other is a counterparty claim that does not hold.",
    },
    error: null as string | null,
  };
}

/**
 * graph_links — the X39.8(2) panel: every vessel⇄company link carries a
 * source tier, an `as_of` and a sign, and this tab must be able to SHOW that,
 * quotable. Counts only — the per-row display lives tenant-side; what the
 * operator needs is whether the graph's provenance discipline is holding:
 * negative links accumulating (denials being recorded, X39.5), disputes
 * surfacing rather than being merged away (X39.9.5), and the freshness
 * profile of `as_of` (a graph whose links all predate the compose gate's
 * 365-day window will block every proposal at X39.4).
 */
async function loadGraphLinks(db: SupabaseClient, now: Date) {
  const base = () => db.from("vessel_contacts").select("id", { count: "exact", head: true });
  const d30 = new Date(now.getTime() - 30 * DAY_MS).toISOString();
  const d90 = new Date(now.getTime() - 90 * DAY_MS).toISOString();
  const d365 = new Date(now.getTime() - 365 * DAY_MS).toISOString();
  const [total, counterparty, marketCorr, registry, web, negative, disputed, aisWitness, commOp, f30, f90, f365, imoNull] =
    await Promise.all([
      count(() => base()),
      count(() => base().eq("source_tier", "counterparty_said")),
      count(() => base().eq("source_tier", "market_corroborated")),
      count(() => base().eq("source_tier", "registry")),
      count(() => base().eq("source_tier", "web_resolution")),
      count(() => base().lt("sign", 0)),
      count(() => base().eq("disputed", true)),
      count(() => base().eq("ais_witness", true)),
      count(() => base().eq("relation", "commercial_operator")),
      count(() => base().gte("as_of", d30)),
      count(() => base().gte("as_of", d90)),
      count(() => base().gte("as_of", d365)),
      // X46.7: the imo-less share — company-grade links wearing a vessel
      // link's clothes, invisible to every hull join, until the NOT NULL lands
      count(() => base().is("imo", null)),
    ]);
  const all = [total, counterparty, marketCorr, registry, web, negative, disputed, aisWitness, commOp, f30, f90, f365, imoNull];
  const errs = all.filter((r) => r.error).map((r) => r.error!);
  if (errs.length) return { value: null, error: `graph_links: ${errs.join("; ")}` };
  const nullPct = total.depth ? Math.round(((imoNull.depth ?? 0) / total.depth) * 1000) / 10 : 0;
  return {
    value: {
      total: total.depth,
      imo_null: imoNull.depth,
      imo_null_pct: nullPct,
      by_source_tier: {
        counterparty_said: counterparty.depth,
        market_corroborated: marketCorr.depth,
        registry: registry.depth,
        web_resolution: web.depth,
      },
      negative: negative.depth,
      disputed: disputed.depth,
      ais_witness: aisWitness.depth,
      commercial_operator: commOp.depth,
      as_of_freshness: { within_30d: f30.depth, within_90d: f90.depth, within_365d: f365.depth },
      note:
        "X39: every link is a claim with a source tier, an as_of and a sign — never a bare fact. negative = a " +
        "counterparty's own denial on record (supersedes every tier); disputed = two first-person claimants inside " +
        "the decay window, both kept; within_365d is the share the X39.4 compose gate can still read without a " +
        "live registry re-check. X46.7: imo_null is the company-grade share (company_contacts after the " +
        "constraint) — a non-zero pct means hull lookups silently miss that share of the graph.",
    },
    error: null as string | null,
  };
}

/**
 * adjudication — the X40.11f.2/X40.11c panel: no batch reaches ingestion
 * without a per-record verdict, and the ratchet's queue is visible. Counts
 * and the LATEST batch only — record-level detail stays tenant-side.
 */
async function loadAdjudication(db: SupabaseClient) {
  const [batches, rulesPending, rulesEscalated, latest] = await Promise.all([
    count(() => db.from("adjudication_batches").select("id", { count: "exact", head: true })),
    count(() => db.from("rule_review_queue").select("id", { count: "exact", head: true }).eq("status", "pending")),
    count(() => db.from("rule_review_queue").select("id", { count: "exact", head: true }).eq("escalated", true)),
    db.from("adjudication_batches")
      .select("id, tenant_id, created_at, state, spend, stats")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);
  const errs = [batches, rulesPending, rulesEscalated].filter((r) => r.error).map((r) => r.error!);
  if (latest.error) errs.push(latest.error.message);
  if (errs.length) return { value: null, error: `adjudication: ${errs.join("; ")}` };
  const spend = (latest.data?.spend ?? {}) as Record<string, unknown>;
  const submitted = typeof spend.requests_submitted === "number" ? spend.requests_submitted : null;
  const screened = typeof spend.requests_screened_out === "number" ? spend.requests_screened_out : null;
  return {
    value: {
      batches: batches.depth,
      rules_pending: rulesPending.depth,
      rules_escalated: rulesEscalated.depth,
      latest: latest.data
        ? {
            at: latest.data.created_at,
            state: latest.data.state,
            requests_submitted: submitted,
            requests_screened_out: screened,
            screened_out_share:
              submitted != null && screened != null && submitted + screened > 0
                ? Math.round((screened / (submitted + screened)) * 1000) / 1000
                : null,
          }
        : null,
      note:
        "X40.11: every enrichment batch is screened per record (DeepSeek, zero-spend holds) and adjudicated as a " +
        "whole (K3) before ingestion; a proposed rule lands in the review queue with its seed case, and twice-" +
        "proposed undecided escalates. screened_out_share is the pre-submission gate's saving, measured.",
    },
    error: null as string | null,
  };
}

/**
 * market_vault — the X41 panel. The vault's health is its quarantine
 * VISIBILITY: a row quarantined by the contradiction gate (or the pin-churn
 * rule) must be countable here, or the vault silently empties at the
 * coordinates that mattered (bounty: two pins contradicted and the whole
 * lane went quiet with zero human flag).
 */
async function loadMarketVault(db: SupabaseClient, now: Date) {
  const base = () => db.from("market_benchmarks").select("id", { count: "exact", head: true });
  const d30 = new Date(now.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
  const [active, quarantined, pins, spreads, recentRows] = await Promise.all([
    count(() => base().eq("state", "active")),
    count(() => base().eq("state", "quarantined")),
    count(() => base().eq("state", "active").in("source_type", ["own_fixture", "own_negotiation", "refusal"])),
    count(() => db.from("market_spread_relations").select("id", { count: "exact", head: true })),
    db.from("market_benchmarks").select("source, source_type, state, quarantine_reason, effective_to").gte("effective_to", d30).order("effective_to", { ascending: false }).limit(50),
  ]);
  const errs = [active, quarantined, pins, spreads].filter((r) => r.error).map((r) => r.error!);
  if (recentRows.error) errs.push(recentRows.error.message);
  if (errs.length) return { value: null, error: `market_vault: ${errs.join("; ")}` };
  const recentQuarantines = (recentRows.data ?? [])
    .filter((r) => r.state === "quarantined")
    .slice(0, 5)
    .map((r) => ({ source: r.source, source_type: r.source_type, effective_to: r.effective_to, reason: String(r.quarantine_reason ?? "").slice(0, 160) }));
  return {
    value: {
      active: active.depth,
      quarantined: quarantined.depth,
      own_pins_active: pins.depth,
      spread_relations: spreads.depth,
      recent_quarantines: recentQuarantines,
      note:
        "X41: every benchmark carries its coordinates; competition happens only at matching ones. A quarantine is " +
        "visible by construction — a genuine same-coordinate divergence quarantines (never averages), a desk pin is " +
        "superseded only by the desk's own NEWER voice (churn), and both are countable here with the reason attached.",
    },
    error: null as string | null,
  };
}

/**
 * The envelope. Unconditional, like tab 1's — including the sentence about what
 * is NOT here. A cockpit tab that only describes itself when something is wrong
 * teaches a reader that no caveat means no caveat applies.
 */
function envelope() {
  return {
    fleet_source:
      "The worker fleet is derived from vercel.json's cron list, which is the scheduler's own source of truth. A " +
      "worker absent from it is absent from the fleet by definition — see unscheduled_workers for cron-shaped " +
      "workers that have no entry and therefore cannot run at all.",
    status_semantics:
      "healthy / overdue / never_reported / unknown are four distinct states. never_reported means the heartbeat read " +
      "SUCCEEDED and found nothing — the cron has never fired, or the worker does not call withHeartbeat. unknown " +
      "means a read failed and we cannot say. Neither is healthy, and neither is a blank row.",
    queue_semantics:
      "queue.depth is null, never 0, when a worker has no claim queue or its count could not be read. 0 means the " +
      "queue is genuinely drained. Several depths are explicitly upper or lower bounds; the bound is stated on the " +
      "row rather than rounded away.",
    redaction:
      "X11.1: this tab reads worker_runs, claim-table counts and platform counters only. No message body, evidence " +
      "payload or audit_log.tool_call is read. ONE EXCEPTION: error_tail carries worker error strings VERBATIM, and " +
      "those are unbounded free text — some interpolate a tenant id, and some a subject key such as a vessel or " +
      "counterparty name. They are not scrubbed and we do not claim they are clean. Treat the error tail as the one " +
      "place on this tab where tenant-derived text can appear.",
    partial_reads:
      "ok=false with a populated degraded list means at least one sub-query failed. Any worker or panel it names is " +
      "reporting less than the whole truth — a failed sub-query is never rendered as a healthy worker.",
  };
}
