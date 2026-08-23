/**
 * X11.4 operator cockpit — detector tests.
 *
 * Every detector gets a SABOTAGE test: construct the broken production state,
 * assert the alarm fires; construct the healthy state, assert silence. X11.4's
 * rule, borrowed from the eval session: "a fix or a detector that stays green
 * when its target is broken is unverified." A detector that only ever sees its
 * happy path is decoration.
 *
 * Then the boundaries, because a threshold nobody tests is a threshold that
 * drifts: exactly at it, one step below, empty input, and the thin-sample floor
 * where a ratio stops meaning anything.
 *
 * Finally the dedup identity, which is the single thing most likely to make the
 * cockpit useless: an operator incident is a CONDITION that persists, so a dead
 * cron must fold into one row with a count, not a scroll of identical rows.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  detectWorkerSilent,
  detectWorkerDry,
  detectExtractionFailureSpike,
  detectQuarantineSpike,
  detectIngestSilence,
  detectReleaseLag,
  spikeVerdict,
  foldIncidents,
  incidentKeyOf,
  ingestSilenceHoursFor,
  OPS_DETECTORS,
  PAGING_DETECTORS,
  type RateWindow,
  type IngestAccountInput,
  type WorkerRunRow,
  type OpsEvent,
} from "../lib/ops/detect";
import * as TH from "../lib/ops/thresholds";

const NOW = new Date("2026-07-27T12:00:00.000Z");
/** ISO timestamp `m` minutes before NOW. */
const agoMin = (m: number): string => new Date(NOW.getTime() - m * 60_000).toISOString();
/** ISO timestamp `h` hours before NOW. */
const agoH = (h: number): string => agoMin(h * 60);

/* ═══════════════════════ worker_silent ═══════════════════════ */

const silentRow = (over: Partial<Parameters<typeof detectWorkerSilent>[0][number]> = {}) => ({
  worker: "extract",
  cronIntervalMinutes: 15,
  lastFinishedAt: agoMin(5),
  ...over,
});

test("SABOTAGE worker_silent: kill the cron → alarm within one cycle; healthy cron → silence", () => {
  // Broken: the extract cron has not completed a run in 31 minutes on a 15m
  // schedule — one whole cycle past the 2× grace.
  const fired = detectWorkerSilent([silentRow({ lastFinishedAt: agoMin(31) })], NOW);
  assert.equal(fired.length, 1);
  assert.equal(fired[0].detector, "worker_silent");
  assert.equal(fired[0].subject, "extract");
  assert.equal(fired[0].severity, 2);
  assert.equal(fired[0].pages, true, "worker_silent is in X11.4's paging set");

  // Restored: the same worker beat 5 minutes ago. Auto-resolves = emits nothing.
  assert.deepEqual(detectWorkerSilent([silentRow()], NOW), []);
});

test("worker_silent boundary: exactly 2× the interval is inside the grace, one minute past is not", () => {
  assert.equal(detectWorkerSilent([silentRow({ lastFinishedAt: agoMin(30) })], NOW).length, 0);
  assert.equal(detectWorkerSilent([silentRow({ lastFinishedAt: agoMin(31) })], NOW).length, 1);
});

test("worker_silent: severity 3 is EARNED by a second missed cycle, never by one late tick", () => {
  assert.equal(detectWorkerSilent([silentRow({ lastFinishedAt: agoMin(45) })], NOW)[0].severity, 2);
  assert.equal(detectWorkerSilent([silentRow({ lastFinishedAt: agoMin(61) })], NOW)[0].severity, 3);
});

test("worker_silent: never ran — dated expectation pages, undated one only reports", () => {
  const dated = detectWorkerSilent(
    [silentRow({ lastFinishedAt: null, expectedSince: agoMin(40) })],
    NOW,
  );
  assert.equal(dated.length, 1);
  assert.equal(dated[0].severity, 2);
  assert.equal(dated[0].facts.never_ran, 1);

  // No deploy time recorded: the condition is real, the evidence for "should
  // have run by now" is not. Tab, not pager.
  const undated = detectWorkerSilent([silentRow({ lastFinishedAt: null })], NOW);
  assert.equal(undated[0].severity, 1);
  assert.equal(undated[0].pages, false);
  assert.equal(undated[0].facts.missed_multiple, null);

  // Deployed 10 minutes ago on a 15m cron: not yet due, so no alarm.
  assert.deepEqual(
    detectWorkerSilent([silentRow({ lastFinishedAt: null, expectedSince: agoMin(10) })], NOW),
    [],
  );
});

test("worker_silent: a corrupt heartbeat timestamp cannot certify a worker as alive", () => {
  const out = detectWorkerSilent([silentRow({ lastFinishedAt: "not-a-date" })], NOW);
  assert.equal(out.length, 1);
  assert.equal(out[0].facts.never_ran, 1);
});

test("worker_silent: a zero cron interval alarms loudly instead of dividing by zero", () => {
  const out = detectWorkerSilent([silentRow({ cronIntervalMinutes: 0, lastFinishedAt: agoMin(10) })], NOW);
  assert.equal(out.length, 1, "clamped to a 1m interval — must be able to fire, not silently never fire");
  assert.equal(out[0].facts.cron_interval_minutes, 1);
});

test("worker_silent: empty input is silence, not a crash", () => {
  assert.deepEqual(detectWorkerSilent([], NOW), []);
});

/* ═══════════════════════ worker_dry ═══════════════════════ */

const run = (processed: number | null, over: Partial<WorkerRunRow> = {}): WorkerRunRow => ({
  started_at: agoMin(10),
  rows_claimed: processed ?? 0,
  rows_processed: processed,
  rows_failed: 0,
  ...over,
});

test("SABOTAGE worker_dry: break the claim query → 0 processed against a full queue alarms; a working worker stays silent", () => {
  // Broken: two consecutive heartbeats claim and process nothing while 40 rows wait.
  const fired = detectWorkerDry(
    [{ worker: "extract", runs: [run(0), run(0)], queueDepth: 40 }],
    NOW,
  );
  assert.equal(fired.length, 1);
  assert.equal(fired[0].detector, "worker_dry");
  assert.equal(fired[0].severity, 2);
  assert.equal(fired[0].facts.dry_runs, 2);
  assert.equal(fired[0].facts.queue_depth, 40);
  assert.match(fired[0].note, /claim query or its filter/);

  // Healthy: the worker is moving rows; the queue is just deep.
  assert.deepEqual(
    detectWorkerDry([{ worker: "extract", runs: [run(0), run(12)], queueDepth: 40 }], NOW),
    [],
  );
});

test("worker_dry boundary: one dry run is a claim/read race, two is a fault", () => {
  assert.equal(detectWorkerDry([{ worker: "w", runs: [run(5), run(0)], queueDepth: 3 }], NOW).length, 0);
  assert.equal(detectWorkerDry([{ worker: "w", runs: [run(5), run(0), run(0)], queueDepth: 3 }], NOW).length, 1);
});

test("worker_dry: an empty queue is not a fault — silence is the correct output", () => {
  assert.deepEqual(detectWorkerDry([{ worker: "w", runs: [run(0), run(0), run(0)], queueDepth: 0 }], NOW), []);
  // and exactly one queued row IS the fault (queue > 0, literally)
  assert.equal(detectWorkerDry([{ worker: "w", runs: [run(0), run(0)], queueDepth: 1 }], NOW).length, 1);
});

test("worker_dry: severity 3 needs four straight dry cycles", () => {
  const three = detectWorkerDry([{ worker: "w", runs: [run(0), run(0), run(0)], queueDepth: 9 }], NOW);
  assert.equal(three[0].severity, 2);
  const four = detectWorkerDry([{ worker: "w", runs: [run(0), run(0), run(0), run(0)], queueDepth: 9 }], NOW);
  assert.equal(four[0].severity, 3);
});

test("worker_dry: an unreported rows_processed counts as zero — no exemption for under-instrumented workers", () => {
  const out = detectWorkerDry(
    [{ worker: "resolve", runs: [run(null), run(null)], queueDepth: 12 }],
    NOW,
  );
  assert.equal(out.length, 1);
});

test("worker_dry: claimed-but-unprocessed names the post-claim fault (rows now locked)", () => {
  const out = detectWorkerDry(
    [{ worker: "extract", runs: [run(0, { rows_claimed: 50, rows_failed: 50 }), run(0, { rows_claimed: 50, rows_failed: 50 })], queueDepth: 20 }],
    NOW,
  );
  assert.equal(out[0].facts.rows_claimed_over_streak, 100);
  assert.equal(out[0].facts.rows_failed_over_streak, 100);
  assert.match(out[0].note, /after the claim/);
});

test("worker_dry: no heartbeats at all belongs to worker_silent, not here", () => {
  assert.deepEqual(detectWorkerDry([{ worker: "w", runs: [], queueDepth: 100 }], NOW), []);
  assert.deepEqual(detectWorkerDry([], NOW), []);
});

/* ═══════════════════ extraction_failure_spike ═══════════════════ */

const win = (over: Partial<RateWindow> = {}): RateWindow => ({
  tenantId: "tenant-a",
  windowHits: 0,
  windowTotal: 100,
  baselineHits: 10,
  baselineTotal: 100,
  windowHours: 6,
  baselineHours: 168,
  ...over,
});

test("SABOTAGE extraction_failure_spike: one tenant's mailbox breaks → that tenant is named; the others stay silent", () => {
  const broken = win({ tenantId: "tenant-broken", windowHits: 24, windowTotal: 30, baselineHits: 3, baselineTotal: 200 });
  const fine = win({ tenantId: "tenant-fine", windowHits: 2, windowTotal: 60, baselineHits: 3, baselineTotal: 200 });

  const out = detectExtractionFailureSpike([broken, fine], NOW);
  assert.equal(out.length, 1, "per-tenant by construction — a platform-wide rate would average this away");
  assert.equal(out[0].subject, "tenant-broken");
  assert.equal(out[0].severity, 3, "80% failing on a solid sample is unambiguous");
  assert.equal(out[0].pages, false, "extraction spikes land in the tab; X11.4's paging set does not include them");
  assert.equal(out[0].facts.rate, 0.8);
});

test("extraction_failure_spike boundary: both gates must clear — exactly at, and one below", () => {
  // exactly 2.0× and exactly +0.10 absolute → fires
  assert.equal(detectExtractionFailureSpike([win({ windowHits: 20, windowTotal: 100 })], NOW).length, 1);
  // 1.9× → the ratio gate fails
  assert.equal(detectExtractionFailureSpike([win({ windowHits: 19, windowTotal: 100 })], NOW).length, 0);
  // a doubling of nothing: 2% → 4% is 2.0× but only +0.02 absolute
  assert.equal(
    detectExtractionFailureSpike([win({ windowHits: 4, windowTotal: 100, baselineHits: 2, baselineTotal: 100 })], NOW).length,
    0,
    "2% → 4% is a doubling of nothing and must not page anyone",
  );
});

test("extraction_failure_spike: below the sample floor there is NO verdict, and the reason is returned rather than swallowed", () => {
  const thin = win({ windowHits: 9, windowTotal: 9 });
  assert.deepEqual(detectExtractionFailureSpike([thin], NOW), [], "100% of 9 is not a rate");

  const v = spikeVerdict(thin, {
    minSample: TH.EXTRACTION_SPIKE_MIN_SAMPLE,
    minBaselineSample: TH.EXTRACTION_SPIKE_MIN_BASELINE_SAMPLE,
    minRatio: TH.EXTRACTION_SPIKE_MIN_RATIO,
    minAbsoluteDelta: TH.EXTRACTION_SPIKE_MIN_ABSOLUTE_DELTA,
    noBaselineRate: TH.EXTRACTION_SPIKE_NO_BASELINE_RATE,
    noBaselineHits: TH.EXTRACTION_SPIKE_NO_BASELINE_HITS,
  });
  assert.equal(v.fire, false);
  assert.equal(v.fire === false && v.reason, "thin_sample");
  assert.match(v.fire === false ? v.note : "", /n=9 < 10/);
});

test("extraction_failure_spike: a new tenant with no baseline still alarms on the absolute floor, at thin-evidence severity", () => {
  const fresh = win({ windowHits: 6, windowTotal: 10, baselineHits: 0, baselineTotal: 0 });
  const out = detectExtractionFailureSpike([fresh], NOW);
  assert.equal(out.length, 1);
  assert.equal(out[0].severity, 1, "10 attempts is over the floor but under the strong-sample bar");
  assert.equal(out[0].facts.ratio, null, "no defensible ratio exists, so none is quoted");
  assert.match(out[0].note, /no usable baseline/);

  // just under the absolute floor → silence
  assert.deepEqual(
    detectExtractionFailureSpike([win({ windowHits: 4, windowTotal: 10, baselineHits: 0, baselineTotal: 0 })], NOW),
    [],
  );
});

test("extraction_failure_spike: empty input is silence", () => {
  assert.deepEqual(detectExtractionFailureSpike([], NOW), []);
});

/* ══════════════════════ quarantine_spike ══════════════════════ */

test("SABOTAGE quarantine_spike: point an injection campaign at one tenant → SECURITY event; a quiet screen stays silent", () => {
  // Broken: 3 quarantined out of 20 screened, against a tenant that has never
  // been targeted (zero baseline — the shape a first campaign always has).
  const out = detectQuarantineSpike(
    [win({ tenantId: "tenant-targeted", windowHits: 3, windowTotal: 20, baselineHits: 0, baselineTotal: 0 })],
    NOW,
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, "security", "X11.4: security event, not noise — and the event must SAY so");
  assert.match(out[0].title, /SECURITY/);
  assert.match(out[0].note, /Security event, not noise/);
  assert.match(out[0].note, /prompt-injection/);
  assert.equal(out[0].pages, true);
  assert.equal(out[0].severity, 2);

  // Healthy: the screen is quarantining nothing out of 50 against a live baseline.
  assert.deepEqual(
    detectQuarantineSpike([win({ windowHits: 0, windowTotal: 50, baselineHits: 1, baselineTotal: 200 })], NOW),
    [],
  );
});

test("quarantine_spike: security gets NO thin-evidence discount — the floor is severity 2, never 1", () => {
  const out = detectQuarantineSpike(
    // 15 screened is well under the strong-sample bar that drops an extraction
    // spike to severity 1 — a security event does not take that discount.
    [win({ windowHits: 3, windowTotal: 15, baselineHits: 0, baselineTotal: 0 })],
    NOW,
  );
  assert.equal(out[0].severity, TH.QUARANTINE_MIN_SEVERITY);
  assert.ok(out[0].severity >= 2, "an under-reaction to a live campaign is not symmetric with an over-reaction");
});

test("quarantine_spike: a quarter of inbound tripping the screen earns severity 3", () => {
  const out = detectQuarantineSpike(
    [win({ windowHits: 6, windowTotal: 20, baselineHits: 0, baselineTotal: 0 })],
    NOW,
  );
  assert.equal(out[0].severity, 3);
});

test("quarantine_spike boundary: the absolute step decides when a baseline exists", () => {
  // 5% vs a 2% baseline: 2.5× and +0.03 absolute → both gates clear
  assert.equal(
    detectQuarantineSpike([win({ windowHits: 5, windowTotal: 100, baselineHits: 2, baselineTotal: 100 })], NOW).length,
    1,
  );
  // 4% vs 2%: 2.0× but only +0.02 → below the 3-point step
  assert.equal(
    detectQuarantineSpike([win({ windowHits: 4, windowTotal: 100, baselineHits: 2, baselineTotal: 100 })], NOW).length,
    0,
  );
});

test("quarantine_spike: thin sample floor holds even for a security detector, and empty input is silence", () => {
  assert.deepEqual(
    detectQuarantineSpike([win({ windowHits: 9, windowTotal: 9, baselineHits: 0, baselineTotal: 0 })], NOW),
    [],
    "9 screened messages cannot establish a rate, security event or not",
  );
  assert.deepEqual(detectQuarantineSpike([], NOW), []);
});

/* ═══════════════════════ ingest_silence ═══════════════════════ */

const acct = (over: Partial<IngestAccountInput> = {}): IngestAccountInput => ({
  accountId: "acct-1",
  tenantId: "tenant-a",
  channel: "email",
  status: "active",
  connectedAt: agoH(24 * 30),
  lastMessageAt: agoH(1),
  trailingMessages: 140, // 20/day over 7 days
  trailingHours: 168,
  ...over,
});

test("SABOTAGE ingest_silence: kill the webhook on a busy inbox → alarm; a live inbox stays silent", () => {
  const out = detectIngestSilence([acct({ lastMessageAt: agoH(7) })], NOW);
  assert.equal(out.length, 1);
  assert.equal(out[0].subject, "acct-1");
  assert.equal(out[0].severity, 2);
  assert.equal(out[0].facts.window_hours, 6);

  assert.deepEqual(detectIngestSilence([acct({ lastMessageAt: agoH(5) })], NOW), []);
});

test("ingest_silence boundary: exactly N hours of silence fires, one minute under does not", () => {
  assert.equal(detectIngestSilence([acct({ lastMessageAt: agoMin(360) })], NOW).length, 1);
  assert.equal(detectIngestSilence([acct({ lastMessageAt: agoMin(359) })], NOW).length, 0);
});

test("ingest_silence: the window is per-channel — 7h is an incident on email and normal on whatsapp", () => {
  assert.equal(ingestSilenceHoursFor("email"), 6);
  assert.equal(ingestSilenceHoursFor("whatsapp"), 24);
  assert.equal(ingestSilenceHoursFor("carrier-pigeon"), TH.INGEST_SILENCE_DEFAULT_HOURS);
  assert.equal(detectIngestSilence([acct({ channel: "whatsapp", lastMessageAt: agoH(7) })], NOW).length, 0);
  assert.equal(detectIngestSilence([acct({ channel: "whatsapp", lastMessageAt: agoH(25) })], NOW).length, 1);
});

test("ingest_silence: thin-sample floors — no rhythm yet, or an account that is normally quiet", () => {
  // connected two days: no established rhythm, so "0 messages" means nothing
  assert.deepEqual(
    detectIngestSilence([acct({ trailingHours: 48, lastMessageAt: agoH(40) })], NOW),
    [],
  );
  // 2 messages/day: silence for 7h is this account's ordinary Tuesday
  assert.deepEqual(
    detectIngestSilence([acct({ trailingMessages: 14, lastMessageAt: agoH(40) })], NOW),
    [],
  );
  // exactly at the watch floor (5/day) it IS watched, at thin-evidence severity
  const marginal = detectIngestSilence([acct({ trailingMessages: 35, lastMessageAt: agoH(7) })], NOW);
  assert.equal(marginal.length, 1);
  assert.equal(marginal[0].severity, 1);
});

test("ingest_silence: three windows of silence on a busy account is an expired token → severity 3", () => {
  assert.equal(detectIngestSilence([acct({ lastMessageAt: agoH(19) })], NOW)[0].severity, 3);
});

test("ingest_silence: a needs_reconnect account is NOT double-reported, and a fresh connection is not yet due", () => {
  assert.deepEqual(
    detectIngestSilence([acct({ status: "needs_reconnect", lastMessageAt: agoH(40) })], NOW),
    [],
    "that state is already its own operator-visible incident; two names for one root cause is the scroll problem",
  );
  assert.deepEqual(
    detectIngestSilence([acct({ connectedAt: agoH(2), lastMessageAt: null })], NOW),
    [],
  );
});

test("ingest_silence: an account that has NEVER delivered a message is measured from connection", () => {
  const out = detectIngestSilence([acct({ lastMessageAt: null, connectedAt: agoH(30) })], NOW);
  assert.equal(out.length, 1);
  assert.equal(out[0].facts.last_message_at, null);
  assert.match(out[0].note, /NEVER delivered/);
});

test("ingest_silence: empty input is silence", () => {
  assert.deepEqual(detectIngestSilence([], NOW), []);
});

/* ════════════════════════ release_lag ════════════════════════ */

const contribution = (releaseAt: string, over: Record<string, unknown> = {}) => ({
  marketTable: "market_negos",
  marketRowId: "row-1",
  releaseAt,
  ...over,
});

test("SABOTAGE release_lag: stall the release worker → contractual breach alarms; a worker keeping up stays silent", () => {
  const out = detectReleaseLag(
    [contribution(agoH(4)), contribution(agoH(3), { marketRowId: "row-2" }), contribution(agoMin(45), { marketRowId: "row-3" })],
    NOW,
  );
  assert.equal(out.length, 1, "one incident per table — a stalled worker makes every row overdue at once");
  assert.equal(out[0].kind, "contractual");
  assert.equal(out[0].facts.overdue_rows, 3);
  assert.equal(out[0].facts.oldest_market_row_id, "row-1");
  assert.equal(out[0].severity, 3, "a whole embargo period late");
  assert.equal(out[0].pages, true);
  assert.match(out[0].note, /entitled/);

  // Healthy: everything still inside its embargo.
  assert.deepEqual(
    detectReleaseLag([contribution(new Date(NOW.getTime() + 3600_000).toISOString())], NOW),
    [],
  );
});

test("release_lag boundary: the 15m bucket + one cron tick is grace, not breach", () => {
  assert.equal(detectReleaseLag([contribution(agoMin(20))], NOW).length, 0, "exactly at grace is the machinery working");
  const out = detectReleaseLag([contribution(agoMin(21))], NOW);
  assert.equal(out.length, 1);
  assert.equal(out[0].severity, 2, "one minute past grace is a breach, but not yet a stopped worker");
});

test("release_lag: severity 3 by volume as well as by age", () => {
  const rows = Array.from({ length: TH.RELEASE_LAG_SEVERE_ROWS }, (_, i) =>
    contribution(agoMin(30), { marketRowId: `row-${i}` }),
  );
  const out = detectReleaseLag(rows, NOW);
  assert.equal(out[0].facts.overdue_rows, TH.RELEASE_LAG_SEVERE_ROWS);
  assert.equal(out[0].severity, 3);
  // one row fewer, same age → still only a 2
  assert.equal(detectReleaseLag(rows.slice(1), NOW)[0].severity, 2);
});

test("release_lag: separate tables are separate incidents, and released rows never manufacture a breach", () => {
  const out = detectReleaseLag(
    [
      contribution(agoH(4)),
      contribution(agoH(4), { marketTable: "market_fixtures", marketRowId: "f-1" }),
      contribution(agoH(9), { marketTable: "market_cargoes", marketRowId: "c-1", isReleased: true }),
    ],
    NOW,
  );
  assert.deepEqual(out.map((e) => e.subject).sort(), ["market_fixtures", "market_negos"]);
});

test("release_lag: empty input is silence", () => {
  assert.deepEqual(detectReleaseLag([], NOW), []);
});

/* ════════════ dedup identity: the cockpit-usability contract ════════════ */

test("incidentKey is stable across cycles — a worker silent all weekend is ONE incident, not 2,880 rows", () => {
  const cycles = [0, 1, 2].map((i) =>
    detectWorkerSilent(
      [silentRow({ lastFinishedAt: agoMin(200) })],
      new Date(NOW.getTime() + i * 60_000),
    )[0],
  );
  const keys = new Set(cycles.map((e) => e.incidentKey));
  assert.equal(keys.size, 1, "the observation time must never be part of the key");
  assert.equal([...keys][0], "worker_silent:extract");

  // ...and the observation time DOES move, so first_seen/last_seen are derivable
  assert.notEqual(cycles[0].observedAt, cycles[2].observedAt);

  const folded = foldIncidents(cycles);
  assert.equal(folded.length, 1);
  assert.equal(folded[0].count, 3);
  assert.equal(folded[0].firstSeen, cycles[0].observedAt);
  assert.equal(folded[0].lastSeen, cycles[2].observedAt);
});

test("foldIncidents: distinct subjects stay distinct; an escalation sticks; the note is the LATEST state", () => {
  const a = detectWorkerSilent([silentRow({ worker: "extract", lastFinishedAt: agoMin(31) })], NOW)[0];
  const b = detectWorkerSilent([silentRow({ worker: "release", lastFinishedAt: agoMin(31) })], NOW)[0];
  assert.equal(foldIncidents([a, b]).length, 2, "two dead workers are two incidents");

  const prior = foldIncidents([detectWorkerSilent([silentRow({ lastFinishedAt: agoMin(61) })], NOW)[0]]);
  assert.equal(prior[0].severity, 3);
  const later = detectWorkerSilent(
    [silentRow({ lastFinishedAt: agoMin(31) })],
    new Date(NOW.getTime() + 600_000),
  )[0];
  const merged = foldIncidents([later], prior);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].severity, 3, "an incident that reached 3 does not quietly de-escalate below the paging line");
  assert.equal(merged[0].count, 2);
  assert.equal(merged[0].note, later.note, "operators need the current state, not the first observation");
});

test("incidentKeyOf parses on the FIRST colon — subjects may contain colons, detector names may not", () => {
  const key = incidentKeyOf("release_lag", "market_negos:eu");
  assert.equal(key, "release_lag:market_negos:eu");
  const [detector, ...rest] = key.split(":");
  assert.equal(detector, "release_lag");
  assert.equal(rest.join(":"), "market_negos:eu");
});

test("every emitted event carries a well-formed identity and an honest paging flag", () => {
  const events: OpsEvent[] = [
    ...detectWorkerSilent([silentRow({ lastFinishedAt: agoMin(31) })], NOW),
    ...detectWorkerDry([{ worker: "extract", runs: [run(0), run(0)], queueDepth: 5 }], NOW),
    ...detectExtractionFailureSpike([win({ windowHits: 24, windowTotal: 30, baselineHits: 3, baselineTotal: 200 })], NOW),
    ...detectQuarantineSpike([win({ windowHits: 3, windowTotal: 20, baselineHits: 0, baselineTotal: 0 })], NOW),
    ...detectIngestSilence([acct({ lastMessageAt: agoH(7) })], NOW),
    ...detectReleaseLag([contribution(agoH(4))], NOW),
  ];
  assert.equal(events.length, 6, "all six implemented detectors fire on their broken state");
  for (const e of events) {
    assert.ok(OPS_DETECTORS.includes(e.detector), `${e.detector} must be in OPS_DETECTORS`);
    assert.equal(e.incidentKey, `${e.detector}:${e.subject}`);
    assert.ok(e.subject.length > 0, "an incident with no subject cannot be folded");
    assert.ok(e.severity >= 1 && e.severity <= 3);
    assert.equal(e.pages, PAGING_DETECTORS.has(e.detector) && e.severity >= TH.OPS_PAGE_MIN_SEVERITY);
    assert.ok(e.note.length > 40, "the note must explain WHY, not restate the title");
    assert.equal(e.observedAt, NOW.toISOString());
  }
});

/* ════════════════════ thresholds are pinned ════════════════════ */

test("thresholds: pinned — changing one of these is a decision, not a refactor", () => {
  assert.equal(TH.WORKER_SILENT_INTERVAL_MULTIPLE, 2);
  assert.equal(TH.WORKER_SILENT_ESCALATE_MULTIPLE, 4);
  assert.equal(TH.WORKER_DRY_MIN_QUEUE, 1);
  assert.equal(TH.WORKER_DRY_CONSECUTIVE_RUNS, 2);
  assert.equal(TH.WORKER_DRY_ESCALATE_RUNS, 4);
  assert.equal(TH.EXTRACTION_SPIKE_MIN_SAMPLE, 10);
  assert.equal(TH.EXTRACTION_SPIKE_MIN_BASELINE_SAMPLE, 30);
  assert.equal(TH.EXTRACTION_SPIKE_MIN_RATIO, 2.0);
  assert.equal(TH.EXTRACTION_SPIKE_MIN_ABSOLUTE_DELTA, 0.10);
  assert.equal(TH.EXTRACTION_SPIKE_NO_BASELINE_RATE, 0.50);
  assert.equal(TH.EXTRACTION_SPIKE_NO_BASELINE_HITS, 5);
  assert.equal(TH.EXTRACTION_SPIKE_STRONG_SAMPLE, 30);
  assert.equal(TH.EXTRACTION_SPIKE_SEVERE_RATE, 0.50);
  assert.equal(TH.QUARANTINE_SPIKE_MIN_SAMPLE, 10);
  assert.equal(TH.QUARANTINE_SPIKE_MIN_BASELINE_SAMPLE, 30);
  assert.equal(TH.QUARANTINE_SPIKE_MIN_RATIO, 1.5);
  assert.equal(TH.QUARANTINE_SPIKE_MIN_ABSOLUTE_DELTA, 0.03);
  assert.equal(TH.QUARANTINE_NO_BASELINE_RATE, 0.05);
  assert.equal(TH.QUARANTINE_NO_BASELINE_HITS, 3);
  assert.equal(TH.QUARANTINE_SEVERE_RATE, 0.25);
  assert.equal(TH.QUARANTINE_MIN_SEVERITY, 2);
  assert.deepEqual(TH.INGEST_SILENCE_HOURS_BY_CHANNEL, { email: 6, whatsapp: 24, telegram: 24 });
  assert.equal(TH.INGEST_SILENCE_DEFAULT_HOURS, 12);
  assert.equal(TH.INGEST_SILENCE_MIN_BASELINE_HOURS, 72);
  assert.equal(TH.INGEST_SILENCE_MIN_BASELINE_PER_DAY, 5);
  assert.equal(TH.INGEST_SILENCE_MARGINAL_PER_DAY, 10);
  assert.equal(TH.INGEST_SILENCE_ESCALATE_MULTIPLE, 3);
  assert.equal(TH.RELEASE_LAG_GRACE_MINUTES, 20);
  assert.equal(TH.RELEASE_LAG_SEVERE_MINUTES, 180);
  assert.equal(TH.RELEASE_LAG_SEVERE_ROWS, 100);
  assert.equal(TH.OPS_PAGE_MIN_SEVERITY, 2);
  assert.equal(TH.RECEIPTS_FLOWING_WINDOW_HOURS, 48);
  assert.equal(TH.PARTITION_RUNWAY_MIN_DAYS, 120);
  assert.equal(TH.PARTITION_RUNWAY_SEVERE_DAYS, 30);
});

test("OPS_DETECTORS names all ten of X11.4 plus X12.6's copilot_degraded and X22.3's key_grant_lost, so an unbuilt detector is visible rather than missing", () => {
  assert.deepEqual([...OPS_DETECTORS], [
    "worker_silent", "worker_dry",
    // X38 R8: a pooled lane reporting observed_concurrency < 2 WITH output —
    // tab-only (sev 1, thin evidence): the doctrine's own anomaly, named.
    "pool_concurrency",
    "extraction_failure_spike", "quarantine_spike",
    "ingest_silence", "release_lag", "auth_anomaly", "outreach_anomaly",
    "canary_red", "flow_stall",
    // X12.6: the copilot's memory-only-fallback rate spike. Tab-only — NOT in
    // the X11.4 paging set, deliberately: desks still get named memory-only
    // answers, so this is a reliability signal, not a desk-facing outage.
    "copilot_degraded",
    // X22.3: a depended-on vendor key unset or failing its free health probe.
    "key_grant_lost",
    // X42.22: own-pool identity completeness below target — tab-only
    // (data quality, not a desk-facing outage).
    "pool_identity",
    // X42.24(b): the live-lane SLA — oldest unextracted live inbound past
    // 1 h. Tab-only: the desk's answer path is unaffected.
    "live_extract_lag",
    // X42.25(b): the mining→extraction deadlock, loud — hundreds held plus
    // consecutive claimed-≈0 runs.
    "extract_starved_by_mining",
    // X52.1: sends > 0 with message_receipts at 0 over 48 h — the empty-table
    // class that sat silent for nineteen days. Tab-only, not the paging set.
    "receipts_flowing",
    // X52.5: the monthly partition series ends < 120 days out — the
    // verify-applied runway warning on a clock. Tab-only: it fires months
    // before the cliff; the fix is one migration at human pace.
    "partition_runway",
  ]);
  assert.deepEqual([...PAGING_DETECTORS].sort(), ["canary_red", "quarantine_spike", "release_lag", "worker_silent"]);
});

/* ═══════════════════════ auth_anomaly ═══════════════════════ */

import {
  detectAuthAnomaly,
  detectOutreachAnomaly,
  detectCanaryRed,
  detectFlowStall,
  type FlowStallInput,
} from "../lib/ops/detect";

const rejection = (route: string, hAgo: number): { route: string; at: string; hint: string | null } =>
  ({ route, at: agoH(hAgo), hint: "bad x-ingest-secret" });

test("SABOTAGE auth_anomaly: hammer a secret-gated route → SECURITY incident names the route; background rejections → silence", () => {
  // 60 rejections in 24h = 2.5/h against a zero baseline (a first hammering)
  const hammered = Array.from({ length: 60 }, (_, i) => rejection("/api/ingest/unipile", i * 0.4));
  const fired = detectAuthAnomaly(hammered, NOW);
  assert.equal(fired.length, 1);
  assert.equal(fired[0].detector, "auth_anomaly");
  assert.equal(fired[0].kind, "security");
  assert.equal(fired[0].subject, "/api/ingest/unipile");
  assert.equal(fired[0].severity, 2);
  // a real hammer: ≥20/h over the window is unambiguous (500 in 24h)
  const flood = Array.from({ length: 500 }, (_, i) => rejection("/api/ingest/unipile", i * 0.04));
  assert.equal(detectAuthAnomaly(flood, NOW)[0].severity, 3);
  // background: a few fat-finger rejections over days
  const quiet = [rejection("/api/ingest/unipile", 2), rejection("/api/ingest/unipile", 50), rejection("/api/ingest/unipile", 100)];
  assert.equal(detectAuthAnomaly(quiet, NOW).length, 0);
  // zero rows: healthy, nothing fires
  assert.equal(detectAuthAnomaly([], NOW).length, 0);
});

/* ═══════════════════════ outreach_anomaly ═══════════════════════ */

test("SABOTAGE outreach_anomaly: a desk's block rate spikes → named per desk; other desks unaffected", () => {
  const mk = (tenantId: string, windowHits: number, windowTotal: number, baselineHits: number, baselineTotal: number): RateWindow => ({
    tenantId, windowHits, windowTotal, baselineHits, baselineTotal, windowHours: 24, baselineHours: 24 * 7,
  });
  const fired = detectOutreachAnomaly([
    mk("desk-bad", 12, 20, 2, 40),   // 60% vs 5% — pushing against the guardrails
    mk("desk-good", 1, 20, 2, 40),   // 5% vs 5% — unchanged
  ], NOW);
  assert.equal(fired.length, 1);
  assert.equal(fired[0].subject, "desk-bad");
  assert.equal(fired[0].kind, "security");
  assert.match(fired[0].note, /guardrails HELD/);
});

/* ═══════════════════════ canary_red ═══════════════════════ */

test("SABOTAGE canary_red: a canary task regresses → alarm pages; pass-after-pass → silence; N regressions together → sev 3", () => {
  const runs = (task: string, results: [boolean, boolean]) => results.map((passed, i) => ({
    task, passed, ran_at: new Date(NOW.getTime() - (i + 1) * 3600_000).toISOString(), model_id: "m",
  })).reverse(); // newest first
  const fired = detectCanaryRed([
    ...runs("extraction", [false, true]),  // latest false after true — REGRESSED
    ...runs("triage", [true, true]),       // stable
  ], NOW);
  assert.equal(fired.length, 1);
  assert.equal(fired[0].detector, "canary_red");
  assert.equal(fired[0].severity, 2);
  assert.equal(fired[0].pages, true, "canary_red is in the paging set at sev ≥ 2");
  assert.match(fired[0].title, /extraction/);
  // several tasks regressing together is a platform event
  const wide = detectCanaryRed([
    ...runs("a", [false, true]), ...runs("b", [false, true]),
  ], NOW);
  assert.equal(wide[0].severity, 3);
  // a task with ONE run has no regression story
  assert.equal(detectCanaryRed([{ task: "new", passed: false, ran_at: NOW.toISOString(), model_id: "m" }], NOW).length, 0);
});

/* ═══════════════════════ flow_stall ═══════════════════════ */

const stallRow = (over: Partial<FlowStallInput> = {}): FlowStallInput => ({
  tenantId: "t1",
  stagesReached: 2,
  totalStages: 8,
  lastProgressAt: new Date(NOW.getTime() - 9 * 86_400_000).toISOString(),
  tenantCreatedAt: new Date(NOW.getTime() - 20 * 86_400_000).toISOString(),
  ...over,
});

test("SABOTAGE flow_stall: no progress in N days → alarm; progressing tenant → silence; complete funnel → silence; signed-up-and-vanished measured from creation", () => {
  const fired = detectFlowStall([stallRow()], NOW);
  assert.equal(fired.length, 1);
  assert.match(fired[0].title, /stalled at stage 3 of 8/);
  assert.equal(fired[0].severity, 2);
  // severe: 10+ days
  assert.equal(detectFlowStall([stallRow({ lastProgressAt: new Date(NOW.getTime() - 12 * 86_400_000).toISOString() })], NOW)[0].severity, 3);
  // progressing yesterday
  assert.equal(detectFlowStall([stallRow({ lastProgressAt: new Date(NOW.getTime() - 86_400_000).toISOString() })], NOW).length, 0);
  // complete funnel never alarms — 8/8 with the newest stamp frozen is DONE, not stalled (the off-by-one class)
  assert.equal(detectFlowStall([stallRow({ stagesReached: 8, lastProgressAt: new Date(NOW.getTime() - 30 * 86_400_000).toISOString() })], NOW).length, 0);
  // nothing past signup: measured from creation, staged as "stuck before stage 2"
  const vanished = detectFlowStall([stallRow({ stagesReached: 1, lastProgressAt: null })], NOW);
  assert.equal(vanished.length, 1);
  assert.match(vanished[0].title, /stalled at stage 2 of 8/);
  assert.match(vanished[0].note, /no activation stage has EVER completed/);
});
