/**
 * X11.4 operator cockpit — DETECTORS. Pure functions: already-fetched rows in,
 * typed `OpsEvent`s out. Same architecture as the F10 watcher
 * (`lib/watcher/detect.ts`): no database handle reaches this file, no
 * `supabase-admin` import, no clock of its own — `now` is always a parameter.
 * The cron route owns every read; this file owns every decision. That split is
 * the whole reason the sabotage tests in `tests/ops-detect.test.ts` can
 * construct a broken production state in three lines and assert the alarm.
 *
 * ── IDENTITY: why these events are keyed differently from the watcher's ──────
 *
 * F10 keys on a per-DELIVERY `eventKey` (`port_congestion:EGALY:12345` — the
 * row id is in the key) because a market event is a discrete thing that
 * happened once and is told to a desk once.
 *
 * An operator incident is the opposite: it is a CONDITION that persists. A dead
 * cron is still dead on the next cycle, and the cycle after that. If these
 * events carried a per-observation key, a worker that died on Friday night
 * would produce ~2,900 identical rows by Monday and the anomalies tab would be
 * a scroll of noise with the four incidents that matter buried inside it. So:
 *
 *   - `subject`     — WHAT is broken (worker name, tenant id, account id,
 *                     market table). Stable across cycles by construction.
 *   - `incidentKey` — `${detector}:${subject}`. Stable across cycles. This is
 *                     the fold key for `ops_incidents` (X11.3 tab 5:
 *                     first_seen / last_seen / count / acked_by / resolved_at).
 *   - `observedAt`  — THIS cycle's timestamp. Changes every cycle, and is
 *                     therefore never part of the key.
 *
 * `foldIncidents()` below does the fold, purely, so the caller's upsert is a
 * mechanical write of an already-decided shape and the dedup logic is tested
 * here rather than in SQL nobody exercises.
 *
 * ── SEVERITY IS EARNED ──────────────────────────────────────────────────────
 *
 * `lib/watcher/score.ts` caps severity at 2 while an event is single-source:
 * urgency is earned by corroboration, not by magnitude. The analogue for an
 * operational incident is that the corroborating source is TIME:
 *
 *   1 — fired, but the evidence is thin (no recorded deploy time; a rate over
 *       a barely-adequate sample). Lands in the tab; never pages.
 *   2 — one solid observation of a real fault.
 *   3 — sustained or unambiguous: the condition has held for several cycles,
 *       or its magnitude admits no other reading.
 *
 * No detector here reaches 3 on a single marginal observation. That cap is the
 * difference between a pager that gets answered and one that gets silenced.
 *
 * ── THIN SAMPLES ────────────────────────────────────────────────────────────
 *
 * A "failure rate spike" over three events is noise wearing a percentage.
 * Below the floors in `./thresholds`, the rate detectors emit NOTHING — and
 * `spikeVerdict()` returns the reason as a typed value so the caller can log
 * *why* the cockpit is quiet instead of inferring that everything is fine.
 * Same doctrine as `pressureNote()` (n<10 is "direction, not a forecast") and
 * `MIN_N` in `components/PrecisionView.tsx` ("a percentage is theatre").
 */

import {
  WORKER_SILENT_INTERVAL_MULTIPLE,
  WORKER_SILENT_ESCALATE_MULTIPLE,
  WORKER_DRY_MIN_QUEUE,
  WORKER_DRY_CONSECUTIVE_RUNS,
  WORKER_DRY_ESCALATE_RUNS,
  EXTRACTION_SPIKE_MIN_SAMPLE,
  EXTRACTION_SPIKE_MIN_BASELINE_SAMPLE,
  EXTRACTION_SPIKE_MIN_RATIO,
  EXTRACTION_SPIKE_MIN_ABSOLUTE_DELTA,
  EXTRACTION_SPIKE_NO_BASELINE_RATE,
  EXTRACTION_SPIKE_NO_BASELINE_HITS,
  EXTRACTION_SPIKE_STRONG_SAMPLE,
  EXTRACTION_SPIKE_SEVERE_RATE,
  QUARANTINE_SPIKE_MIN_SAMPLE,
  QUARANTINE_SPIKE_MIN_BASELINE_SAMPLE,
  QUARANTINE_SPIKE_MIN_RATIO,
  QUARANTINE_SPIKE_MIN_ABSOLUTE_DELTA,
  QUARANTINE_NO_BASELINE_RATE,
  QUARANTINE_NO_BASELINE_HITS,
  QUARANTINE_SEVERE_RATE,
  QUARANTINE_MIN_SEVERITY,
  INGEST_SILENCE_HOURS_BY_CHANNEL,
  INGEST_SILENCE_DEFAULT_HOURS,
  INGEST_SILENCE_MIN_BASELINE_HOURS,
  INGEST_SILENCE_MIN_BASELINE_PER_DAY,
  INGEST_SILENCE_MARGINAL_PER_DAY,
  INGEST_SILENCE_ESCALATE_MULTIPLE,
  RELEASE_LAG_GRACE_MINUTES,
  RELEASE_LAG_SEVERE_MINUTES,
  RELEASE_LAG_SEVERE_ROWS,
  OPS_PAGE_MIN_SEVERITY,
  COPILOT_DEGRADED_MIN_TURNS,
  COPILOT_DEGRADED_RATE,
  COPILOT_DEGRADED_BASELINE_DELTA,
  COPILOT_DEGRADED_SEV3_RATE,
  COPILOT_DEGRADED_WINDOW_HOURS,
  COPILOT_DEGRADED_BASELINE_DAYS,
  POOL_IDENTITY_TARGET, POOL_IDENTITY_MIN_ROWS, POOL_IDENTITY_SEVERE,
} from "./thresholds";
import { LIVE_EXTRACT_LAG_MINUTES, LIVE_EXTRACT_LIVE_WINDOW_HOURS, LIVE_EXTRACT_SEVERE_MINUTES } from "./thresholds";
import { EXTRACT_STARVED_MIN_HELD, EXTRACT_STARVED_SEVERE_HELD, EXTRACT_STARVED_RUNS, EXTRACT_STARVED_MAX_CLAIMED } from "./thresholds";
import { RECEIPTS_FLOWING_WINDOW_HOURS } from "./thresholds";
import { PARTITION_RUNWAY_MIN_DAYS, PARTITION_RUNWAY_SEVERE_DAYS } from "./thresholds";

/**
 * Every detector the cockpit can emit — ONE list, with the type derived from
 * it. The watcher learned this the hard way: `WATCH_TOPICS` was a bare union
 * and a route kept a hand-copied runtime allowlist, so a topic added to the
 * union but not the copy was undeliverable and silently so. Deriving the type
 * from the array means the `/api/ops/*` filter, the tab's chip row and the
 * paging list all read the same source.
 *
 * All ten of X11.4's detectors are named here, including the four whose inputs
 * do not exist yet — a name in this list with no implementation is visible;
 * a name missing from it is a silent gap.
 */
export const OPS_DETECTORS = [
  "worker_silent",              // implemented — no heartbeat in 2× cron interval
  "worker_dry",                 // implemented — heartbeat with 0 processed, queue > 0
  "pool_concurrency",           // implemented — an X38-pooled lane reporting observed_concurrency < 2 (R8)
  "extraction_failure_spike",   // implemented — per-tenant failure rate vs trailing baseline
  "quarantine_spike",           // implemented — injection-screen rate jump (SECURITY)
  "ingest_silence",             // implemented — connected account, 0 messages in N h
  "release_lag",                // implemented — unreleased rows past embargo + grace
  "auth_anomaly",               // implemented — auth:rejected spike per route (SECURITY)
  "outreach_anomaly",           // implemented — guardrail block-rate spike per desk (SECURITY)
  "canary_red",                 // implemented — eval task regressed vs its previous run (D1)
  "flow_stall",                 // implemented — no funnel progress in N days
  "copilot_degraded",           // implemented — chat-turn memory-only fallback rate spike (X12.6)
  "key_grant_lost",             // implemented — a depended-on key is unset or fails its free health probe (X22.3)
  "pool_identity",              // implemented — own-pool identity completeness below the X42.22 target (tab-only, data quality)
  "live_extract_lag",           // implemented — oldest unextracted live inbound past the 1 h SLA (X42.24b, tab-only)
  "extract_starved_by_mining",  // implemented — hundreds held + consecutive claimed-≈0 runs (X42.25b)
  "receipts_flowing",           // implemented — sends > 0 with the receipt ledger at 0 over 48 h (X52.1)
  "partition_runway",           // implemented — monthly partition series ends < 120 days out (X52.5)
] as const;

export type OpsDetector = (typeof OPS_DETECTORS)[number];

/**
 * Not decoration. The cockpit sorts and routes on this, and two of these are
 * not "ops noise" in any sense an operator should be allowed to treat as such:
 *   security    — an active attempt against the system (X11.4: "security event,
 *                 not noise").
 *   contractual — we are in breach of something a desk signed. The market plane
 *                 is give-to-get; a desk that contributed is ENTITLED to
 *                 released data on the embargo ladder it agreed to.
 */
export type OpsKind = "operational" | "security" | "contractual";

export interface OpsEvent {
  detector: OpsDetector;
  /** WHAT is broken. Stable across cycles — worker name, tenant id, account id, table. */
  subject: string;
  /** `${detector}:${subject}` — the ops_incidents fold key. Stable across cycles. */
  incidentKey: string;
  kind: OpsKind;
  /** 1 thin evidence · 2 solid single observation · 3 sustained or unambiguous. */
  severity: 1 | 2 | 3;
  /** X11.4's paging set ∩ severity ≥ OPS_PAGE_MIN_SEVERITY. */
  pages: boolean;
  title: string;
  /** WHY this fired, in an operator's words, including what was ruled out. */
  note: string;
  /** THIS cycle's observation time. Deliberately not part of the key. */
  observedAt: string;
  /** Typed facts for deterministic rendering — never free prose. */
  facts: Record<string, string | number | null>;
  /** Provenance: which rows produced this (SOW: every number carries its source). */
  sourceRefs: Record<string, unknown>;
}

/** Which detectors additionally page (X11.4 delivery paragraph). */
export const PAGING_DETECTORS: ReadonlySet<OpsDetector> = new Set<OpsDetector>([
  "worker_silent",
  "release_lag",
  "quarantine_spike",
  "canary_red",
]);

/**
 * The fold key. Parse it by splitting on the FIRST colon — unlike F10's
 * `subjectKey()`, which strips a trailing row id off the last one. A subject
 * may itself contain colons (a market table + row, a provider-qualified
 * account id); the detector name never does.
 */
export function incidentKeyOf(detector: OpsDetector, subject: string): string {
  return `${detector}:${subject}`;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/**
 * Parse a timestamp, or null. An UNPARSEABLE timestamp returns null and every
 * caller here treats null as "we cannot prove this happened" — which for the
 * liveness detectors means the alarm fires. A corrupt `finished_at` must not
 * be able to certify a dead worker as healthy.
 */
function ts(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : null;
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/** Builds the key and applies the paging rule so no detector can forget either. */
function opsEvent(e: Omit<OpsEvent, "incidentKey" | "pages">): OpsEvent {
  return {
    ...e,
    incidentKey: incidentKeyOf(e.detector, e.subject),
    pages: PAGING_DETECTORS.has(e.detector) && e.severity >= OPS_PAGE_MIN_SEVERITY,
  };
}

// ═══════════════════════════ worker_silent ═══════════════════════════

export interface WorkerSilenceInput {
  /** Worker name as it is written to `worker_runs.worker` (ingest, extract, …). */
  worker: string;
  /** The cron's own period, in minutes — the thing 2× is taken of. */
  cronIntervalMinutes: number;
  /**
   * Latest `worker_runs.finished_at` for this worker, or null if it has never
   * completed a run. Pass FINISHED, not started: a run that began and never
   * returned (hung on a provider call, OOM-killed mid-batch) is a dead worker
   * for every purpose this detector serves. Keying on `started_at` would let a
   * permanently hung worker look alive forever, which is the exact failure the
   * heartbeat table was added to make impossible.
   */
  lastFinishedAt: string | null;
  /**
   * When this worker started being expected to run — deploy or registration
   * time. Used only for the never-ran case, so a worker deployed 30 seconds ago
   * does not alarm before its first tick. Null means no such time was recorded.
   */
  expectedSince?: string | null;
}

/**
 * Dead cron = data silently aging. The single most valuable alarm in the
 * cockpit, and the one whose acceptance test (X11 #1) is "kill the cron, see
 * the incident within one cycle".
 */
export function detectWorkerSilent(rows: WorkerSilenceInput[], now: Date): OpsEvent[] {
  const out: OpsEvent[] = [];
  const nowMs = now.getTime();

  for (const r of rows) {
    // A zero/negative/NaN interval is a config bug. Clamping to one minute makes
    // such a worker alarm loudly rather than dividing by zero and being
    // structurally incapable of ever firing — a detector that cannot fire is
    // worse than no detector, because it reads as green.
    const intervalMin = Number.isFinite(r.cronIntervalMinutes) && r.cronIntervalMinutes > 0 ? r.cronIntervalMinutes : 1;
    const intervalMs = intervalMin * MINUTE_MS;
    const last = ts(r.lastFinishedAt);

    if (last === null) {
      // Never completed a run. If we know when it was first expected, treat that
      // as the clock start; if we do not, we cannot date the expectation, so the
      // event fires at severity 1 — visible in the tab, no page. On the very
      // first deploy of X11.2 every worker is briefly in this state and nobody
      // should be woken for it.
      const since = ts(r.expectedSince ?? null);
      if (since !== null) {
        const elapsed = nowMs - since;
        if (elapsed <= WORKER_SILENT_INTERVAL_MULTIPLE * intervalMs) continue;
        out.push(silentEvent(r, intervalMin, elapsed / intervalMs, now, null, true));
      } else {
        out.push(silentEvent(r, intervalMin, null, now, null, true));
      }
      continue;
    }

    const elapsed = nowMs - last;
    // Strictly greater: exactly 2× is still inside the grace the multiple is.
    if (elapsed <= WORKER_SILENT_INTERVAL_MULTIPLE * intervalMs) continue;
    out.push(silentEvent(r, intervalMin, elapsed / intervalMs, now, r.lastFinishedAt, false));
  }
  return out;
}

function silentEvent(
  r: WorkerSilenceInput,
  intervalMin: number,
  missedMultiple: number | null,
  now: Date,
  lastFinishedAt: string | null,
  neverRan: boolean,
): OpsEvent {
  // Severity 3 is two consecutive missed cycles, not one late tick (see
  // WORKER_SILENT_ESCALATE_MULTIPLE). An undated never-ran worker stays at 1:
  // the condition is real but the evidence for "should have run by now" is not.
  const severity: 1 | 2 | 3 =
    missedMultiple === null ? 1 : missedMultiple >= WORKER_SILENT_ESCALATE_MULTIPLE ? 3 : 2;
  const missedTxt = missedMultiple === null ? "unknown" : `${round3(missedMultiple)}×`;
  return opsEvent({
    detector: "worker_silent",
    subject: r.worker,
    kind: "operational",
    severity,
    title: neverRan
      ? `Worker ${r.worker} has never completed a run`
      : `Worker ${r.worker} silent for ${missedTxt} its ${intervalMin}m cron interval`,
    note: neverRan
      ? missedMultiple === null
        ? `No completed run in worker_runs and no recorded deploy time, so the silence cannot be dated — reported at severity 1 rather than paged. If this worker is deployed, its cron is not firing.`
        : `No completed run since this worker was first expected, ${missedTxt} its ${intervalMin}m interval ago. The cron is not firing, or every invocation is dying before it writes a heartbeat.`
      : `Last completed run ${lastFinishedAt}; ${missedTxt} the ${intervalMin}m interval has passed. A dead cron does not fail loudly — the queue simply ages. Everything downstream of this worker is stale by that much.`,
    observedAt: now.toISOString(),
    facts: {
      worker: r.worker,
      cron_interval_minutes: intervalMin,
      last_finished_at: lastFinishedAt,
      missed_multiple: missedMultiple === null ? null : round3(missedMultiple),
      never_ran: neverRan ? 1 : 0,
    },
    sourceRefs: { worker_runs: r.worker },
  });
}

// ════════════════════════════ worker_dry ═════════════════════════════

export interface WorkerRunRow {
  started_at: string;
  rows_claimed: number | null;
  rows_processed: number | null;
  rows_failed: number | null;
}

export interface WorkerDryInput {
  worker: string;
  /**
   * This worker's recent `worker_runs`, OLDEST → NEWEST (the ordering
   * `detectCellMove` also takes). The tail is what matters; anything before the
   * dry streak is only there to show the streak has an end.
   */
  runs: WorkerRunRow[];
  /**
   * Unclaimed rows in this worker's queue at the moment of the cockpit's read
   * (`processed_at is null`, unclaimed extraction_runs, unreleased rows past
   * embargo — whatever "waiting for this worker" means for it).
   */
  queueDepth: number;
}

/**
 * The silent-failure classic: the cron runs, reports success, and moves zero
 * rows while the queue sits there. Every stat it writes says "fine". This is
 * the production form of the eval harness's doctrine that a skip is untested,
 * not passed.
 */
export function detectWorkerDry(inputs: WorkerDryInput[], now: Date): OpsEvent[] {
  const out: OpsEvent[] = [];

  for (const w of inputs) {
    if (w.queueDepth < WORKER_DRY_MIN_QUEUE) continue; // nothing to process — silence is correct
    if (w.runs.length === 0) continue;                 // no heartbeat at all is worker_silent's incident, not this one

    // Count the trailing streak of runs that processed nothing. `null` counts as
    // zero: X11.2 defines rows_processed as a stat every cron already builds, so
    // a null here means the worker reported a run without reporting any work —
    // precisely the state this detector exists to catch. Treating null as
    // "unknown, streak broken" would hand every under-instrumented worker a
    // permanent exemption.
    let streak = 0;
    for (let i = w.runs.length - 1; i >= 0; i--) {
      if ((w.runs[i].rows_processed ?? 0) !== 0) break;
      streak++;
    }
    if (streak < WORKER_DRY_CONSECUTIVE_RUNS) continue; // one dry run is a claim/read race, not a fault

    const failed = w.runs.slice(-streak).reduce((a, r) => a + (r.rows_failed ?? 0), 0);
    const claimed = w.runs.slice(-streak).reduce((a, r) => a + (r.rows_claimed ?? 0), 0);
    const severity: 1 | 2 | 3 = streak >= WORKER_DRY_ESCALATE_RUNS ? 3 : 2;

    out.push(opsEvent({
      detector: "worker_dry",
      subject: w.worker,
      kind: "operational",
      severity,
      title: `Worker ${w.worker} processed 0 rows across ${streak} runs with ${w.queueDepth} queued`,
      note:
        `${streak} consecutive heartbeats report rows_processed = 0 while ${w.queueDepth} rows wait. ` +
        `A single dry run is a race (rows land between the claim query and the queue read); ${WORKER_DRY_CONSECUTIVE_RUNS} in a row is not — the queue survived a full cycle untouched. ` +
        (claimed > 0
          ? `The worker DID claim ${claimed} rows and processed none, so the fault is after the claim: every claimed row is now locked and invisible to the next run.`
          : `The worker claimed nothing, so the fault is in the claim query or its filter — the rows are visible to the cockpit and invisible to the worker.`) +
        (failed > 0 ? ` ${failed} rows recorded as failed over the streak.` : ""),
      observedAt: now.toISOString(),
      facts: {
        worker: w.worker,
        dry_runs: streak,
        queue_depth: w.queueDepth,
        rows_claimed_over_streak: claimed,
        rows_failed_over_streak: failed,
        last_run_started_at: w.runs[w.runs.length - 1].started_at,
      },
      sourceRefs: { worker_runs: w.worker, runs_considered: w.runs.length },
    }));
  }
  return out;
}

// ═══════════════════════ shared: spike arithmetic ════════════════════

/**
 * One window's counts against a trailing baseline's counts, for a given tenant.
 * `hits` means failures for extraction and quarantined messages for the
 * injection screen; `total` is the denominator each was drawn from (attempts,
 * screened messages). The caller does the counting; nothing here fetches.
 */
export interface RateWindow {
  tenantId: string;
  windowHits: number;
  windowTotal: number;
  baselineHits: number;
  baselineTotal: number;
  windowHours: number;
  baselineHours: number;
}

export interface SpikeParams {
  minSample: number;
  minBaselineSample: number;
  minRatio: number;
  minAbsoluteDelta: number;
  noBaselineRate: number;
  noBaselineHits: number;
}

export type SpikeVerdict =
  | {
      fire: true;
      rate: number;
      baselineRate: number | null;
      ratio: number | null;
      /** How the decision was reached, in words — the audit trail for the note. */
      basis: string;
    }
  | {
      fire: false;
      reason: "thin_sample" | "below_threshold" | "no_baseline_below_absolute";
      /** Why the cockpit is quiet. Log this; do not infer health from silence. */
      note: string;
      rate: number | null;
    };

/**
 * The rate arithmetic for both spike detectors, factored out so the two share
 * one set of failure modes and one set of tests.
 *
 * Order of the gates is load-bearing:
 *  1. Thin CURRENT sample → no verdict at all. 2-of-3 is 67% and means nothing;
 *     this is the `MIN_N` / `pressureNote()` rule applied to alarms instead of
 *     dashboards. The reason is returned rather than swallowed.
 *  2. No usable baseline (too few trailing observations, or a baseline of
 *     exactly zero hits, which makes every ratio infinite) → fall back to an
 *     ABSOLUTE test. A brand-new tenant whose extraction is failing outright
 *     must still alarm on day one, and a first-ever injection campaign has a
 *     zero baseline by construction.
 *  3. Otherwise both the ratio AND the absolute step must clear. Either alone
 *     fires on noise: the ratio on tiny bases, the step on already-bad tenants.
 */
export function spikeVerdict(w: RateWindow, p: SpikeParams): SpikeVerdict {
  if (w.windowTotal < p.minSample) {
    return {
      fire: false,
      reason: "thin_sample",
      rate: w.windowTotal > 0 ? round3(w.windowHits / w.windowTotal) : null,
      note:
        `n=${w.windowTotal} < ${p.minSample} — a rate over ${w.windowTotal} observations is noise wearing a percentage, ` +
        `so no verdict is offered rather than a meaningless ratio (same floor as PrecisionView's MIN_N and pressureNote()).`,
    };
  }
  const rate = w.windowHits / w.windowTotal;
  const usableBaseline = w.baselineTotal >= p.minBaselineSample && w.baselineHits > 0;

  if (!usableBaseline) {
    const why = w.baselineTotal < p.minBaselineSample
      ? `trailing baseline n=${w.baselineTotal} < ${p.minBaselineSample}`
      : `trailing baseline has zero hits, so every ratio against it is infinite`;
    if (rate >= p.noBaselineRate && w.windowHits >= p.noBaselineHits) {
      return {
        fire: true,
        rate: round3(rate),
        baselineRate: w.baselineTotal > 0 ? round3(w.baselineHits / w.baselineTotal) : null,
        ratio: null,
        basis: `no usable baseline (${why}); fired on the absolute floor instead — ${w.windowHits}/${w.windowTotal} = ${round3(rate)} ≥ ${p.noBaselineRate}`,
      };
    }
    return {
      fire: false,
      reason: "no_baseline_below_absolute",
      rate: round3(rate),
      note: `${why}; the absolute floor (rate ≥ ${p.noBaselineRate} and ≥ ${p.noBaselineHits} hits) was not met at ${w.windowHits}/${w.windowTotal}. No ratio is quoted because none would be defensible.`,
    };
  }

  const baselineRate = w.baselineHits / w.baselineTotal;
  const ratio = rate / baselineRate;
  const delta = rate - baselineRate;
  if (ratio >= p.minRatio && delta >= p.minAbsoluteDelta) {
    return {
      fire: true,
      rate: round3(rate),
      baselineRate: round3(baselineRate),
      ratio: round3(ratio),
      basis: `${round3(rate)} vs trailing ${round3(baselineRate)} over ${w.baselineTotal} observations — ${round3(ratio)}× and +${round3(delta)} absolute, both gates cleared`,
    };
  }
  return {
    fire: false,
    reason: "below_threshold",
    rate: round3(rate),
    note: `${round3(rate)} vs trailing ${round3(baselineRate)}: ${round3(ratio)}× (need ${p.minRatio}×) and +${round3(delta)} absolute (need +${p.minAbsoluteDelta}). Both gates must clear — a doubling of 2% is a doubling of nothing.`,
  };
}

// ══════════════════ extraction_failure_spike (per tenant) ════════════

const EXTRACTION_SPIKE_PARAMS: SpikeParams = {
  minSample: EXTRACTION_SPIKE_MIN_SAMPLE,
  minBaselineSample: EXTRACTION_SPIKE_MIN_BASELINE_SAMPLE,
  minRatio: EXTRACTION_SPIKE_MIN_RATIO,
  minAbsoluteDelta: EXTRACTION_SPIKE_MIN_ABSOLUTE_DELTA,
  noBaselineRate: EXTRACTION_SPIKE_NO_BASELINE_RATE,
  noBaselineHits: EXTRACTION_SPIKE_NO_BASELINE_HITS,
};

/**
 * One desk's mailbox format changed, their provider started returning empty
 * bodies, or something is being fed to the extractor on purpose. Per-tenant by
 * construction — the X11 acceptance test is that a batch failing for ONE tenant
 * names that tenant and leaves the others alone, which a platform-wide rate
 * would average into invisibility.
 */
export function detectExtractionFailureSpike(windows: RateWindow[], now: Date): OpsEvent[] {
  const out: OpsEvent[] = [];
  for (const w of windows) {
    const v = spikeVerdict(w, EXTRACTION_SPIKE_PARAMS);
    if (!v.fire) continue;

    // Severity 3 needs a solid sample AND an unambiguous magnitude. A spike over
    // 10–29 attempts is real enough to show and too thin to page on: it lands at
    // 1, the same discount the never-dated worker gets.
    const solid = w.windowTotal >= EXTRACTION_SPIKE_STRONG_SAMPLE;
    const severity: 1 | 2 | 3 = !solid ? 1 : v.rate >= EXTRACTION_SPIKE_SEVERE_RATE ? 3 : 2;

    out.push(opsEvent({
      detector: "extraction_failure_spike",
      subject: w.tenantId,
      kind: "operational",
      severity,
      title: `Extraction failing for tenant ${w.tenantId}: ${w.windowHits}/${w.windowTotal} (${Math.round(v.rate * 100)}%)`,
      note:
        `${v.basis}, over the last ${w.windowHours}h against a ${w.baselineHours}h baseline. ` +
        `Scoped to one tenant, so this is that desk's mailbox — a format change, a provider returning empty bodies, or content aimed at the extractor. ` +
        (solid ? "" : `Sample is ${w.windowTotal} (< ${EXTRACTION_SPIKE_STRONG_SAMPLE}), so this is reported at severity 1 and does not page — real, but thin. `) +
        `Extraction failures are not lost mail: the messages are still there and re-extractable once the cause is found.`,
      observedAt: now.toISOString(),
      facts: {
        tenant_id: w.tenantId,
        failed: w.windowHits,
        attempted: w.windowTotal,
        rate: v.rate,
        baseline_rate: v.baselineRate,
        ratio: v.ratio,
        window_hours: w.windowHours,
        baseline_hours: w.baselineHours,
      },
      sourceRefs: { tenant_id: w.tenantId, source: "extraction_runs" },
    }));
  }
  return out;
}

// ════════════════════ quarantine_spike (SECURITY) ════════════════════

const QUARANTINE_SPIKE_PARAMS: SpikeParams = {
  minSample: QUARANTINE_SPIKE_MIN_SAMPLE,
  minBaselineSample: QUARANTINE_SPIKE_MIN_BASELINE_SAMPLE,
  minRatio: QUARANTINE_SPIKE_MIN_RATIO,
  minAbsoluteDelta: QUARANTINE_SPIKE_MIN_ABSOLUTE_DELTA,
  noBaselineRate: QUARANTINE_NO_BASELINE_RATE,
  noBaselineHits: QUARANTINE_NO_BASELINE_HITS,
};

/**
 * The injection screen (`lib/pipeline/extract.ts`: score ≥ threshold →
 * quarantined, no extraction runs on it) doing its job MORE than usual is not
 * a pipeline metric moving. It means someone is sending this tenant messages
 * built to be read by the model.
 *
 * The screen holding is the good case and is why this is a detection rather
 * than an incident report — but it is a SECURITY event and the event says so,
 * in `kind`, in the title and in the note, because the failure mode this guards
 * against is an operator filing it next to a queue-depth blip.
 */
export function detectQuarantineSpike(windows: RateWindow[], now: Date): OpsEvent[] {
  const out: OpsEvent[] = [];
  for (const w of windows) {
    const v = spikeVerdict(w, QUARANTINE_SPIKE_PARAMS);
    if (!v.fire) continue;

    // No thin-evidence discount here: the floor is 2. Under-reacting to a live
    // injection campaign and over-reacting to a quiet one do not cost the same,
    // so a security event never lands below the paging line on sample size.
    const raw: 1 | 2 | 3 = v.rate >= QUARANTINE_SEVERE_RATE ? 3 : 2;
    const severity = Math.max(raw, QUARANTINE_MIN_SEVERITY) as 1 | 2 | 3;

    out.push(opsEvent({
      detector: "quarantine_spike",
      subject: w.tenantId,
      kind: "security",
      severity,
      title: `SECURITY: injection screen quarantined ${w.windowHits}/${w.windowTotal} for tenant ${w.tenantId}`,
      note:
        `Security event, not noise. ${v.basis}, over the last ${w.windowHours}h against a ${w.baselineHours}h baseline. ` +
        `Treat as an active prompt-injection attempt against the extraction path until an operator clears it. ` +
        `The screen HELD — these messages were quarantined before extraction, so nothing reached a model — but a rate step means someone is now aiming at this tenant. ` +
        `Read the quarantined messages' metadata before their content, and log the content access with a reason (X11.1).`,
      observedAt: now.toISOString(),
      facts: {
        tenant_id: w.tenantId,
        quarantined: w.windowHits,
        screened: w.windowTotal,
        rate: v.rate,
        baseline_rate: v.baselineRate,
        ratio: v.ratio,
        window_hours: w.windowHours,
        baseline_hours: w.baselineHours,
      },
      sourceRefs: { tenant_id: w.tenantId, source: "messages.quarantined" },
    }));
  }
  return out;
}

// ═══════════════════════════ ingest_silence ══════════════════════════

export interface IngestAccountInput {
  /** `channel_accounts.id` — the subject, so the incident survives a reconnect of the same account row. */
  accountId: string;
  tenantId: string;
  /** email | whatsapp | telegram — picks the silence window. */
  channel: string;
  /** `channel_accounts.status`. Anything but 'active' is skipped; see below. */
  status: string;
  connectedAt: string;
  /** Newest message ingested on this account, or null if none ever. */
  lastMessageAt: string | null;
  /** Messages ingested on this account over the trailing baseline window. */
  trailingMessages: number;
  trailingHours: number;
}

export function ingestSilenceHoursFor(channel: string): number {
  return INGEST_SILENCE_HOURS_BY_CHANNEL[channel] ?? INGEST_SILENCE_DEFAULT_HOURS;
}

/**
 * A dead webhook or an expired token before the desk notices. The desk's
 * experience of this failure is not an error — it is a quiet inbox and a
 * gradually wronger product, which is the worst shape a bug can have.
 *
 * Two deliberate exclusions:
 *   - Non-active accounts (`needs_reconnect` etc.) are SKIPPED. That state is
 *     already its own operator-visible incident in X11.3 tab 1 and already
 *     surfaced to the desk. Firing here as well tells an operator the same root
 *     cause twice under two names — the scroll problem in miniature.
 *   - Accounts without an established rhythm are skipped: see the baseline
 *     floors in ./thresholds. Silence only means something against traffic.
 */
export function detectIngestSilence(accounts: IngestAccountInput[], now: Date): OpsEvent[] {
  const out: OpsEvent[] = [];
  const nowMs = now.getTime();

  for (const a of accounts) {
    if (a.status !== "active") continue;
    if (a.trailingHours < INGEST_SILENCE_MIN_BASELINE_HOURS) continue; // no rhythm yet — thin sample, time dimension
    if (a.trailingHours <= 0) continue;

    const perDay = a.trailingMessages / (a.trailingHours / 24);
    if (perDay < INGEST_SILENCE_MIN_BASELINE_PER_DAY) continue; // this account is normally quiet; silence is not news

    const windowHours = ingestSilenceHoursFor(a.channel);
    const connected = ts(a.connectedAt);
    // Freshly connected: no expectation has had time to form.
    if (connected !== null && nowMs - connected < windowHours * HOUR_MS) continue;

    // Never any message → measure from connection. A connected account that has
    // never delivered one message is the webhook that was never wired.
    const since = ts(a.lastMessageAt) ?? connected;
    if (since === null) continue; // both timestamps unusable — nothing defensible to measure
    const silentHours = (nowMs - since) / HOUR_MS;
    if (silentHours < windowHours) continue;

    // Marginal traffic (5–10/day) earns severity 1 even when sustained: for an
    // account at the edge of "busy", a long quiet stretch is plausible. A busy
    // account silent for 3 windows is an expired token.
    const marginal = perDay < INGEST_SILENCE_MARGINAL_PER_DAY;
    const sustained = silentHours >= INGEST_SILENCE_ESCALATE_MULTIPLE * windowHours;
    const severity: 1 | 2 | 3 = marginal ? (sustained ? 2 : 1) : sustained ? 3 : 2;

    out.push(opsEvent({
      detector: "ingest_silence",
      subject: a.accountId,
      kind: "operational",
      severity,
      title: `No messages on ${a.channel} account ${a.accountId} for ${Math.floor(silentHours)}h`,
      note:
        `This account normally carries ${round3(perDay)} messages/day (${a.trailingMessages} over ${a.trailingHours}h) and has delivered none for ${Math.floor(silentHours)}h, against a ${windowHours}h window for ${a.channel}. ` +
        `Most likely a dead webhook or an expired provider token — the desk will not report this, because the failure looks like a quiet inbox. ` +
        (a.lastMessageAt === null ? `This account has NEVER delivered a message since connection: the webhook was probably never wired. ` : "") +
        (marginal ? `Traffic is near the watch floor (${round3(perDay)}/day), so the evidence is weaker than the window suggests. ` : "") +
        `v1 models no desk calendar, so a weekend or a holiday can produce this on an email account — check the date before chasing the token.`,
      observedAt: now.toISOString(),
      facts: {
        account_id: a.accountId,
        tenant_id: a.tenantId,
        channel: a.channel,
        silent_hours: Math.round(silentHours * 10) / 10,
        window_hours: windowHours,
        baseline_per_day: round3(perDay),
        last_message_at: a.lastMessageAt,
      },
      sourceRefs: { channel_account_id: a.accountId, tenant_id: a.tenantId },
    }));
  }
  return out;
}

// ════════════════════════════ release_lag ════════════════════════════

export interface UnreleasedContributionRow {
  /** market_tonnage | market_cargoes | market_negos | market_fixtures */
  marketTable: string;
  marketRowId: string;
  /** `market_contributions.release_at` — THIS contribution's embargo deadline. */
  releaseAt: string;
  /** Defensive: a caller that forgets the filter must not manufacture a breach. */
  isReleased?: boolean;
}

/**
 * Unreleased rows past embargo + grace. This is not a backlog metric.
 *
 * The market plane is give-to-get (X1/X8): a desk contributed its own fixtures
 * on the promise that the pool releases back to it on a stated ladder — negos
 * at 3h, fixtures at 12h. A row sitting past its `release_at` is data a desk is
 * ENTITLED to and is not getting, under an agreement it signed. It pages.
 *
 * ONE event per market table, not per row. A stalled release worker leaves
 * thousands of rows overdue simultaneously; per-row events would bury every
 * other incident in the cockpit under a single root cause. The oldest row and
 * the count carry all the operational information anyway.
 */
export function detectReleaseLag(rows: UnreleasedContributionRow[], now: Date): OpsEvent[] {
  const nowMs = now.getTime();
  const graceMs = RELEASE_LAG_GRACE_MINUTES * MINUTE_MS;

  interface Agg { count: number; oldestOverdueMin: number; oldestRowId: string; oldestReleaseAt: string }
  const byTable = new Map<string, Agg>();

  for (const r of rows) {
    if (r.isReleased === true) continue;
    const due = ts(r.releaseAt);
    if (due === null) continue; // an unparseable deadline is a data bug, not a breach we can date
    const overdueMs = nowMs - due - graceMs;
    if (overdueMs <= 0) continue; // inside bucket + tick slack — the machinery working as designed
    const overdueMin = overdueMs / MINUTE_MS;
    const cur = byTable.get(r.marketTable);
    if (!cur) {
      byTable.set(r.marketTable, { count: 1, oldestOverdueMin: overdueMin, oldestRowId: r.marketRowId, oldestReleaseAt: r.releaseAt });
    } else {
      cur.count++;
      if (overdueMin > cur.oldestOverdueMin) {
        cur.oldestOverdueMin = overdueMin;
        cur.oldestRowId = r.marketRowId;
        cur.oldestReleaseAt = r.releaseAt;
      }
    }
  }

  const out: OpsEvent[] = [];
  for (const [table, agg] of [...byTable.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const severe = agg.oldestOverdueMin >= RELEASE_LAG_SEVERE_MINUTES || agg.count >= RELEASE_LAG_SEVERE_ROWS;
    // No severity-1 rung: a breach is a breach. The thin-evidence discount
    // applies to inference, and there is nothing inferred here — the deadline is
    // a stored timestamp and it has passed.
    const severity: 1 | 2 | 3 = severe ? 3 : 2;
    const oldestH = Math.round((agg.oldestOverdueMin / 60) * 10) / 10;

    out.push(opsEvent({
      detector: "release_lag",
      subject: table,
      kind: "contractual",
      severity,
      title: `${agg.count} ${table} rows past embargo — oldest ${oldestH}h overdue`,
      note:
        `${agg.count} rows are past their release_at plus the ${RELEASE_LAG_GRACE_MINUTES}m grace (15m bucket + one cron tick); the oldest was due ${agg.oldestReleaseAt}, ${oldestH}h ago. ` +
        `This is a breach of the give-to-get agreement, not a backlog: these desks contributed on a stated embargo ladder and are entitled to this data now. ` +
        (severe
          ? `Overdue by at least a whole embargo period (${RELEASE_LAG_SEVERE_MINUTES}m, the shortest rung) or across ${RELEASE_LAG_SEVERE_ROWS}+ rows — the release worker is stopped, not slow.`
          : `Within one embargo period so far. Check the release cron's last heartbeat before assuming a data problem.`) +
        ` Aggregated to one incident per table on purpose: a stalled worker makes every row overdue at once.`,
      observedAt: now.toISOString(),
      facts: {
        market_table: table,
        overdue_rows: agg.count,
        oldest_overdue_minutes: Math.round(agg.oldestOverdueMin),
        oldest_release_at: agg.oldestReleaseAt,
        oldest_market_row_id: agg.oldestRowId,
        grace_minutes: RELEASE_LAG_GRACE_MINUTES,
      },
      sourceRefs: { market_table: table, oldest_market_row_id: agg.oldestRowId, source: "market_contributions" },
    }));
  }
  return out;
}

// ═══════════════════════ incident folding (dedup) ════════════════════

/**
 * The shape `ops_incidents` stores (X11.3 tab 5). `acked_by` / `resolved_at`
 * are the caller's columns, not ours — folding must never clear them, so they
 * are absent here rather than defaulted to null and written over an operator's
 * acknowledgement.
 */
export interface OpsIncident {
  incidentKey: string;
  detector: OpsDetector;
  subject: string;
  kind: OpsKind;
  /** HIGHEST severity ever observed for this incident — an escalation sticks. */
  severity: 1 | 2 | 3;
  pages: boolean;
  /** Latest observation's wording: an operator needs the CURRENT state. */
  title: string;
  note: string;
  facts: Record<string, string | number | null>;
  sourceRefs: Record<string, unknown>;
  firstSeen: string;
  lastSeen: string;
  /** Number of detection cycles that have observed this condition. */
  count: number;
}

/**
 * Fold this cycle's events into open incidents. Pure, so the dedup rule is
 * tested here rather than living in an upsert nobody exercises.
 *
 * Rules, each one a failure this prevents:
 *   - key on `incidentKey` (detector + subject) → a worker silent for a weekend
 *     is ONE row with count 2,880, not 2,880 rows.
 *   - severity is the MAX ever seen → an incident that escalated to 3 and then
 *     briefly reads 2 does not quietly de-escalate itself below the paging line.
 *   - title/note/facts come from the LATEST event → the operator reads current
 *     state ("silent 41h"), not the first observation ("silent 21m").
 *   - firstSeen is the earliest, lastSeen the latest → "how long has this been
 *     true" is answerable, which is the first question anyone asks.
 */
export function foldIncidents(events: OpsEvent[], prior: OpsIncident[] = []): OpsIncident[] {
  const byKey = new Map<string, OpsIncident>();
  for (const p of prior) byKey.set(p.incidentKey, { ...p });

  for (const e of events) {
    const cur = byKey.get(e.incidentKey);
    if (!cur) {
      byKey.set(e.incidentKey, {
        incidentKey: e.incidentKey,
        detector: e.detector,
        subject: e.subject,
        kind: e.kind,
        severity: e.severity,
        pages: e.pages,
        title: e.title,
        note: e.note,
        facts: e.facts,
        sourceRefs: e.sourceRefs,
        firstSeen: e.observedAt,
        lastSeen: e.observedAt,
        count: 1,
      });
      continue;
    }
    const severity = (Math.max(cur.severity, e.severity) as 1 | 2 | 3);
    cur.severity = severity;
    cur.pages = cur.pages || e.pages;
    cur.title = e.title;
    cur.note = e.note;
    cur.facts = e.facts;
    cur.sourceRefs = e.sourceRefs;
    cur.firstSeen = e.observedAt < cur.firstSeen ? e.observedAt : cur.firstSeen;
    cur.lastSeen = e.observedAt > cur.lastSeen ? e.observedAt : cur.lastSeen;
    cur.count += 1;
  }
  return [...byKey.values()];
}

// ═══════════════════════════ copilot_degraded (X12.6) ═══════════════════════════

/**
 * Memory-only-fallback rate spike: the chat-turn heartbeats' degrade share
 * over the trailing 24h against the 7d baseline. "Degraded" = the turn
 * produced no reply (planner failure, provider trouble, or the honest ladder
 * running out — the detector cannot and does not try to tell them apart; the
 * note says which half it can see). Crash-class turns (rows_failed null) are
 * excluded — a crash is worker_silent's/Sentry's class, not a degrade.
 */
export interface CopilotDegradedInput {
  /** chat-turn worker_runs rows, newest-first is fine (windows are by timestamp) */
  started_at: string;
  rows_failed: number | null;
}

export function detectCopilotDegraded(rows: CopilotTurnRow_[], now: Date): OpsEvent[] {
  const out: OpsEvent[] = [];
  const nowMs = now.getTime();
  const windowMs = COPILOT_DEGRADED_WINDOW_HOURS * HOUR_MS_;
  const baselineMs = COPILOT_DEGRADED_BASELINE_DAYS * DAY_MS_;

  const inWindow = rows.filter((r) => nowMs - Date.parse(r.started_at) <= windowMs);
  const inBaseline = rows.filter((r) => {
    const age = nowMs - Date.parse(r.started_at);
    return age > windowMs && age <= windowMs + baselineMs;
  });
  if (inWindow.length < COPILOT_DEGRADED_MIN_TURNS) return out;

  const degradedOf = (rs: CopilotTurnRow_[]): number => rs.filter((r) => r.rows_failed === 1).length;
  // the denominator counts COMPLETED, non-inspection turns only — crash rows
  // (rows_failed null: a crash is Sentry's class) and skip_reply inspection
  // turns (also null by the map's design) dilute nothing (round-1 MEDIUM:
  // a crash storm or an eval run used to mute a real degrade)
  const countedWindow = inWindow.filter((r) => r.rows_failed != null);
  if (countedWindow.length < COPILOT_DEGRADED_MIN_TURNS) return out;
  const baselineCounted = inBaseline.filter((r) => r.rows_failed != null);
  const rate = degradedOf(countedWindow) / countedWindow.length;
  const baselineRate = baselineCounted.length > 0 ? degradedOf(baselineCounted) / baselineCounted.length : 0;
  if (rate < COPILOT_DEGRADED_RATE) return out;
  if (rate < baselineRate + COPILOT_DEGRADED_BASELINE_DELTA) return out;

  const severity: 1 | 2 | 3 = rate >= COPILOT_DEGRADED_SEV3_RATE ? 3 : 2;
  out.push(opsEvent({
    detector: "copilot_degraded",
    subject: "copilot",
    kind: "operational",
    severity,
    title: `Copilot memory-only fallback at ${Math.round(rate * 100)}% of turns (baseline ${Math.round(baselineRate * 100)}%)`,
    note:
      `${degradedOf(countedWindow)} of ${countedWindow.length} chat turns in the last ${COPILOT_DEGRADED_WINDOW_HOURS}h fell back to memory-only (sourcing degraded or no reply) — ` +
      `planner or provider trouble, against a ${Math.round(baselineRate * 100)}% 7-day baseline. ` +
      `The degrade ladder is working as designed (desks get memory-only answers, named); this incident says the ladder itself is being climbed unusually often. ` +
      `Crash-class and inspection turns are excluded from this rate — crashes are Sentry's class, and an inspection run is not healthy traffic.`,
    observedAt: now.toISOString(),
    facts: {
      turns_24h: countedWindow.length,
      degraded_24h: degradedOf(countedWindow),
      rate_24h: round3(rate),
      baseline_rate_7d: round3(baselineRate),
      baseline_turns_7d: baselineCounted.length,
    },
    sourceRefs: { table: "worker_runs", worker: "chat-turn" },
  }));
  return out;
}

type CopilotTurnRow_ = CopilotDegradedInput;
const HOUR_MS_ = 3600_000;
const DAY_MS_ = 86_400_000;

// ═══════════════════════════ auth_anomaly (SECURITY) ════════════════════

import {
  AUTH_ANOMALY_MIN_HITS,
  AUTH_ANOMALY_MIN_BASELINE,
  AUTH_ANOMALY_WINDOW_HOURS,
  AUTH_ANOMALY_BASELINE_DAYS,
  AUTH_ANOMALY_MIN_RATIO,
  AUTH_ANOMALY_NO_BASELINE_PER_HOUR,
  AUTH_ANOMALY_SEVERE_PER_HOUR,
  OUTREACH_ANOMALY_MIN_SAMPLE,
  OUTREACH_ANOMALY_MIN_BASELINE_SAMPLE,
  OUTREACH_ANOMALY_MIN_RATIO,
  OUTREACH_ANOMALY_MIN_ABSOLUTE_DELTA,
  OUTREACH_ANOMALY_NO_BASELINE_RATE,
  OUTREACH_ANOMALY_NO_BASELINE_HITS,
  OUTREACH_ANOMALY_SEVERE_RATE,
  CANARY_RED_SEV3_TASKS,
  FLOW_STALL_DAYS,
  FLOW_STALL_SEVERE_DAYS,
} from "./thresholds";

export interface AuthRejectionRow {
  /** the route that rejected (worker path, ingest path) — the probe's target */
  route: string;
  at: string;
  /** what was wrong (bad secret, missing header) — never the secret itself */
  hint: string | null;
}

/**
 * Credential probing made observable (X11.4: the INGEST_QUERY_TOKEN concern,
 * made a detector). Count-based, not rate-based: the denominator (total
 * requests per route) is not a ledger we keep, so the spike arithmetic is
 * window-vs-baseline per-hour COUNTS. Zero rows is healthy — nothing fires,
 * and the caller says why rather than inferring safety from silence.
 */
export function detectAuthAnomaly(rows: AuthRejectionRow[], now: Date): OpsEvent[] {
  const out: OpsEvent[] = [];
  const nowMs = now.getTime();
  const windowMs = AUTH_ANOMALY_WINDOW_HOURS * HOUR_MS;
  const baselineMs = AUTH_ANOMALY_BASELINE_DAYS * 86_400_000;

  const byRoute = new Map<string, AuthRejectionRow[]>();
  for (const r of rows) {
    const t = ts(r.at);
    if (t === null) continue;
    const arr = byRoute.get(r.route) ?? [];
    arr.push(r);
    byRoute.set(r.route, arr);
  }

  for (const [route, rs] of byRoute) {
    const inWindow = rs.filter((r) => nowMs - Date.parse(r.at) <= windowMs);
    const inBaseline = rs.filter((r) => {
      const age = nowMs - Date.parse(r.at);
      return age > windowMs && age <= windowMs + baselineMs;
    });
    if (inWindow.length < AUTH_ANOMALY_MIN_HITS) continue;

    const windowPerHour = inWindow.length / AUTH_ANOMALY_WINDOW_HOURS;
    const baselinePerHour = inBaseline.length / (AUTH_ANOMALY_BASELINE_DAYS * 24);
    const usableBaseline = inBaseline.length >= AUTH_ANOMALY_MIN_BASELINE;
    const fired = usableBaseline
      ? windowPerHour >= baselinePerHour * AUTH_ANOMALY_MIN_RATIO
      : windowPerHour >= AUTH_ANOMALY_NO_BASELINE_PER_HOUR;
    if (!fired) continue;

    const severity: 1 | 2 | 3 = windowPerHour >= AUTH_ANOMALY_SEVERE_PER_HOUR ? 3 : 2;
    out.push(opsEvent({
      detector: "auth_anomaly",
      subject: route,
      kind: "security",
      severity,
      title: `SECURITY: ${inWindow.length} auth rejections on ${route} in ${AUTH_ANOMALY_WINDOW_HOURS}h`,
      note:
        `Security event, not noise. ${inWindow.length} rejections in ${AUTH_ANOMALY_WINDOW_HOURS}h (${Math.round(windowPerHour * 10) / 10}/h)` +
        (usableBaseline
          ? ` against ${Math.round(baselinePerHour * 100) / 100}/h over ${AUTH_ANOMALY_BASELINE_DAYS}d — ${Math.round((windowPerHour / Math.max(baselinePerHour, 0.01)) * 10) / 10}× the baseline.`
          : ` with no usable baseline — fired on the absolute floor (≥${AUTH_ANOMALY_NO_BASELINE_PER_HOUR}/h). A first hammering has a zero baseline by construction.`) +
        ` Most likely credential probing against a secret-gated route; the gate HELD (every rejection was a rejection), but the attempt is now visible instead of buried in function logs.` +
        (rs.some((r) => r.hint) ? ` Hints recorded: ${[...new Set(rs.map((r) => r.hint).filter(Boolean))].slice(0, 3).join("; ")}.` : ""),
      observedAt: now.toISOString(),
      facts: {
        route,
        rejections_24h: inWindow.length,
        window_per_hour: Math.round(windowPerHour * 100) / 100,
        baseline_per_hour: Math.round(baselinePerHour * 100) / 100,
        baseline_rejections: inBaseline.length,
      },
      sourceRefs: { route, source: "audit_log auth:rejected" },
    }));
  }
  return out;
}

// ═══════════════════════ outreach_anomaly (per desk) ════════════════════

const OUTREACH_ANOMALY_PARAMS: SpikeParams = {
  minSample: OUTREACH_ANOMALY_MIN_SAMPLE,
  minBaselineSample: OUTREACH_ANOMALY_MIN_BASELINE_SAMPLE,
  minRatio: OUTREACH_ANOMALY_MIN_RATIO,
  minAbsoluteDelta: OUTREACH_ANOMALY_MIN_ABSOLUTE_DELTA,
  noBaselineRate: OUTREACH_ANOMALY_NO_BASELINE_RATE,
  noBaselineHits: OUTREACH_ANOMALY_NO_BASELINE_HITS,
};

/**
 * A desk (or a compromised account on one) pushing against the guardrails:
 * the share of outreach proposals the F5 guardrails BLOCK (sanctions,
 * cooldown, duplicate, active-negotiation) spiking per desk. The blocks are
 * the system working — the spike is the desk's behavior changing.
 */
export function detectOutreachAnomaly(windows: RateWindow[], now: Date): OpsEvent[] {
  const out: OpsEvent[] = [];
  for (const w of windows) {
    const v = spikeVerdict(w, OUTREACH_ANOMALY_PARAMS);
    if (!v.fire) continue;

    const solid = w.windowTotal >= OUTREACH_ANOMALY_MIN_SAMPLE * 2;
    const severity: 1 | 2 | 3 = !solid ? 1 : v.rate >= OUTREACH_ANOMALY_SEVERE_RATE ? 3 : 2;
    out.push(opsEvent({
      detector: "outreach_anomaly",
      subject: w.tenantId,
      kind: "security",
      severity,
      title: `SECURITY: outreach blocks spiking for desk ${w.tenantId}: ${w.windowHits}/${w.windowTotal} (${Math.round(v.rate * 100)}%)`,
      note:
        `Security event, not noise. ${v.basis}, over the last ${w.windowHours}h against a ${w.baselineHours}h baseline. ` +
        `The guardrails HELD — every one of these was blocked before a send — but a desk's block rate stepping up means someone is pushing against sanctions, cooldown or duplicate rules: ` +
        `an untrained broker, a bad import, or a compromised account probing what it can get out. ` +
        (solid ? "" : `Sample is thin (${w.windowTotal}), so this lands at severity 1 — real, not yet a page. `) +
        `The block reasons are on the outreach_log rows; read those before calling the desk.`,
      observedAt: now.toISOString(),
      facts: {
        tenant_id: w.tenantId,
        blocked: w.windowHits,
        proposals: w.windowTotal,
        rate: v.rate,
        baseline_rate: v.baselineRate,
        ratio: v.ratio,
      },
      sourceRefs: { tenant_id: w.tenantId, source: "outreach_log blocked" },
    }));
  }
  return out;
}

// ═══════════════════════════ canary_red (SECURITY) ══════════════════════

export interface EvalRunRow {
  task: string;
  passed: boolean | null;
  ran_at: string;
  model_id: string | null;
  /** primary | fallback — the harness writes one row per task×model×path */
  path?: string | null;
}

/**
 * Silent model drift escalated to the cockpit (SOW D1): a canary lane whose
 * LATEST eval run FAILED while its predecessor PASSED — LIKE-FOR-LIKE per
 * task × model × path, because the harness runs several models through the
 * same task and an interleaved comparison fires every night on nothing (and
 * a real regression vanishes under another model's pass). One regressing
 * lane is severity 2; several together is severity 3 — a platform event.
 * Pages (X11.4's paging set).
 */
export function detectCanaryRed(rows: EvalRunRow[], now: Date): OpsEvent[] {
  const out: OpsEvent[] = [];
  // latest two runs per LANE (task × model × path), newest first
  const laneOf = (r: EvalRunRow) => `${r.task} @ ${r.model_id ?? "unknown-model"}${r.path ? ` (${r.path})` : ""}`;
  const byLane = new Map<string, { task: string; lane: string; rows: EvalRunRow[] }>();
  for (const r of [...rows].sort((a, b) => b.ran_at.localeCompare(a.ran_at))) {
    const lane = laneOf(r);
    const cur = byLane.get(lane) ?? { task: r.task, lane, rows: [] };
    if (cur.rows.length < 2) cur.rows.push(r);
    byLane.set(lane, cur);
  }

  const regressing: { task: string; lane: string; latest: EvalRunRow; previous: EvalRunRow }[] = [];
  for (const { task, lane, rows: rs } of byLane.values()) {
    if (rs.length < 2) continue; // a lane with one run has no regression story yet
    const [latest, previous] = rs;
    if (previous.passed === true && latest.passed === false) {
      regressing.push({ task, lane, latest, previous });
    }
  }
  if (regressing.length === 0) return out;

  const severity: 1 | 2 | 3 = regressing.length >= CANARY_RED_SEV3_TASKS ? 3 : 2;
  const lanes = [...new Set(regressing.map((r) => r.lane))].sort();
  out.push(opsEvent({
    detector: "canary_red",
    subject: lanes.join(","),
    kind: "security",
    severity,
    title: `CANARY RED: ${lanes.length} eval lane(s) regressed — ${lanes.join(", ")}`,
    note:
      `The live canary caught a divergence (like-for-like per task × model × path): ${lanes.map((l) => `"${l}" failed at ${regressing.find((r) => r.lane === l)!.latest.ran_at.slice(0, 16)} after passing the run before`).join("; ")}. ` +
      `That is silent model drift or an upstream reroute until proven otherwise (SOW D1) — the models did not change their weights, so the routing did, or the prompts did, or the world did. ` +
      (regressing.length >= CANARY_RED_SEV3_TASKS
        ? `${regressing.length} lanes regressed TOGETHER — treat as a platform event (provider reroute or shared-prompt break), not per-task flakes. `
        : "") +
      `Check the failing lanes' model ids against the recorded baseline before touching a golden file — a canary re-golded to hide a regression is the one outcome worse than no canary.`,
    observedAt: now.toISOString(),
    facts: {
      lanes: lanes.join(", "),
      regressed_count: regressing.length,
      latest_ran_at: regressing[0].latest.ran_at,
    },
    sourceRefs: { table: "eval_runs", lanes },
  }));
  return out;
}

// ════════════════════════════ flow_stall ══════════════════════════════

export interface FlowStallInput {
  tenantId: string;
  /** stages reached so far, of STAGE_ORDER's eight (X11.3.3) */
  stagesReached: number;
  totalStages: number;
  /** newest progress timestamp across stages, or null when nothing past signup */
  lastProgressAt: string | null;
  tenantCreatedAt: string;
}

/**
 * A tenant whose funnel stopped progressing — the churn-risk detector (X11.4).
 * Fires when the funnel is INCOMPLETE and no stage has advanced in
 * FLOW_STALL_DAYS, measured from the last progress (or signup when nothing
 * moved at all). A completed funnel never alarms; a tenant who never started
 * alarms from their creation date, because "signed up and vanished" is the
 * stall that costs the pilot.
 */
export function detectFlowStall(rows: FlowStallInput[], now: Date): OpsEvent[] {
  const out: OpsEvent[] = [];
  const nowMs = now.getTime();

  for (const r of rows) {
    if (r.stagesReached >= r.totalStages) continue; // complete — the point of the funnel
    const since = ts(r.lastProgressAt) ?? ts(r.tenantCreatedAt);
    if (since === null) continue; // nothing defensible to measure from
    const daysStuck = (nowMs - since) / 86_400_000;
    if (daysStuck < FLOW_STALL_DAYS) continue;

    const severity: 1 | 2 | 3 = daysStuck >= FLOW_STALL_SEVERE_DAYS ? 3 : 2;
    const progressed = r.lastProgressAt != null;
    out.push(opsEvent({
      detector: "flow_stall",
      subject: r.tenantId,
      kind: "operational",
      severity,
      title: `Tenant ${r.tenantId} stalled at stage ${r.stagesReached + 1} of ${r.totalStages} for ${Math.floor(daysStuck)} d`,
      note:
        (progressed
          ? `${r.stagesReached} of ${r.totalStages} activation stages reached, none advanced since ${r.lastProgressAt!.slice(0, 10)} — ${Math.floor(daysStuck)} days without progress.`
          : `Signed up ${r.tenantCreatedAt.slice(0, 10)} and no activation stage has EVER completed — ${Math.floor(daysStuck)} days. The first-run experience is failing this desk.`) +
        ` This is the churn-risk window while it is still reversible: a call now beats a win-back campaign later. ` +
        `The flows tab shows which stage they are stuck on and its evidence.`,
      observedAt: now.toISOString(),
      facts: {
        tenant_id: r.tenantId,
        stages_reached: r.stagesReached,
        total_stages: r.totalStages,
        days_stuck: Math.floor(daysStuck),
        last_progress_at: r.lastProgressAt,
      },
      sourceRefs: { tenant_id: r.tenantId, source: "flows derivation" },
    }));
  }
  return out;
}

// ═══════════════════════════ key_grant_lost (X22.3) ═════════════════════

export interface KeyHealthInput {
  env: string;
  configured: boolean;
  /** a dataset the system DEPENDS ON marked verified */
  hasVerifiedDependencies: boolean;
  /** the free health probe's result, when the vendor offers one.
   *  ok: true | false (vendor answered) | null (inconclusive — not evidence) */
  health: { ok: boolean | null; detail: string } | null;
}

/**
 * X22.3: a key silently losing its grant is an incident, not a mystery. Fires
 * when a key the system depends on is (a) configured but its free health
 * probe fails (grant lost, key expired, scope revoked), or (b) NOT configured
 * at all while carrying verified dependencies the product is already using.
 * Presence-without-health is honest: keys without a free probe are never
 * incident-fodder on absence of evidence.
 */
export function detectKeyGrantLost(rows: KeyHealthInput[], now: Date): OpsEvent[] {
  const out: OpsEvent[] = [];
  for (const k of rows) {
    if (!k.configured && k.hasVerifiedDependencies) {
      out.push(opsEvent({
        detector: "key_grant_lost",
        subject: k.env,
        kind: "operational",
        severity: 2,
        title: `${k.env} is NOT SET but the product depends on its verified scope`,
        note: `The key registry marks scope on this vendor as probe-verified and in use, but the env var is absent — the lane it feeds is silently dead (sweeps, ownership, the ballast ladder). Set it, or downgrade the dependency.`,
        observedAt: now.toISOString(),
        facts: { env: k.env, configured: 0 },
        sourceRefs: { registry: "lib/vendors/keys.ts" },
      }));
      continue;
    }
    if (k.configured && k.health && k.health.ok === false) {
      out.push(opsEvent({
        detector: "key_grant_lost",
        subject: k.env,
        kind: "operational",
        severity: 3,
        title: `${k.env} health probe FAILS: ${k.health.detail}`,
        note: `The vendor's own free stat endpoint says this key is not healthy (${k.health.detail}). A grant lost silently looks exactly like "no data" downstream — sweeps return empty, ownership refreshes 401, and nothing upstream explains why. Rotate the key or re-grant the scope at the vendor console, then watch this clear.`,
        observedAt: now.toISOString(),
        facts: { env: k.env, health: k.health.detail },
        sourceRefs: { registry: "lib/vendors/keys.ts", probe: "free vendor stat endpoint" },
      }));
    } else if (k.configured && k.health && k.health.ok === null) {
      // inconclusive is sev 1 and NEVER claims vendor evidence: a timeout is
      // the vendor saying NOTHING — paging sev 3 on an egress blip is how a
      // pager gets silenced
      out.push(opsEvent({
        detector: "key_grant_lost",
        subject: k.env,
        kind: "operational",
        severity: 1,
        title: `${k.env} health probe inconclusive: ${k.health.detail}`,
        note: `The free health probe could not complete (${k.health.detail}) — a network failure is not evidence about the key, so this does not page and claims nothing about the grant. If it persists, check the vendor's status page before the key.`,
        observedAt: now.toISOString(),
        facts: { env: k.env, health: k.health.detail },
        sourceRefs: { registry: "lib/vendors/keys.ts" },
      }));
    }
  }
  return out;
}

/* ───────────────────────── X38 R8 — the pool-concurrency detector ───────────────────────── */

/** The X38-pooled lanes and their NAMED pool sizes (lib/concurrency.ts is the
 *  primitive; these constants live in the lanes and are repeated here once,
 *  on purpose: a second copy that drifts gets caught by the route test that
 *  pins the /ops notes to the same numbers). */
export const POOLED_LANES: Record<string, number> = {
  "mine-mailbox": 16,
  "counterparty-resolve": 16,
  "reply-resolve": 16,
  "vessel-find": 16,
};

export interface PoolConcurrencyInput {
  worker: string;
  /** latest worker_runs.stats.latency.observed_concurrency for this lane,
   *  or null when the run did not report one (an under-instrumented lane is
   *  NOT the anomaly — it predates the pool or the run pooled nothing). */
  observedConcurrency: number | null;
  /** latest rows_processed — the anomaly only exists when work WAS done. */
  rowsProcessed: number | null;
}

/**
 * X38 R8: "a lane running at concurrency 1 is an /ops anomaly, not a
 * feeling." Wall-clock is the only cost that scales with serialization, so a
 * lane that pooled nothing (observed < 2) while processing rows is either
 * mis-wired or silently serialized — and under the doctrine, serialization
 * must be justified, never the default. Fires ONLY with evidence (rows
 * processed + a reported number); an unreported lane is undetermined, never
 * green.
 */
export function detectPoolConcurrency(inputs: PoolConcurrencyInput[], now: Date): OpsEvent[] {
  const out: OpsEvent[] = [];
  for (const w of inputs) {
    const expected = POOLED_LANES[w.worker];
    if (expected == null) continue;
    if (w.observedConcurrency == null || (w.rowsProcessed ?? 0) === 0) continue;
    // verify NEW-1: a batch of ONE is not serialization — the pool cannot fan
    // out a single item, so firing on rowsProcessed 1 is the alert-fatigue
    // class the ops doctrine calls the most expensive false alarm
    if ((w.rowsProcessed ?? 0) < 2) continue;
    if (w.observedConcurrency >= 2) continue;
    out.push(opsEvent({
      detector: "pool_concurrency",
      subject: w.worker,
      kind: "operational",
      severity: 1, // thin evidence: one run's number — a streak belongs to worker_dry
      title: `Worker ${w.worker} processed ${w.rowsProcessed} rows at observed concurrency ${w.observedConcurrency} (pool ${expected})`,
      note:
        `X38's whole premise is that wall-clock is the only cost that scales with serialization — a lane that fans out ` +
        `${expected}-way by design just ran serially WITH output, so either the pool is bypassed or it silently ` +
        `degraded to one worker. Ruled out by construction: an empty queue (rows_processed is ${w.rowsProcessed}) ` +
        `and an unreported run (observed_concurrency is present, not null).`,
      observedAt: now.toISOString(),
      facts: {
        worker: w.worker,
        observed_concurrency: w.observedConcurrency,
        expected_pool: expected,
        rows_processed: w.rowsProcessed ?? 0,
      },
      sourceRefs: { worker_runs: w.worker, stats_field: "latency.observed_concurrency" },
    }));
  }
  return out;
}

// ═══════════════════════════ pool_identity (X42.22) ═══════════════════

export interface PoolIdentityInput {
  tenant_id: string;
  /** rows in the metric's scope (X55.2: BOARD members — open_tonnage_current;
   *  pre-X55.2 callers passed the 30-day facet pool) */
  total: number;
  /** of those: rows carrying imo AND a resolvable dwt (the typed columns the
   *  matcher reads) */
  with_identity: number;
  /** X55.2: "board" = the demand-driven scope (the rows a live order's circle
   *  can actually serve). Absent = the legacy 30-day pool scope. The title and
   *  note follow the scope, so an incident never misstates its denominator. */
  scope?: "board";
}

/**
 * X42.22's acceptance metric, first-class: the own tonnage pool's identity
 * completeness. 2026-08-06, measured: 98% of open_tonnage_current rows were
 * anonymous — no AIS lookup (the largest quarantine bucket), no band gate
 * (the assumed-dwt violation), no contact lane (step 5 loses the hulls the
 * desk actually heard about). Below target this fires; the write-back lane
 * (resolve.ts alias inheritance + vessel-find's facet stamp) is the cure,
 * and this is how the cockpit knows whether it's keeping up.
 *
 * X55.2 re-target: the ≥90% bar reads BOARD members (the hulls a live order's
 * circle can serve — a hull no board surfaces is nobody's resolution job
 * under demand-driven identity); the pool-wide 30-day number rides the
 * route's caveats as labeled context.
 */
export function detectPoolIdentity(rows: PoolIdentityInput[], now: Date): OpsEvent[] {
  const out: OpsEvent[] = [];
  for (const r of rows) {
    if (r.total < POOL_IDENTITY_MIN_ROWS) continue; // thin sample — the route names it, the detector stays quiet
    const completeness = r.with_identity / r.total;
    if (completeness >= POOL_IDENTITY_TARGET) continue;
    const severity: 1 | 2 | 3 = completeness < POOL_IDENTITY_SEVERE ? 3 : 2;
    const boardScoped = r.scope === "board";
    out.push(opsEvent({
      detector: "pool_identity",
      subject: r.tenant_id,
      kind: "operational",
      severity,
      title: boardScoped
        ? `Board tonnage is ${Math.round(completeness * 100)}% identified (target ${Math.round(POOL_IDENTITY_TARGET * 100)}%)`
        : `Own tonnage pool is ${Math.round(completeness * 100)}% identified (target ${Math.round(POOL_IDENTITY_TARGET * 100)}%)`,
      note: boardScoped
        ? `${r.with_identity} of ${r.total} open-tonnage rows on the board plane (open_tonnage_current — heard ≤10 days, ` +
          `declared window unexpired) carry imo+dwt. Anonymous board members reach the matcher with no AIS lookup (the "no AIS ` +
          `fix" quarantine bucket), no band gate (the class-typical assumption violates the order instead), and no contact lane — ` +
          `the desk's own heard tonnage loses to cold vendor hulls. The demand-driven cure (X55.2: the circle-entry fire runs the ` +
          `vessel-find instrument, the facet write-back lands at resolution) is measured HERE; the pool-wide 30-day number rides ` +
          `the route's caveats as context, never as this target.`
        : `${r.with_identity} of ${r.total} open-tonnage rows heard in the last 30 days carry imo+dwt. ` +
          `Anonymous rows reach the matcher with no AIS lookup (the "no AIS fix" quarantine bucket), no band gate ` +
          `(the class-typical assumption violates the order instead), and no contact lane — the desk's own heard ` +
          `tonnage loses to cold vendor hulls. The X42.22 write-back (alias lane → evidence_facets.imo) cures it; ` +
          `this metric says whether the cure keeps up with the inflow.`,
      observedAt: now.toISOString(),
      facts: { total_30d: r.total, with_identity: r.with_identity, completeness: Math.round(completeness * 1000) / 1000, target: POOL_IDENTITY_TARGET, ...(boardScoped ? { scope: "board" } : {}) },
      sourceRefs: boardScoped ? { view: "open_tonnage_current" } : { table: "evidence_facets", fact_type: "open_tonnage" },
    }));
  }
  return out;
}

// ═══════════════════════════ live_extract_lag (X42.24b) ═══════════════════

export interface LiveExtractLagInput {
  tenant_id: string;
  /** minutes since the OLDEST unextracted live (≤48 h) inbound message, or
   *  null when nothing live waits */
  oldest_live_age_min: number | null;
  /** how many live messages wait unextracted */
  live_waiting: number;
}

/**
 * X42.24(b) — the live-lane SLA as a first-class incident. The two-queue
 * claim (a) makes live mail FIRST in every run; this says whether that
 * holds. 2026-08-06 measured the pre-fix state: email 224 in / 0 extracted
 * in 24 h — a desk connected a mailbox and today's circulars queued behind
 * last month's backfill for DAYS, inside the latency doctrine the whole
 * connect design is measured against. Tab-only: the desk's answer path is
 * unaffected, so this is an ops signal, not a page.
 */
export function detectLiveExtractLag(rows: LiveExtractLagInput[], now: Date): OpsEvent[] {
  const out: OpsEvent[] = [];
  for (const r of rows) {
    if (r.oldest_live_age_min == null || r.oldest_live_age_min < LIVE_EXTRACT_LAG_MINUTES) continue;
    const severity: 1 | 2 | 3 = r.oldest_live_age_min >= LIVE_EXTRACT_SEVERE_MINUTES ? 3 : 2;
    out.push(opsEvent({
      detector: "live_extract_lag",
      subject: r.tenant_id,
      kind: "operational",
      severity,
      title: `Live inbound mail unextracted for ${Math.round(r.oldest_live_age_min / 60 * 10) / 10} h (${r.live_waiting} waiting)`,
      note:
        `The oldest unextracted LIVE inbound message (received within ${LIVE_EXTRACT_LIVE_WINDOW_HOURS} h) is ` +
        `${Math.round(r.oldest_live_age_min)} minutes old — past the one-hour live-lane SLA (X42.13's "minutes, ` +
        `maximum one hour" applies to the live trickle first of all). The X42.24 two-queue claim makes live mail ` +
        `first in every extract run; a breach here means the lane is stalled, out of budget, or erroring — ` +
        `check the extract heartbeat's errors and the AIMD budget, not the queue.`,
      observedAt: now.toISOString(),
      facts: { oldest_live_age_min: Math.round(r.oldest_live_age_min), live_waiting: r.live_waiting, sla_minutes: LIVE_EXTRACT_LAG_MINUTES },
      sourceRefs: { table: "messages", filter: "inbound, processed_at null, received_at within 48h" },
    }));
  }
  return out;
}

// ═══════════════════ extract_starved_by_mining (X42.25b) ═══════════════════

export interface ExtractStarvedInput {
  /** rows currently gate-held unmined (processed_at null, hold in future) */
  held_now: number;
  /** the extract worker's last completed runs, most recent first — rows_claimed */
  recent_claimed: number[];
}

/**
 * X42.25(b) — the deadlock, made loud. Extraction waits on mining to judge
 * the senders; when the mining lane never looks at the tenant with the
 * backlog, every extract run walks the queue, holds everything, and — the
 * pre-fix lie — reported `queue_empty: true`. The signature: hundreds held
 * AND consecutive runs claiming ≈nothing. The cure is upstream (X42.25a/c:
 * active-tenant mining + the mine→extract parity fire); this is what pages
 * when the cure isn't keeping up.
 */
export function detectExtractStarved(input: ExtractStarvedInput, now: Date): OpsEvent[] {
  if (input.held_now < EXTRACT_STARVED_MIN_HELD) return [];
  const recent = input.recent_claimed.slice(0, EXTRACT_STARVED_RUNS);
  if (recent.length < EXTRACT_STARVED_RUNS) return []; // not enough runs to call a streak — quiet, named by the route
  if (recent.some((c) => c > EXTRACT_STARVED_MAX_CLAIMED)) return [];
  const severity: 1 | 2 | 3 = input.held_now >= EXTRACT_STARVED_SEVERE_HELD ? 3 : 2;
  return [opsEvent({
    detector: "extract_starved_by_mining",
    subject: "extract",
    kind: "operational",
    severity,
    title: `Extraction starved by mining: ${input.held_now.toLocaleString()} held, ${recent.length} runs claimed ≈nothing`,
    note:
      `${input.held_now.toLocaleString()} inbound rows sit gate-held unmined while the last ${recent.length} extract runs ` +
      `claimed ${recent.join(" and ")} row(s) between them. Extraction waits on the mining lane to judge those senders; ` +
      `when mining never reaches the tenant holding the backlog this is the deadlock — the corpus moves only when a ` +
      `human fires the cascade. Check the mine-mailbox heartbeat's tenant list against where the backlog sits.`,
    observedAt: now.toISOString(),
    facts: { held_now: input.held_now, recent_claimed: recent.join(", ") },
    sourceRefs: { tables: ["messages", "worker_runs"] },
  })];
}

// ═══════════════════ receipts_flowing (X52.1) ═══════════════════

export interface ReceiptsFlowingInput {
  /** outreach_log rows with sent_at inside the window. */
  sends: number;
  /** message_receipts rows with received_at inside the same window. */
  receipts: number;
}

/**
 * X52.1 — worker_dry one level up. The 2026-08-23 audit found
 * `message_receipts` at ZERO rows nineteen days after the chain (arm →
 * provider event → webhook → row) shipped, with 566 sends in outreach_log:
 * every consumer read the empty table and nothing watched for the absence.
 * Fires when sends > 0 and receipts = 0 over the window; quiet when nothing
 * was sent (silence is correct there) and quiet the moment ANY receipt
 * lands. Severity 2 — one solid observation of a state that cannot be a
 * quiet desk (opens lag sends by minutes-to-hours, not days); tab-only, not
 * the paging set — the fix runs at human pace, not pager pace.
 */
export function detectReceiptsFlowing(input: ReceiptsFlowingInput, now: Date): OpsEvent[] {
  if (input.sends <= 0) return [];  // nothing sent — an empty ledger is correct
  if (input.receipts > 0) return []; // the chain is alive
  return [opsEvent({
    detector: "receipts_flowing",
    subject: "message_receipts",
    kind: "operational",
    severity: 2,
    title: `${input.sends} send(s) in ${RECEIPTS_FLOWING_WINDOW_HOURS} h and not one delivery receipt`,
    note:
      `${input.sends} outreach send(s) went out in the last ${RECEIPTS_FLOWING_WINDOW_HOURS} h and message_receipts gained no row at all. ` +
      `Opens and deliveries lag sends by minutes-to-hours, so a zero here is a broken leg — arming (tracking_options on the send), ` +
      `the provider's email_tracking webhook, the ingest split, or the receipts handler's ledger write — not a desk nobody reads. ` +
      `This exact state sat silent for nineteen days before the 2026-08-23 audit (X52.1); probe the chain with a tracked send and ` +
      `check the tracking webhook's deliveries at the provider.`,
    observedAt: now.toISOString(),
    facts: { sends: input.sends, receipts: input.receipts, window_hours: RECEIPTS_FLOWING_WINDOW_HOURS },
    sourceRefs: { tables: ["outreach_log", "message_receipts"] },
  })];
}

// ═══════════════════════════ partition_runway (X52.5) ═══════════════════

/**
 * The five partitioned parents the runway is owed for — 0001's four plus
 * 0010's chat_messages. The route builds one detector input per name here, so
 * a table whose monthly partitions are ALL missing still produces a row
 * (lastMonth null) instead of vanishing from the probe's result set — the
 * verify-applied.sql third-check class, folded into the same detector.
 */
export const PARTITIONED_TABLES = ["messages", "evidence", "audit_log", "chat_messages", "vessel_positions"] as const;

export interface PartitionRunwayRow {
  /** The partitioned parent (one of PARTITIONED_TABLES). */
  table: string;
  /**
   * First day (YYYY-MM-DD) of the table's LAST monthly partition, as
   * partition_runway() reports it — the same convention as verify-applied.sql
   * (`to_date(max(…'YYYY_MM'))`, conservative by one month: the 2028_08
   * partition covers through 2028-09-01 but counts as 2028-08-01). Null when
   * the table has no monthly partitions at all.
   */
  lastMonth: string | null;
}

/**
 * X52.5 — the partition series ends 2027-08 today; past the end every row
 * lands SILENTLY in the default partition and re-attaching a real partition
 * over its range means moving those rows out first — an unplanned maintenance
 * window on the hottest tables. The check existed in verify-applied.sql as a
 * 90-day warning nobody read on a clock; this is that check folded into the
 * detection cycle with the SOW's 120-day floor.
 *
 * One event per TABLE (the condition is per parent and persists across
 * cycles; the fold key carries it). Tab-only, never the paging set: this
 * fires months before the cliff by design, and the fix is one migration at
 * human pace. Severity 3 only inside the last month or when no monthly
 * partition exists at all — the unambiguous states.
 */
export function detectPartitionRunway(rows: PartitionRunwayRow[], now: Date): OpsEvent[] {
  const out: OpsEvent[] = [];
  const nowMs = now.getTime();

  for (const r of rows) {
    const lastMs = r.lastMonth === null ? null : Date.parse(`${r.lastMonth}T00:00:00.000Z`);
    if (lastMs === null || !Number.isFinite(lastMs)) {
      out.push(opsEvent({
        detector: "partition_runway",
        subject: r.table,
        kind: "operational",
        severity: 3,
        title: `${r.table} has NO monthly partitions`,
        note:
          `partition_runway() returned no monthly partition for ${r.table} — either the 0001/0010 DO blocks never ran on this database ` +
          `(every INSERT now fails at runtime with "no partition of relation found for row") or the partition names drifted off the ` +
          `<table>_YYYY_MM convention the probe matches. verify-applied.sql's third check is the same condition as a paste-time warning.`,
        observedAt: now.toISOString(),
        facts: { table: r.table, last_partition_month: null, runway_days: null, min_days: PARTITION_RUNWAY_MIN_DAYS },
        sourceRefs: { function: "partition_runway", table: r.table },
      }));
      continue;
    }

    const runwayDays = Math.floor((lastMs - nowMs) / DAY_MS_);
    if (runwayDays >= PARTITION_RUNWAY_MIN_DAYS) continue;

    const severity: 1 | 2 | 3 = runwayDays < PARTITION_RUNWAY_SEVERE_DAYS ? 3 : 2;
    out.push(opsEvent({
      detector: "partition_runway",
      subject: r.table,
      kind: "operational",
      severity,
      title: `${r.table} partitions end ${r.lastMonth} — ${runwayDays} days of runway (floor ${PARTITION_RUNWAY_MIN_DAYS})`,
      note:
        `The monthly partition series on ${r.table} ends ${r.lastMonth}; past it, rows land silently in the default partition and ` +
        `re-attaching a real partition over their range means moving them out first — an unplanned maintenance window. ` +
        `Extend the series (0121's pattern: create-table-if-not-exists partition-of, one DO block) while the runway is still comfortable. ` +
        (severity === 3
          ? `Under ${PARTITION_RUNWAY_SEVERE_DAYS} days: the window is imminent — schedule the extension this week.`
          : `This fires ${PARTITION_RUNWAY_MIN_DAYS} days ahead of the cliff on purpose; it does not page because the fix is a calm, planned paste.`),
      observedAt: now.toISOString(),
      facts: {
        table: r.table,
        last_partition_month: r.lastMonth,
        runway_days: runwayDays,
        min_days: PARTITION_RUNWAY_MIN_DAYS,
      },
      sourceRefs: { function: "partition_runway", table: r.table },
    }));
  }
  return out;
}
