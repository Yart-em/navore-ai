/**
 * X11.4 operator cockpit — THRESHOLDS.
 *
 * Every number an alarm depends on lives here with the reason it is that
 * number, and every one is pinned by `tests/ops-detect.test.ts`. Same rule the
 * watcher follows (`lib/watcher/detect.ts`): a threshold buried inline is a
 * threshold nobody can argue with, and the first thing an operator does with a
 * noisy alarm is argue with its threshold.
 *
 * Two asymmetries drive most of these numbers and are worth stating once:
 *
 *   - **Under-firing is worse than over-firing, but only just.** A missed
 *     `worker_silent` means data silently ages behind a dead cron; a spurious
 *     one costs an operator a glance. So the bias is toward firing — EXCEPT
 *     where firing spuriously is habit-forming, because an operator who has
 *     learned to ignore the anomalies tab has no anomaly detection at all.
 *     That is why every rate detector has a sample floor rather than a lower
 *     ratio.
 *   - **Security is not symmetric with operations.** A false `quarantine_spike`
 *     costs a look. A missed one means a live prompt-injection campaign runs
 *     unobserved against the extraction path. Its floors are therefore lower
 *     than the extraction equivalents, deliberately, and it does not get the
 *     thin-evidence severity discount.
 */

// ─────────────────────────── worker_silent ───────────────────────────

/**
 * "No heartbeat within 2× the cron interval" — the SOW's own number (X11.2).
 * One entirely missed cycle sits inside normal scheduler jitter (platform crons
 * fire best-effort, not to the second); two do not.
 *
 * There is deliberately NO additional grace term on top. The multiple IS the
 * grace, and a second slack constant would make the boundary un-pinnable —
 * every test would have to encode `2×interval + fudge` and the fudge would
 * drift.
 */
export const WORKER_SILENT_INTERVAL_MULTIPLE = 2;

/**
 * Severity 3 (the paging level) needs two *consecutive* missed cycles, not one
 * late tick. Same doctrine as the watcher's single-source cap in
 * `lib/watcher/score.ts`: urgency is earned by corroboration, and for an
 * operational incident the corroborating source is TIME.
 */
export const WORKER_SILENT_ESCALATE_MULTIPLE = 4;

// ──────────────────────────── worker_dry ─────────────────────────────

/**
 * "Queue > 0" literally. One unclaimed row that will never be processed is
 * still a row that will never be processed — there is no queue depth at which
 * a worker doing nothing becomes acceptable.
 */
export const WORKER_DRY_MIN_QUEUE = 1;

/**
 * A SINGLE dry run against a non-empty queue is a race, not a failure: rows
 * land between the worker's claim query and the cockpit's queue-depth read, so
 * "processed 0, queue 3" is the expected shape of a perfectly healthy idle
 * tick. Two consecutive dry runs cannot be explained that way — the queue
 * survived a full cycle untouched.
 *
 * This is the constant that decides whether the silent-failure alarm is
 * trusted. Lower it to 1 and the cockpit fills with races; raise it to 3 and a
 * broken claim query gets three cycles of free silence.
 */
export const WORKER_DRY_CONSECUTIVE_RUNS = 2;

/** Four straight dry cycles is not a transient — that earns severity 3. */
export const WORKER_DRY_ESCALATE_RUNS = 4;

// ───────────────────── extraction_failure_spike ──────────────────────

/**
 * Under ten extraction attempts in the window, a failure RATE is theatre —
 * the same floor `components/PrecisionView.tsx` uses (`MIN_N = 10`, "under this
 * many decided outcomes, a percentage is theatre") and the same one
 * `pressureNote()` in `lib/signals/market-plane-feeds.ts` annotates ("n<10 —
 * direction, not a forecast"). Two failures out of three is 67% and means
 * nothing.
 */
export const EXTRACTION_SPIKE_MIN_SAMPLE = 10;

/**
 * A trailing baseline needs 3× the current window before its rate is a rate.
 * Comparing today's 20 attempts against a baseline of 6 is comparing noise to
 * noise and calling the difference a spike.
 */
export const EXTRACTION_SPIKE_MIN_BASELINE_SAMPLE = 30;

/** A doubling. Anything softer and normal per-tenant variance fires weekly. */
export const EXTRACTION_SPIKE_MIN_RATIO = 2.0;

/**
 * A doubling of nothing is nothing: 2% → 4% is a "100% spike" and an operator
 * who is paged for it stops reading the tab. The ratio and this absolute step
 * must BOTH clear.
 */
export const EXTRACTION_SPIKE_MIN_ABSOLUTE_DELTA = 0.10;

/**
 * No usable baseline (new tenant, or a trailing window with zero failures):
 * the ratio is undefined or infinite, so the only honest test is an absolute
 * one. A majority of a desk's extractions failing is an incident on its own
 * terms, with no history required — that is the "one desk's mailbox format
 * changed" case on day one of a pilot.
 */
export const EXTRACTION_SPIKE_NO_BASELINE_RATE = 0.50;
export const EXTRACTION_SPIKE_NO_BASELINE_HITS = 5;

/** Below this sample the fire is real but the evidence is thin → severity 1. */
export const EXTRACTION_SPIKE_STRONG_SAMPLE = 30;

/** Half of a desk's mail failing to extract, on a solid sample → severity 3. */
export const EXTRACTION_SPIKE_SEVERE_RATE = 0.50;

// ────────────────────────── quarantine_spike ─────────────────────────

/** Same "a rate needs ten observations" floor as extraction. */
export const QUARANTINE_SPIKE_MIN_SAMPLE = 10;
export const QUARANTINE_SPIKE_MIN_BASELINE_SAMPLE = 30;

/**
 * Lower than extraction's 2.0 on purpose. The injection screen's baseline is
 * near zero by design, so the ratio test almost never binds — the absolute
 * floor below does the work. Where the ratio DOES bind is the case that
 * matters most: a desk already seeing steady low-grade injection noise where
 * the volume steps up. 1.5 catches that step; 2.0 waits for it to double.
 */
export const QUARANTINE_SPIKE_MIN_RATIO = 1.5;

/**
 * Three points, versus ten for extraction. A false quarantine alarm costs an
 * operator a look; a missed one means an injection campaign runs against the
 * extraction path unobserved. Those costs are not symmetric and the thresholds
 * should not be either.
 */
export const QUARANTINE_SPIKE_MIN_ABSOLUTE_DELTA = 0.03;

/**
 * Zero-baseline path: a tenant that has never been targeted has a baseline
 * quarantine rate of exactly 0 by construction, which makes every ratio
 * infinite and useless. Three quarantined messages in one window from a tenant
 * with no history is a campaign until an operator says otherwise.
 */
export const QUARANTINE_NO_BASELINE_RATE = 0.05;
export const QUARANTINE_NO_BASELINE_HITS = 3;

/** A quarter of a tenant's inbound tripping the screen → severity 3. */
export const QUARANTINE_SEVERE_RATE = 0.25;

/**
 * Security events do not get the thin-evidence discount that drops a marginal
 * operational spike to severity 1. A quarantine spike computed off a
 * barely-adequate sample is still a security event and still pages.
 */
export const QUARANTINE_MIN_SEVERITY = 2;

// ─────────────────────────── ingest_silence ──────────────────────────

/**
 * "0 messages in N h" where N is per-channel, because the channels have
 * genuinely different idle behaviour:
 *   email     6h — a working desk's inbox sees traffic every business hour;
 *                  6h spans a lunch and a long meeting, not a workday.
 *   whatsapp  24h — chat is bursty and legitimately silent overnight; a
 *   telegram  24h  6h window here would fire every single night.
 *
 * KNOWN LIMITATION, stated rather than papered over: v1 models no desk
 * calendar, so an email account will trip this over a weekend or a holiday.
 * The mitigation is NOT a bigger N (that would blind the detector to a dead
 * webhook on a Tuesday) — it is the baseline floor below, which restricts the
 * detector to accounts busy enough that silence is genuinely abnormal, plus a
 * per-desk working calendar when one exists.
 */
export const INGEST_SILENCE_HOURS_BY_CHANNEL: Readonly<Record<string, number>> = {
  email: 6,
  whatsapp: 24,
  telegram: 24,
};

/**
 * An unrecognised channel gets 12h: alarming late beats never alarming, and a
 * new channel type should be added to the map above deliberately rather than
 * inheriting whichever neighbour's number.
 */
export const INGEST_SILENCE_DEFAULT_HOURS = 12;

/**
 * The thin-sample floor in the TIME dimension. An account that has been
 * connected for four hours has no established rhythm; "0 messages since
 * connection" is a normal state for it, not an incident.
 */
export const INGEST_SILENCE_MIN_BASELINE_HOURS = 72;

/**
 * Only accounts that normally carry real traffic are watched. Below ~5
 * messages/day, silence for a window is indistinguishable from that account's
 * ordinary quiet — firing on it produces exactly the scroll of meaningless
 * rows that makes a cockpit unreadable.
 */
export const INGEST_SILENCE_MIN_BASELINE_PER_DAY = 5;

/** 5–10 msgs/day is watchable but not conclusive → severity 1. */
export const INGEST_SILENCE_MARGINAL_PER_DAY = 10;

/** Three whole windows of silence is an expired token, not a quiet afternoon. */
export const INGEST_SILENCE_ESCALATE_MULTIPLE = 3;

// ──────────────────────────── release_lag ────────────────────────────

/**
 * X1 stamps `released_at` floored to 15-minute buckets and the release cron
 * ticks on top of that, so a row can be legitimately late by one bucket plus
 * one tick. 20 = 15 (bucket) + 5 (tick). Anything past that is not the
 * embargo machinery working as designed; it is the machinery stopped.
 */
export const RELEASE_LAG_GRACE_MINUTES = 20;

/**
 * 180 minutes = the SHORTEST embargo rung (negotiations, 3h). A row that is a
 * whole embargo period overdue means a desk promised 3-hour data is receiving
 * 6-hour data. That is not a backlog metric, it is a breach of the give-to-get
 * agreement the desk signed — hence severity 3 and a page.
 */
export const RELEASE_LAG_SEVERE_MINUTES = 180;

/** A hundred rows past their deadline is a stopped worker, not a straggler. */
export const RELEASE_LAG_SEVERE_ROWS = 100;

// ──────────────────────────── delivery ───────────────────────────────

/**
 * X11.4 lists which detectors page; this decides which of their events do.
 * Severity 1 means "fired, but the evidence is thin" (a worker with no
 * heartbeat AND no recorded deploy time, a spike over a barely-adequate
 * sample). Those belong in the tab, not in someone's phone at 03:00.
 */
export const OPS_PAGE_MIN_SEVERITY = 2;

// ──────────────────────────── copilot_degraded (X12.6) ─────────────────────────────

/** The detector needs evidence, not vibes: fewer than this many turns in the
 *  24h window is silence-by-low-traffic, not a finding. */
export const COPILOT_DEGRADED_MIN_TURNS = 5;

/** Memory-only-fallback rate in the trailing 24h at which the planner (or its
 *  provider) is in trouble. Below this, individual degrades are the normal
 *  posture of an honest ladder, not an incident. */
export const COPILOT_DEGRADED_RATE = 0.4;

/** The spike condition: the 24h rate must also clear the 7d baseline by this
 *  much — a desk whose planner was ALWAYS flaky at 45% is a chronic condition
 *  to fix, not a new incident to page. */
export const COPILOT_DEGRADED_BASELINE_DELTA = 0.2;

/** Rate at which the condition is unambiguous — severity 3 (still tab-only;
 *  copilot_degraded is not in the X11.4 paging set). */
export const COPILOT_DEGRADED_SEV3_RATE = 0.8;

/** Windows: 24h trailing against the 7 days before it. */
export const COPILOT_DEGRADED_WINDOW_HOURS = 24;
export const COPILOT_DEGRADED_BASELINE_DAYS = 7;

// ──────────────────────────── auth_anomaly (X11.4) ─────────────────────────────

/** Fewer rejections than this in the window is background noise (fat fingers,
 *  expired browser sessions) — credential probing is a COUNT, not a rate,
 *  because the denominator (total requests) is not a ledger we keep. */
export const AUTH_ANOMALY_MIN_HITS = 10;
/** Fewer baseline rejections than this and the baseline is unusable — the
 *  absolute floor decides instead. 10 was the first guess and made a slow
 *  probe against a thin-but-real baseline structurally invisible. */
export const AUTH_ANOMALY_MIN_BASELINE = 5;
/** The window/baseline split: 24h trailing against the 7 days before it. */
export const AUTH_ANOMALY_WINDOW_HOURS = 24;
export const AUTH_ANOMALY_BASELINE_DAYS = 7;
/** Window per-hour rate must clear the baseline's by this factor… */
export const AUTH_ANOMALY_MIN_RATIO = 3;
/** …or, with no usable baseline, this absolute per-hour rate — a first
 *  hammering has a zero baseline by construction. */
export const AUTH_ANOMALY_NO_BASELINE_PER_HOUR = 2;
/** Severity 3 when the condition is unambiguous. */
export const AUTH_ANOMALY_SEVERE_PER_HOUR = 20;

// ──────────────────────────── outreach_anomaly (X11.4) ─────────────────────────

export const OUTREACH_ANOMALY_MIN_SAMPLE = 10;
export const OUTREACH_ANOMALY_MIN_BASELINE_SAMPLE = 20;
export const OUTREACH_ANOMALY_MIN_RATIO = 2.5;
export const OUTREACH_ANOMALY_MIN_ABSOLUTE_DELTA = 0.15;
export const OUTREACH_ANOMALY_NO_BASELINE_RATE = 0.5;
export const OUTREACH_ANOMALY_NO_BASELINE_HITS = 5;
export const OUTREACH_ANOMALY_SEVERE_RATE = 0.8;

// ──────────────────────────── canary_red (X11.4) ───────────────────────────────

/** A canary task whose LATEST run failed while its predecessor passed. A first
 *  failure is severity 2 — severity 3 when several tasks regress together
 *  (that is a platform event — a provider reroute or a shared-prompt break —
 *  not one task's flake). */
export const CANARY_RED_SEV3_TASKS = 2;

// ──────────────────────────── flow_stall (X11.4) ───────────────────────────────

/** Days without funnel progress before a stall is an incident — short enough
 *  to act while churn is still reversible, long enough to survive a quiet week. */
export const FLOW_STALL_DAYS = 5;
/** Severity 3: twice the stall window with zero progress. */
export const FLOW_STALL_SEVERE_DAYS = 10;

// ──────────────────────────── pool_identity (X42.22) ───────────────────────────

/** The own-pool identity-completeness target (SOW X42.22 acceptance): rows
 *  heard in the last 30 days carrying imo+dwt. Below it the matcher is
 *  screening ghosts — no AIS lookup, no band gate, no contact lane. */
export const POOL_IDENTITY_TARGET = 0.9;
/** A pool this thin cannot support a rate — the detector stays quiet and the
 *  route names the thin sample rather than alarming on 1 of 2 rows. */
export const POOL_IDENTITY_MIN_ROWS = 20;
/** Severity 3: under half identified — the pool is decorative, not a pool. */
export const POOL_IDENTITY_SEVERE = 0.5;

// ──────────────────────────── live_extract_lag (X42.24b) ───────────────────────────

/** The live-lane SLA (SOW X42.13: "minutes, maximum one hour"): the oldest
 *  unextracted LIVE inbound message may age to this before it is an incident. */
export const LIVE_EXTRACT_LAG_MINUTES = 60;
/** "Live" for the lag metric — the same window the two-queue claim uses. */
export const LIVE_EXTRACT_LIVE_WINDOW_HOURS = 48;
/** Severity 3: a full live window of silence — the lane is dead, not slow. */
export const LIVE_EXTRACT_SEVERE_MINUTES = 360;

// ──────────────────────────── extract_starved_by_mining (X42.25b) ───────────────────────────

/** Held-unmined rows above which a claimed-nothing extract run is a deadlock,
 *  not gate hygiene. A handful of held rows is the gate working; hundreds is
 *  the mining lane never judging the senders. */
export const EXTRACT_STARVED_MIN_HELD = 100;
/** Severity 3 — thousands held: the corpus only moves when a human pushes it. */
export const EXTRACT_STARVED_SEVERE_HELD = 1000;
/** Consecutive extract runs claiming ≈nothing while held — one run can be a
 *  quiet hour; two in a row is the deadlock signature. */
export const EXTRACT_STARVED_RUNS = 2;
/** "Claimed ≈ nothing" — the 2026-08-07 deadlock reported claimed: 2. */
export const EXTRACT_STARVED_MAX_CLAIMED = 2;

// ──────────────────────────── receipts_flowing (X52.1) ───────────────────────────

/**
 * Sends counted over this window with the receipt ledger at ZERO is a dead
 * pipeline leg, never a quiet desk: sends go out on the hourly cron and
 * opens/deliveries lag by minutes-to-hours, so 48 h of sends without one
 * receipt means arm → provider → webhook → row is broken somewhere. This is
 * the detector whose absence let `message_receipts` sit empty for nineteen
 * days (2026-08-04 → 2026-08-23) with 566 sends reading as "fine".
 */
export const RECEIPTS_FLOWING_WINDOW_HOURS = 48;

// ──────────────────────────── partition_runway (X52.5) ───────────────────────────

/**
 * The monthly partition series must reach at least this far past today — the
 * SOW's floor ("lands in ops_incidents when < 120 days remain"). verify-
 * applied.sql carries the same check as a 90-day warning; the detector runs
 * the tighter bound so the extension migration is always a calm, planned
 * paste instead of an unplanned window on the hottest tables (rows landing
 * in the default partition must be moved out before a real partition can
 * attach over their range).
 */
export const PARTITION_RUNWAY_MIN_DAYS = 120;
/** Inside one month the maintenance window is imminent — severity 3. */
export const PARTITION_RUNWAY_SEVERE_DAYS = 30;
