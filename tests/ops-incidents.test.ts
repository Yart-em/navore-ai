/**
 * X11.3 tab 5 / X11.4 — `ops_incidents` and `/api/ops/anomalies`.
 *
 * Three kinds of test, each for a reason:
 *
 *  - PURE tests over `foldIncidents`, asserting the properties auto-resolve is
 *    built on. Auto-resolve is "in the fold and not fired this cycle", so if the
 *    fold stops carrying an unobserved prior incident forward, the route stops
 *    being able to tell "cleared" from "never existed" — and would resolve
 *    nothing, forever, silently.
 *
 *  - REAL EXECUTION of the route's refusal paths. The gate is the one part of
 *    this file that can be exercised without a database: an unauthenticated
 *    request must come back 401 and must NOT come back 500, because a 500 here
 *    means something touched Supabase before the gate ran (`supabaseAdmin()`
 *    throws without env, so a premature query is visible as the wrong status).
 *
 *  - TEXT assertions over the migration and the route, the idiom
 *    `tests/ops-auth.test.ts` and `tests/updates-route.test.ts` establish: the
 *    alternative is a live Postgres and an injectable route, and a rule that is
 *    only checked when someone remembers to spin one up is not checked. Each one
 *    below names the outage it prevents, not the string it matches.
 *
 * The cron-registry test is neither text theatre nor a tautology: it derives the
 * interval from `vercel.json`'s cron expression with an INDEPENDENT
 * implementation and requires the route's number to agree. Two derivations
 * agreeing is a real check; the route reading `vercel.json` at runtime would not
 * be, because the failure mode there — an empty registry — is a fleet that can
 * never alarm and therefore reads as healthy.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { foldIncidents, OPS_DETECTORS, incidentKeyOf, type OpsEvent, type OpsIncident } from "../lib/ops/detect";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

const migration = () => {
  const dir = join(ROOT, "supabase/migrations");
  const f = readdirSync(dir).find((x) => x.startsWith("0048"));
  assert.ok(f, "no 0048 migration — ops_incidents is the anomalies tab's entire state");
  return readFileSync(join(dir, f!), "utf8");
};
const routeSrc = () => read("app/api/ops/anomalies/route.ts");

/** Executable SQL only, so prose in a comment cannot satisfy (or break) a rule. */
const sqlOnly = (sql: string) =>
  sql.replace(/\/\*[\s\S]*?\*\//g, " ").split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

// ═══════════════════════════ the table ═══════════════════════════

test("ops_incidents is service-role only: RLS on, all grants revoked, and no policy at all", () => {
  const sql = migration();
  assert.match(sql, /create table if not exists ops_incidents/);
  assert.match(sql, /alter table ops_incidents enable row level security/);
  // Its rows are a cross-tenant fault map: subject carries tenant and account
  // ids, facts carries per-desk failure rates, note says which desk is under an
  // injection campaign. `revoke all` and not just DML — 0026's lesson is that
  // RLS scopes ROWS while grants scope COLUMNS, and PostgREST is a parallel door
  // onto every table in `public`.
  assert.match(sql, /revoke all on ops_incidents from anon, authenticated/);
  assert.doesNotMatch(
    sqlOnly(sql), /create policy \w+ on ops_incidents/,
    "a select policy here opens every tenant's fault data to every tenant JWT — a policy cannot tell an " +
    "operator from a broker, which is why the operator gate runs on the service role instead",
  );
});

test("the dedup key IS the primary key — there is no surrogate id to insert past", () => {
  const sql = sqlOnly(migration());
  assert.match(
    sql, /incident_key text primary key/,
    "a surrogate id with a unique index would permit an INSERT that never names the conflict target, and " +
    "the first one written turns a worker dead over a weekend back into 2,880 rows",
  );
  assert.doesNotMatch(sql, /^\s*id\s+(uuid|bigint)/m);
});

test("every column X11.3 tab 5 names exists, with the two the SOW sketch omits", () => {
  const sql = sqlOnly(migration());
  for (const col of [
    "detector", "subject", "incident_key", "severity", "first_seen", "last_seen",
    "count", "facts", "acked_by", "acked_at", "resolved_at",
  ]) {
    assert.match(sql, new RegExp(`\\b${col}\\s`), `ops_incidents is missing \`${col}\` (X11.3 tab 5)`);
  }
  // `kind` and `pages` are additive: without them the tab cannot sort a security
  // event above a queue-depth blip, and cannot say which incidents qualified for
  // a page at the time they fired rather than under today's thresholds.
  assert.match(sql, /\bkind\s+text/);
  assert.match(sql, /\bpages\s+boolean/);
});

test("the invariants are inline CHECKs, never `alter table … add constraint`", () => {
  const sql = sqlOnly(migration());
  // `add constraint` has no `if not exists` in Postgres. 0039 shipped two
  // unguarded ones and the re-run rolled back eight later migrations inside the
  // single-transaction apply file — including the terms-version gate, whose
  // absence silently empties the market plane.
  assert.doesNotMatch(sql, /alter\s+table\s+ops_incidents\s+add\s+constraint/i);
  assert.match(sql, /constraint ops_incidents_severity_ck\s+check \(severity between 1 and 3\)/);
  assert.match(sql, /constraint ops_incidents_window_ck\s+check \(last_seen >= first_seen\)/);
  // An ack with no acker reads to the tab as "someone has this" while naming
  // nobody — the shape that lets an incident sit untouched for a week.
  assert.match(sql, /constraint ops_incidents_ack_ck\s+check \(\(acked_by is null\) = \(acked_at is null\)\)/);
});

test("the open-incident index is partial, so a long-lived record does not slow the live tab", () => {
  // Resolved rows are never deleted — they are the record of what broke and
  // when — so the table grows forever and the open set must not pay for it.
  assert.match(
    sqlOnly(migration()),
    /create index if not exists ops_incidents_open_idx[\s\S]*?where resolved_at is null/,
  );
});

test("0048 is re-runnable: every DDL statement is guarded", () => {
  // The generic lint in tests/migrations.test.ts covers create table/index; this
  // one states it for THIS file, because the apply file is one transaction and
  // an unguarded statement here takes every later migration with it.
  const sql = sqlOnly(migration());
  for (const m of sql.matchAll(/create\s+(unique\s+)?(table|index)\s+(?!if\s+not\s+exists)/gi)) {
    assert.fail(`non-idempotent DDL in 0048: ${m[0]}`);
  }
});

// ═══════════════════ the fold, which auto-resolve rides on ═══════════════════

const NOW = "2026-07-27T12:00:00.000Z";
const LATER = "2026-07-27T13:00:00.000Z";

const event = (over: Partial<OpsEvent> = {}): OpsEvent => ({
  detector: "worker_silent",
  subject: "extract",
  incidentKey: incidentKeyOf("worker_silent", "extract"),
  kind: "operational",
  severity: 2,
  pages: true,
  title: "Worker extract silent",
  note: "n/a",
  observedAt: NOW,
  facts: {},
  sourceRefs: {},
  ...over,
});

const priorIncident = (over: Partial<OpsIncident> = {}): OpsIncident => ({
  incidentKey: incidentKeyOf("worker_silent", "extract"),
  detector: "worker_silent",
  subject: "extract",
  kind: "operational",
  severity: 2,
  pages: true,
  title: "Worker extract silent",
  note: "n/a",
  facts: {},
  sourceRefs: {},
  firstSeen: NOW,
  lastSeen: NOW,
  count: 4,
  ...over,
});

test("AUTO-RESOLVE PREMISE: a prior incident that does not fire again survives the fold, unchanged", () => {
  // This is the property the route's auto-resolve is computed from — "in the
  // fold, not in firedKeys". If the fold ever dropped unobserved priors, the
  // route could no longer distinguish "cleared" from "never existed" and would
  // resolve nothing, forever, without a single test going red anywhere else.
  const folded = foldIncidents([], [priorIncident()]);
  assert.equal(folded.length, 1);
  assert.equal(folded[0].count, 4, "an unobserved cycle must not increment the count");
  assert.equal(folded[0].firstSeen, NOW);
});

test("a still-firing incident folds into the SAME row: one condition, one row, a growing count", () => {
  const folded = foldIncidents([event({ observedAt: LATER })], [priorIncident()]);
  assert.equal(folded.length, 1, "a persisting condition must never become a second row");
  assert.equal(folded[0].count, 5);
  assert.equal(folded[0].firstSeen, NOW, "'how long has this been true' is the first question anyone asks");
  assert.equal(folded[0].lastSeen, LATER);
});

test("a re-fired incident after a resolve comes back with count 1 — because prior holds only OPEN rows", () => {
  // The route reads `resolved_at is null` into `prior`, so a previously-resolved
  // condition reaches the fold with no history and is upserted as fresh: new
  // first_seen, count 1, ack cleared. That is the correct reading of a
  // recurrence, and it is why the route's "fresh" upsert nulls acked_by/acked_at
  // explicitly — a flapping fault that inherited its last acknowledgement would
  // never be seen again.
  const folded = foldIncidents([event({ observedAt: LATER })], []);
  assert.equal(folded[0].count, 1);
  assert.equal(folded[0].firstSeen, LATER);
});

test("severity is the maximum ever seen: an escalation does not quietly de-escalate below the paging line", () => {
  const folded = foldIncidents([event({ severity: 2 })], [priorIncident({ severity: 3 })]);
  assert.equal(folded[0].severity, 3);
});

// ═══════════════════════ the cron registry ═══════════════════════

/**
 * The cron expression's meaning, derived independently of the route.
 * Deliberately trivial to review: a day-of-month field pins it monthly, a
 * day-of-week field weekly, an hour field daily, and otherwise the minute list
 * divides the hour.
 */
function intervalOf(cron: string): number {
  const f = cron.trim().split(/\s+/);
  assert.equal(f.length, 5, `not a 5-field cron: ${cron}`);
  const [minute, hour, dom, , dow] = f;
  if (dom !== "*") return 43200;   // monthly ≈ 30d
  if (dow !== "*") return 10080;   // weekly
  if (hour.startsWith("*/")) return 60 * Number(hour.slice(2)); // every N hours (news-refresh twice daily)
  if (hour !== "*") return 1440;   // daily
  if (minute === "*") return 1;    // every minute (email-sync, X42.29 — the live lane)
  if (minute.startsWith("*/")) return Number(minute.slice(2)); // every N minutes (ais-stream, X42.34ii)
  return Math.round(60 / minute.split(",").length);
}

interface Reg { worker: string; cron: string; minutes: number; queue: string }

function registry(): Reg[] {
  const out: Reg[] = [];
  for (const m of routeSrc().matchAll(
    /\{\s*worker:\s*"([^"]+)",\s*cron:\s*"([^"]+)",\s*intervalMinutes:\s*(\d+),\s*queue:\s*(null|"[a-z_]+")\s*\}/g,
  )) {
    out.push({ worker: m[1], cron: m[2], minutes: Number(m[3]), queue: m[4] });
  }
  assert.ok(out.length > 0, "the route's WORKERS registry did not parse — an empty registry is a fleet that cannot alarm");
  return out;
}

function vercelCrons(): { worker: string; cron: string }[] {
  const cfg = JSON.parse(read("vercel.json")) as { crons: { path: string; schedule: string }[] };
  return cfg.crons.map((c) => ({ worker: c.path.replace("/api/workers/", ""), cron: c.schedule }));
}

test("the worker registry is exactly vercel.json's cron list — no worker is watched by nobody", () => {
  const reg = registry();
  const crons = vercelCrons();
  // A worker added to vercel.json and not here has NO worker_silent alarm, and a
  // missing alarm is invisible everywhere: the tab simply never mentions it.
  assert.deepEqual(
    reg.map((r) => r.worker).sort(),
    crons.map((c) => c.worker).sort(),
    "the route's WORKERS registry and vercel.json's crons have diverged",
  );
  const byWorker = new Map(crons.map((c) => [c.worker, c.cron]));
  for (const r of reg) {
    assert.equal(r.cron, byWorker.get(r.worker), `${r.worker}: registry cron differs from vercel.json`);
  }
});

test("every registered interval is what its cron expression actually means", () => {
  for (const r of registry()) {
    assert.equal(
      r.minutes, intervalOf(r.cron),
      `${r.worker}: intervalMinutes=${r.minutes} but "${r.cron}" means ${intervalOf(r.cron)}. ` +
      `worker_silent fires at 2× this number — too large and a dead cron is never reported, ` +
      `too small and the tab fills with healthy workers`,
    );
  }
});

test("every registered worker actually writes a heartbeat", () => {
  // A registry entry for a worker that never calls withHeartbeat is a PERMANENT
  // worker_silent incident that no fix can clear — the fastest way to teach an
  // operator to ignore the tab.
  const dir = join(ROOT, "app/api/workers");
  const wrapped = new Set<string>();
  for (const entry of readdirSync(dir)) {
    const file = join(dir, entry, "route.ts");
    let src: string;
    try { src = readFileSync(file, "utf8"); } catch { continue; }
    for (const m of src.matchAll(/withHeartbeat\(\s*"([^"]+)"/g)) wrapped.add(m[1]);
  }
  for (const r of registry()) {
    assert.ok(wrapped.has(r.worker), `${r.worker} is in the registry but no route wraps it in withHeartbeat`);
  }
});

// ═══════════════════════ the route's invariants ═══════════════════════

test("the operator gate runs before anything else, and the ops:view entry before the first query", () => {
  const src = routeSrc();
  for (const handler of ["GET", "POST"]) {
    const body = src.slice(src.indexOf(`export async function ${handler}(`));
    const gate = body.indexOf("authenticateOperator(");
    const log = body.indexOf("logOpsView(");
    const query = body.indexOf("db.from(");
    assert.ok(gate >= 0 && log >= 0, `${handler} does not use the X11.1 helpers`);
    assert.ok(gate < log, `${handler}: the service-role client is used before the allowlist check`);
    assert.ok(
      log < query || query < 0,
      `${handler}: a data query precedes the ops:view append. Nothing is disclosed before the query, so a ` +
      `failed append can still be answered by disclosing nothing — X11.1: operator access is not exempt ` +
      `from the ledger`,
    );
  }
});

test("AUTO-RESOLVE IS GATED ON HAVING LOOKED", () => {
  const src = routeSrc();
  // The one line that decides whether the cockpit can lie. Resolving on "no
  // event fired" alone marks every dead worker healthy the moment worker_runs
  // becomes unreadable — green during exactly the outage it exists for.
  assert.match(
    src,
    /folded\.filter\(\(i\) => !firedKeys\.has\(i\.incidentKey\) && determined\.has\(i\.detector\)\)/,
    "auto-resolve must require the detector to have run on real inputs, not merely to have produced no events",
  );
  assert.match(src, /\.update\(\{ resolved_at: nowIso, updated_at: nowIso \}\)/);
});

test("folding is `foldIncidents`, not a second implementation in this route or in SQL", () => {
  const src = routeSrc();
  assert.match(src, /foldIncidents\(events, prior\)/);
  // A SQL upsert that recomputes first_seen/count with least()/greatest() is a
  // second, untested copy of the dedup rule — and the copy that drifts is the
  // one nobody can run in a unit test.
  assert.doesNotMatch(sqlOnly(migration()), /greatest\s*\(|least\s*\(/i);
});

test("a still-firing incident keeps its acknowledgement; a re-opened one loses it", () => {
  const src = routeSrc();
  const continuing = /upsert\(continuing\.map\(\(i\) => toRow\(i, nowIso\)\)/.test(src);
  assert.ok(continuing, "the continuing upsert must not carry the ack columns — PostgREST would overwrite them with null");
  assert.match(
    src, /fresh\.map\(\(i\) => \(\{ \.\.\.toRow\(i, nowIso\), acked_by: null, acked_at: null, resolved_at: null \}\)\)/,
    "a recurrence that inherited its last acknowledgement is a fault nobody is ever shown again",
  );
});

test("the P&C exclusion is joined into the counting paths, and a failure to resolve it is fatal", () => {
  const src = routeSrc();
  assert.match(src, /privateDenylist/, "the exclusion must be lib/ops/auth.ts's, so this route and the tenants view cannot drift");
  // The embargo count: a market row whose contributions are all excluded is dark
  // by a desk's own P&C claim, not by our breach. Counting it reports a
  // permanent unfixable breach AND discloses the claim.
  assert.match(src, /\.is\("excluded_at", null\)/);
  // The contribution's own source id, still checked directly — the round→
  // negotiation resolution is an ADDITION to this, not a replacement for it.
  assert.match(src, /const sourceId = String\(c\.source_id\)\.toLowerCase\(\);/);
  assert.match(src, /denylist\.has\(sourceId\)/);
  // The rate counts: messages behind privately-flagged evidence leave both the
  // numerator and the denominator.
  assert.match(src, /excludedMessageIds/);
  /*
   * Asserted as the BEHAVIOUR, not as an error string.
   *
   * This used to pin the literal `throw new Error(\`P&C evidence: ` and so went
   * red when the query moved to `fetchAllPrivate`, which throws on any failed
   * page — a strictly stronger guarantee than the one it replaced. The rule is
   * that a failure to resolve the exclusion is FATAL and that the scan is not
   * capped; how the throw is spelled is not the rule.
   */
  // Anchored FORWARD from the start of the block. Searching the whole file for
  // the closing anchor found an earlier `chunksOf` at the pending-incident
  // loop, which made this slice empty — and an empty string satisfies a
  // "does not contain .limit(" assertion silently. A slice used as evidence
  // has to be proven non-empty.
  const scanStart = src.indexOf("const excludedMessageIds");
  assert.ok(scanStart > 0, "could not locate the P&C evidence scan");
  const scan = src.slice(scanStart, src.indexOf("for (const chunk of chunksOf", scanStart));
  assert.ok(scan.length > 100, "the P&C evidence scan slice is empty — this test is not reading the code");
  assert.match(scan, /fetchAllComplete</,
    "the private-evidence scan must page to exhaustion — a `.limit()` here is truncated by " +
    "PostgREST at db-max-rows before any saturation guard can see it, so the denylist comes " +
    "back short while the route reports that it filtered");
  // `.limit(limit)` is the keyset PAGE SIZE handed down by the pager; a cap is
  // a constant. The distinction had to be drawn when the keyset rewrite turned
  // the old blanket check red on correct code.
  const scanCode = scan.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  assert.ok(
    !/\.limit\((?!limit\))/.test(scanCode),
    "a capped exclusion scan silently truncates; the pager walks it instead",
  );
  assert.match(scanCode, /\.gt\("id", after\)/, "keyset, not offset — see the concurrent-write test in ops-auth");
});

test("no content column is ever selected", () => {
  const src = routeSrc();
  // X11.1: metadata and identifiers. `provider_account_id` is a live handle into
  // the desk's mailbox, `identity` is the desk's own addresses, `raw_ref` points
  // at the verbatim message body, `payload` is the extracted evidence.
  for (const forbidden of ["provider_account_id", "identity", "raw_ref", "tool_call", "content"]) {
    const selects = [...src.matchAll(/\.select\(\s*"([^"]*)"/g)].map((m) => m[1]);
    for (const sel of selects) {
      assert.ok(
        !sel.split(/\s*,\s*/).includes(forbidden),
        `a query selects \`${forbidden}\` — the cockpit gets status, not reach`,
      );
    }
  }
});

test("silence is reported as silence: unwired and undetermined detectors are first-class output", () => {
  const src = routeSrc();
  assert.match(src, /not_implemented: unwired/,
    "the four X11.4 detectors with no inputs must be named — an unwired detector looks exactly like one that found nothing");
  assert.match(src, /undetermined,/);
  // `caveats` is separate from `undetermined` on purpose: only the latter gates
  // auto-resolve, so permanent coverage notes must not live in it — a list an
  // operator reads as "something is wrong right now" stops meaning that the day
  // it always has entries.
  assert.match(src, /caveats,/);
  assert.match(src, /An empty incidents list means NO DETECTOR FIRED/);
  // The unwired set is derived from OPS_DETECTORS rather than hardcoded, so a
  // detector added to that list without inputs surfaces itself.
  assert.match(src, /OPS_DETECTORS\.filter\(\(d\) => !WIRED_DETECTORS\.includes\(d\)\)/);
  const wired = /const WIRED_DETECTORS[\s\S]*?\];/.exec(src)?.[0] ?? "";
  const unwired = OPS_DETECTORS.filter((d) => !wired.includes(`"${d}"`));
  assert.deepEqual(
    unwired.sort(), [],
    "every X11.4 detector is wired as of 2026-07-29 — the list must not silently shrink back (the cockpit doctrine: a detector nobody wired looks exactly like one that found nothing)",
  );
});

test("an unknown queue depth is null, never 0", () => {
  const src = routeSrc();
  // 0 means "the queue is empty and this worker is idle for a good reason";
  // worker_dry skips it. Using 0 for "we did not count" hands every worker
  // without a countable queue a permanent, invisible exemption.
  assert.match(src, /queueDepths\.extract = null/);
  assert.match(src, /queueDepths\.release = null/);
  assert.match(src, /if \(typeof depth !== "number"\) \{ anyUnknown = true; continue; \}/);
});

// ═══════════════════════ real execution: the refusal paths ═══════════════════════

test("an unauthenticated request is refused 401 — and not 500, which would mean a query ran first", async () => {
  // The env is present but the request carries no bearer token, so the only
  // correct answer is 401. A 500 would mean something reached `supabaseAdmin()`
  // (which throws without a service key) before the gate returned — i.e. the
  // service-role client was constructed outside the allowlist branch.
  process.env.SUPABASE_URL ??= "https://example.supabase.co";
  process.env.SUPABASE_ANON_KEY ??= "anon-test-key";
  process.env.SUPABASE_SERVICE_ROLE_KEY ??= "service-test-key";

  const { NextRequest } = await import("next/server");
  const route = await import("../app/api/ops/anomalies/route");

  const get = await route.GET(new NextRequest("http://localhost/api/ops/anomalies"));
  assert.equal(get.status, 401, "GET served an unauthenticated caller with something other than a refusal");

  const post = await route.POST(new NextRequest("http://localhost/api/ops/anomalies", {
    method: "POST",
    body: JSON.stringify({ incident_key: "worker_silent:extract", action: "ack" }),
  }));
  assert.equal(post.status, 401, "POST accepted a mutation without the operator gate");
});

test("a P&C-flagged NEGOTIATION excludes its rounds from the embargo count", () => {
  /*
   * The exclusion was a no-op for the one market table whose embargo rung is
   * shortest.
   *
   * `privateDenylist` holds thread ids and the `linked_refs` keys — including
   * `negotiation_id`. But for `source_table = "negotiation_rounds"` the
   * contribution's `source_id` is a ROUND id, and a round id is never in that
   * set, so `denylist.has(source_id)` was ALWAYS false for negotiations. Every
   * P&C-flagged negotiation was counted as a live overdue contribution — a
   * breach we can never fix, because the row is dark by the desk's own claim,
   * and reporting it discloses that the claim exists.
   *
   * `lib/market/release.ts` resolves this by joining rounds to
   * `negotiations.private`: privacy lives on the negotiation, never on the
   * round, so a check that stops at the round asks about the wrong row.
   */
  const src = routeSrc();
  const block = src.slice(src.indexOf("const live = new Set<string>()"));
  assert.match(
    block, /from\("negotiation_rounds"\)\s*\.select\("id, negotiation_id"\)/,
    "round ids must be resolved to their negotiation before the denylist is consulted",
  );
  assert.match(
    block, /denylist\.has\(String\(parent\)\.toLowerCase\(\)\)/,
    "the PARENT negotiation id is the one the denylist can actually match",
  );
  // Fail closed, exactly as the release worker's privacyCheckFailed does.
  assert.match(
    block, /source_table === "negotiation_rounds" && !parent/,
    "an unresolvable round must be treated as private, not as live",
  );
  assert.match(block, /throw new Error\(`P&C round resolution/, "a failed resolution must abort, not degrade");
});

test("the prior-incident read is paged, so a long-lived incident keeps its history and its ack", () => {
  /*
   * `.limit(INCIDENTS_MAX)` made the route's own reasoning true only up to 500
   * open incidents. Past that, a live incident was absent from `prior`, so the
   * fold treated it as brand new: `first_seen` reset to now, `count` reset to
   * 1, and — because fresh rows upsert with `acked_by: null` — the operator's
   * acknowledgement was DISCARDED, which also re-armed paging for something a
   * human had already picked up.
   *
   * The route already aborts the whole cycle when this read FAILS, for exactly
   * the reason stated in its comment. A truncated read did the same damage and
   * said nothing, which is the worse of the two.
   */
  const src = routeSrc();
  const block = src.slice(src.indexOf("Prior OPEN incidents"), src.indexOf("const priorKeys"));
  assert.ok(block.length > 100, "could not locate the prior-incident read");
  assert.match(block, /fetchAllComplete</, "the prior read must page to exhaustion");
  assert.match(block, /\.gt\("incident_key", after\)/, "keyset, not offset");
  // Comments stripped: the first version of this matched the comment that
  // EXPLAINS the rule (`.limit(INCIDENTS_MAX)` appears there by name), which is
  // the same false red the SignIn focus-ring test hit. A test that fails on its
  // own documentation is one somebody deletes.
  const code = block.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  assert.ok(!/\.limit\((?!limit\))/.test(code), "a capped prior read silently resets first_seen, count and acks");
  // `.order()` is mandatory with `.range()`: without it the window is
  // unspecified and a concurrent insert can skip a row — here, a skipped row
  // is an incident whose history is wiped.
  assert.match(block, /\.order\("incident_key"\)/, "the cursor column must be the ordered one, and unique");
});
