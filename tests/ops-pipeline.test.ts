/**
 * `/api/ops/pipeline` — cockpit tab 4 (X11.3.4).
 *
 * Two kinds of test, and the split is forced by Next rather than chosen: a
 * `route.ts` may export only its handlers and config, so the cron parser, the
 * queue map and the status derivation cannot be imported and called. What CAN
 * be executed is the handler's refusal path (which proves the module loads, its
 * imports resolve, and the X11.1 gate is reached before anything else) and every
 * cross-file invariant this tab depends on.
 *
 * The cross-file ones are the point. This tab's whole job is to reveal a worker
 * that is not reporting, and the three ways that can happen silently are all
 * drift between files:
 *
 *   1. a worker with a cron-shaped GET handler and no `vercel.json` entry — it
 *      cannot run, and nothing anywhere says so (two ship today);
 *   2. a cron entry whose worker never calls `withHeartbeat`, so it is
 *      permanently `never_reported` no matter how well it runs;
 *   3. a cron entry with no queue mapping in the route, so its depth silently
 *      reads as "no queue" rather than "we forgot".
 *
 * Each of those is asserted here against the real files. A new worker added by
 * any of the sessions sharing this tree fails one of them.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
// fileURLToPath, not .pathname: this repo lives under "Ship Brokerage" and a
// URL pathname keeps the %20.
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

const ROUTE_REL = "app/api/ops/pipeline/route.ts";
const routeSrc = () => read(ROUTE_REL);

interface VercelCron {
  path: string;
  schedule: string;
}
const crons = (): VercelCron[] => (JSON.parse(read("vercel.json")) as { crons: VercelCron[] }).crons;
const stem = (path: string) => path.replace(/^\/api\/workers\//, "").replace(/\/+$/, "");

/** Worker directories that expose a cron-shaped GET (the CRON_SECRET-gated one). */
function cronShapedWorkers(): string[] {
  const dir = join(ROOT, "app/api/workers");
  return readdirSync(dir).filter((name) => {
    const file = join(dir, name, "route.ts");
    if (!existsSync(file)) return false;
    const src = readFileSync(file, "utf8");
    return /export\s+async\s+function\s+GET/.test(src) && src.includes("CRON_SECRET");
  });
}

/** The literal fleet-gap declaration inside the route, parsed back out. */
function declaredUnscheduled(): string[] {
  const src = routeSrc();
  const block = /const UNSCHEDULED_WORKERS[\s\S]*?\n\];/.exec(src);
  assert.ok(block, "UNSCHEDULED_WORKERS is gone — the tab no longer reports workers that cannot run at all");
  return [...block[0].matchAll(/worker:\s*"([^"]+)"/g)].map((m) => m[1]);
}

/** The keys of the route's per-worker queue map. */
function declaredQueues(): string[] {
  const src = routeSrc();
  const block = /const QUEUES:[\s\S]*?\n};/.exec(src);
  assert.ok(block, "the QUEUES map is gone — queue depth would be uniform, and it is not");
  return [...block[0].matchAll(/^\s{2}"?([a-z-]+)"?:\s*\{$/gm)].map((m) => m[1]);
}

// ───────────────────────── the fleet, across three files ─────────────────────

test("every vercel.json cron points at a worker route that exists", () => {
  // A cron aimed at a deleted route 404s on every tick. Vercel reports that
  // nowhere the product can see, and the tab would render the worker as
  // `never_reported` with no hint that the path itself is wrong.
  for (const c of crons()) {
    assert.ok(
      existsSync(join(ROOT, "app/api/workers", stem(c.path), "route.ts")),
      `vercel.json schedules ${c.path}, which has no route file`,
    );
  }
});

test("every cron-scheduled route EXPORTS the GET the cron calls (the X35 lesson)", () => {
  // vessel-find shipped POST-only: vercel.json fired :51 hourly and the route
  // answered 405 forever — the entire lane dead while route-exists, heartbeat
  // and queue-mapping tests were all green. Existence is not reachability:
  // Vercel Cron issues GET with a CRON_SECRET bearer, so the handler must
  // exist and be gated on that secret.
  const shaped = new Set(cronShapedWorkers());
  const unshaped = crons().map((c) => stem(c.path)).filter((w) => !shaped.has(w));
  assert.deepEqual(
    unshaped,
    [],
    `vercel.json schedules these, but their routes export no CRON_SECRET-gated GET: ${unshaped.join(", ")} — ` +
      `every tick is a 405 and the tab reads it as silence`,
  );
});

test("every cron-scheduled worker writes a heartbeat under its own cron path stem", () => {
  // The join between the scheduler and `worker_runs` is a bare string. A worker
  // that never calls withHeartbeat, or calls it with a different name, is
  // `never_reported` on this tab forever while running perfectly — the most
  // expensive false alarm available, because it trains an operator to ignore
  // the one status that matters.
  for (const c of crons()) {
    const name = stem(c.path);
    const src = read(`app/api/workers/${name}/route.ts`);
    assert.match(
      src,
      new RegExp(`withHeartbeat\\(\\s*"${name}"`),
      `${name} is cron-scheduled but does not call withHeartbeat("${name}") — it can never appear in worker_runs`,
    );
  }
});

test("a cron-shaped worker with no cron entry is declared, not omitted", () => {
  const scheduled = new Set(crons().map((c) => stem(c.path)));
  const declared = new Set(declaredUnscheduled());
  const missing = cronShapedWorkers().filter((w) => !scheduled.has(w) && !declared.has(w));
  assert.deepEqual(
    missing,
    [],
    `these workers have a CRON_SECRET-gated GET and no vercel.json entry, so they can never run — ` +
      `add them to UNSCHEDULED_WORKERS in ${ROUTE_REL} or give them a cron. A worker that cannot run is ` +
      `exactly what this tab exists to reveal, and a fleet derived from the scheduler alone omits it entirely.`,
  );
});

test("the two known unrunnable workers are still named", () => {
  // Non-vacuity guard for the test above: if UNSCHEDULED_WORKERS were emptied
  // AND the workers deleted, that test would pass on nothing. These two ship
  // today; if either gains a cron, this assertion is the prompt to remove it
  // from the list rather than leave a stale claim on the screen.
  const scheduled = new Set(crons().map((c) => stem(c.path)));
  for (const w of ["client-profile", "relationship-notes"]) {
    if (scheduled.has(w)) continue; // it got a cron — the list should shrink
    assert.ok(existsSync(join(ROOT, `app/api/workers/${w}/route.ts`)), `${w} route vanished — update the declaration`);
    assert.ok(declaredUnscheduled().includes(w), `${w} still has no cron entry but is no longer declared unrunnable`);
  }
});

test("every cron-scheduled worker has a queue mapping", () => {
  // An unmapped worker returns depth null with an "unmapped queue" error rather
  // than silently claiming it has no queue — but that is a runtime confession,
  // and this is the place to notice it before an operator does.
  const mapped = new Set(declaredQueues());
  const unmapped = crons().map((c) => stem(c.path)).filter((w) => !mapped.has(w));
  assert.deepEqual(unmapped, [], `no queue mapping in ${ROUTE_REL} for: ${unmapped.join(", ")}`);
});

test("every schedule in vercel.json is inside the grammar the route can parse", () => {
  // The parser refuses names (`MON`, `JAN`) and anything else it cannot read,
  // and reports the worker `unknown` rather than guessing an interval — a wrong
  // interval decides whether an alarm fires. That refusal is correct and it is
  // also permanent: a schedule outside this grammar means that worker's
  // overdue-detection is off until someone notices. Notice here instead.
  const FIELD = String.raw`(\*|\d+|\d+-\d+)(\/\d+)?(,(\d+|\d+-\d+)(\/\d+)?)*`;
  const GRAMMAR = new RegExp(`^${FIELD}( ${FIELD}){4}$`);
  for (const c of crons()) {
    assert.match(
      c.schedule,
      GRAMMAR,
      `"${c.schedule}" (${c.path}) uses syntax the route's cron parser rejects — that worker would be permanently ` +
        `status "unknown" with no overdue detection`,
    );
  }
});

test("no cron fires more often than the fleet's shortest known interval implies", () => {
  // A guard on the assumption the sparkline and the ?runs window are sized
  // against: with 24 runs the window is ~8h for the 20-minute AIS cron. A
  // sub-minute schedule would make the default window minutes long and the tab
  // would report a healthy worker as having "no recent runs" outside it.
  // X42.29 exception, named: email-sync RUNS every minute by SOW (the live
  // lane); its 24-run sparkline window is ~24 minutes, which is the correct
  // read for the standing source — its per-folder freshness lives in the
  // sync stats, not the strip.
  for (const c of crons()) {
    if (c.path === "/api/workers/email-sync") continue;
    assert.doesNotMatch(c.schedule, /^\*\s/, `${c.path} fires every minute — the default sparkline window is too short to read`);
  }
});

// ───────────────────────── the states this tab must not blur ─────────────────

test("never_reported, overdue and unknown are three distinct statuses", () => {
  const src = routeSrc();
  for (const s of ["never_reported", "overdue", "unknown", "healthy"]) {
    assert.ok(src.includes(`"${s}"`), `the ${s} status is gone`);
  }
  // The specific collapse to guard against: a failed heartbeat read landing in
  // the same branch as an empty one. `never_reported` is a positive claim — we
  // asked and there is nothing — and a read error cannot support it.
  const errBranch = /if \(runsRes\.error\)[\s\S]*?\n  }/.exec(src);
  assert.ok(errBranch, "the worker_runs read error is no longer handled separately");
  assert.match(errBranch[0], /status: "unknown"/, "a failed heartbeat read must render unknown, never healthy or never_reported");
  assert.doesNotMatch(errBranch[0], /never_reported|"healthy"/, "a failed sub-query is being reported as a known state");
});

test("a worker with no heartbeat rows is reported explicitly, with its cron entry quoted", () => {
  const src = routeSrc();
  const branch = /if \(!latest\) \{[\s\S]*?\n  \} else if/.exec(src);
  assert.ok(branch, "the zero-heartbeat branch is gone — a never-reported worker would render as a blank row");
  assert.match(branch[0], /status = "never_reported"/);
  // The note has to say which of the two causes it could be, because they have
  // different fixes: no cron invocation at all, versus a worker that runs and
  // does not write worker_runs.
  assert.match(branch[0], /cron/i);
  assert.match(branch[0], /withHeartbeat/);
});

test("overdue is measured against the worker's OWN interval, from the shared threshold", () => {
  const src = routeSrc();
  assert.match(src, /WORKER_SILENT_INTERVAL_MULTIPLE/, "the overdue line is no longer the detector's threshold");
  assert.match(
    src,
    /elapsedMin > WORKER_SILENT_INTERVAL_MULTIPLE \* intervalMinutes/,
    "overdue must be 2× this worker's own cron interval — a fleet-wide constant pages for the monthly job daily",
  );
  // Strictly greater: exactly 2× is inside the grace the multiple already is.
  assert.doesNotMatch(src, /elapsedMin >= WORKER_SILENT_INTERVAL_MULTIPLE/);
  // No locally invented numbers for the release panel either.
  for (const c of ["RELEASE_LAG_GRACE_MINUTES", "RELEASE_LAG_SEVERE_MINUTES", "RELEASE_LAG_SEVERE_ROWS"]) {
    assert.ok(src.includes(c), `${c} is no longer imported — the tab and the alarm can now disagree about "late"`);
  }
});

test("liveness is keyed on finished_at, not started_at", () => {
  // A run that began and never returned is a dead worker. Keying on started_at
  // lets a permanently hung worker look alive forever — the exact failure
  // worker_runs was added to make impossible.
  const src = routeSrc();
  assert.match(src, /Date\.parse\(latest\.finished_at\)/);
  assert.doesNotMatch(src, /Date\.parse\(latest\.started_at\)/);
});

test("queue depth is null rather than 0 when there is no queue or no answer", () => {
  const src = routeSrc();
  // The failure this prevents by name: worker_dry keys on `queue > 0`, so a 0
  // for a worker with no claim queue exempts it from the silent-failure alarm
  // permanently, and a 0 for a failed count reads as "drained" in the UI.
  assert.doesNotMatch(src, /depth:\s*0\b/, "a literal zero depth is being manufactured somewhere");
  assert.match(src, /depth: null/);
  assert.match(src, /kind: QueueKind|"claim" \| "cursor" \| "working_set" \| "none"/);
  // A partial sum across the four market tables is not a depth.
  const sum = /function sumCounts[\s\S]*?\n}/.exec(src);
  assert.ok(sum, "sumCounts is gone");
  assert.match(sum[0], /return \{ depth: null/, "a partial sum must not be reported as a depth — it understates the backlog");
});

test("counts destructure the supabase error rather than trusting a null count", () => {
  // supabase-js RESOLVES on a database error. An undestructured error leaves
  // count null, and `?? 0` anywhere downstream prints a drained queue for a
  // table nobody could read.
  const src = routeSrc();
  const fn = /async function count\([\s\S]*?\n}/.exec(src);
  assert.ok(fn, "the count helper is gone");
  assert.match(fn[0], /if \(error\) return \{ depth: null/);
});

test("the error tail is bounded and says when it was cut", () => {
  const src = routeSrc();
  const fn = /function errorTail\([\s\S]*?\n}/.exec(src);
  assert.ok(fn, "errorTail is gone");
  assert.match(src, /const ERROR_TAIL_MAX = \d+/);
  assert.match(fn[0], /collected\.length < ERROR_TAIL_MAX/, "the tail is unbounded — a poisoned batch ships hundreds of strings");
  assert.match(fn[0], /truncated/, "a tail that silently ends reads as a worker that stopped erroring");
  assert.match(fn[0], /total/, "the count of what was dropped has to travel with the tail");
});

test("a failed sub-query is surfaced, not swallowed", () => {
  const src = routeSrc();
  assert.match(src, /ok: degraded\.length === 0/, "the top-level ok flag is gone — a partial read renders as complete");
  assert.match(src, /degraded/, "per-worker and top-level degradation reporting is gone");
  // Every panel loader returns its error to the caller rather than logging it.
  for (const fn of ["loadOrphanHeartbeats", "loadReleaseLag", "loadEvalCanary", "loadSignalsHitRate", "loadPositionChecks"]) {
    assert.ok(src.includes(fn), `${fn} is gone`);
  }
});

test("an eval run with no recorded verdict is not counted as a pass", () => {
  // `passed` is nullable. Treating null as green is how model drift ships.
  assert.match(routeSrc(), /r\.passed !== true/);
});

// ───────────────────────── the X11.1 boundary ────────────────────────────────

test("the gate runs first and the ledger entry precedes every data query", () => {
  const src = routeSrc();
  const body = src.slice(src.indexOf("export async function GET"));
  const gate = body.indexOf("authenticateOperator");
  const log = body.indexOf("logOpsView");
  const firstQuery = body.indexOf("buildWorker(db");
  assert.ok(gate > -1 && log > -1 && firstQuery > -1, "the gate, the ledger append or the first query is missing");
  assert.ok(gate < log, "authenticateOperator must run before anything else — the service-role client only exists after it");
  assert.ok(log < firstQuery, "X11.1: the ops:view entry is appended BEFORE the read, not alongside it");
  assert.match(
    body,
    /if \(!logged\.ok\) return NextResponse\.json\(\{ error: logged\.error \}, \{ status: logged\.status \}\)/,
    "a failed ledger append must refuse the read — an unlogged cross-tenant read is the thing X11.1 forbids",
  );
});

test("upstream error text never reaches the caller from the catch", () => {
  const src = routeSrc();
  assert.match(src, /console\.error\(`\[ops:pipeline\]/);
  assert.match(src, /"the ops view could not be loaded — it has been logged"/);
});

test("the route exports only GET and its config", () => {
  // Next validates a route module's export surface. A helper exported for a
  // test breaks `next build` for every session sharing this tree — which is why
  // the parser is asserted through vercel.json's grammar above instead.
  const exports = [...routeSrc().matchAll(/^export\s+(?:async\s+)?(?:function|const|type|interface|class)\s+(\w+)/gm)].map((m) => m[1]);
  assert.deepEqual(exports.sort(), ["GET", "maxDuration", "runtime"]);
});

test("no import path ends in .ts", () => {
  for (const m of routeSrc().matchAll(/from\s+"([^"]+)"/g)) {
    assert.doesNotMatch(m[1], /\.ts$/, `import "${m[1]}" carries a .ts suffix`);
  }
});

// ───────────────────────── executed: the refusal path ────────────────────────

/**
 * The only branches reachable without a database, and worth reaching: they prove
 * the module actually loads (its imports resolve, `vercel.json` is importable
 * from a route, `FLEET` builds at module scope without throwing) and that the
 * gate refuses before any client is constructed.
 */
const ENV_KEYS = ["SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY"] as const;

async function callGet(headers: Record<string, string> = {}) {
  const { NextRequest } = await import("next/server");
  const { GET } = await import("../app/api/ops/pipeline/route");
  return GET(new NextRequest("http://ops.local/api/ops/pipeline", { headers }));
}

/**
 * AWAITED inside the try. `authenticateOperator` reads `process.env` when it
 * RUNS, so a synchronous restore would tear the environment down before the
 * handler ever looked at it and every one of these assertions would read the
 * unconfigured 500 instead of the branch it names.
 */
async function withEnv<T>(
  values: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
  fn: () => Promise<T>,
): Promise<T> {
  const prior = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  try {
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return await fn();
  } finally {
    for (const k of ENV_KEYS) {
      if (prior[k] === undefined) delete process.env[k];
      else process.env[k] = prior[k];
    }
  }
}

const CONFIGURED = {
  SUPABASE_URL: "https://ops-pipeline.test.invalid",
  SUPABASE_ANON_KEY: "anon-key-for-the-test",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-key-for-the-test",
};

test("an unauthenticated request is refused before any query", async () => {
  const res = await withEnv(CONFIGURED, () => callGet());
  assert.equal(res.status, 401);
});

test("the service-role key presented as a bearer token is refused without a round trip", async () => {
  // A JWT whose `role` claim is not `authenticated` is rejected on the claim
  // alone. Reaching this branch proves the route hands the header straight to
  // the gate — no query, no client, no network.
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const token = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ role: "service_role" })}.sig`;
  const res = await withEnv(CONFIGURED, () => callGet({ authorization: `Bearer ${token}` }));
  assert.equal(res.status, 401);
});

test("missing Supabase configuration is a 500 that says so, never a degraded read", async () => {
  const res = await withEnv({ ...CONFIGURED, SUPABASE_SERVICE_ROLE_KEY: undefined }, () =>
    callGet({ authorization: "Bearer whatever" }),
  );
  assert.equal(res.status, 500);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /not configured/);
});

test("the envelope does not claim the error tail is free of tenant content", () => {
  /*
   * The header said "There is no tenant content on this tab at all" and the
   * envelope said error strings "carry row ids rather than content". Both were
   * false: `error_tail` returns `worker_runs.errors` verbatim, and
   * `lib/pipeline/resolve.ts:465` builds those as
   * `${tenantId}|${factType}|${sKey}: …` — a subject key being a vessel or
   * counterparty name.
   *
   * We do not scrub them (unbounded free text from ~40 call sites, and the tail
   * is what makes an incident diagnosable) so the CLAIM is what had to change.
   * This test pins the correction, because the tempting edit is to restore the
   * cleaner sentence.
   */
  const src = routeSrc();
  assert.ok(
    !/There is no tenant content on this tab at all/.test(src),
    "the unqualified 'no tenant content' claim is false while error_tail is verbatim",
  );
  assert.ok(
    !/which carry row ids rather than content/.test(src),
    "worker error strings are free text, not row ids",
  );
  assert.match(src, /error_tail carries worker error strings VERBATIM/,
    "the exception must be named in the envelope the operator reads");
  // And the source of the leak must still be true — if resolve.ts stops
  // interpolating subject keys, this warning can be revisited rather than
  // left standing as folklore.
  const resolveSrc = readFileSync(join(ROOT, "lib/pipeline/resolve.ts"), "utf8");
  assert.match(
    resolveSrc, /stats\.errors\.push\(`\$\{tenantId\}\|\$\{factType\}\|\$\{sKey\}/,
    "the cited interpolation must still exist, or the envelope's warning needs rewording",
  );
});

test("a failed orphan-heartbeat read reports unknown, never a confident zero", () => {
  /*
   * L7. The failure path returned `rows: []`, which renders as "0 / none" — a
   * POSITIVE claim ("we looked, there are none") produced by a query that
   * failed. The error reached the operator only through the top-level
   * `degraded` list, several panels away from the confident zero contradicting
   * it. This is the substitution the whole tab exists to prevent, committed by
   * the tab.
   *
   * `null` is the honest value: the renderer shows it as unknown, not clean.
   */
  const src = routeSrc();
  const fn = src.slice(src.indexOf("async function loadOrphanHeartbeats"), src.indexOf("Release-cursor lag"));
  assert.ok(fn.length > 100, "could not locate loadOrphanHeartbeats");
  assert.match(fn, /if \(error\) return \{ rows: null/,
    "a failed read must not return an empty list — an empty list is a claim");
  assert.ok(
    !/if \(error\) return \{ rows: \[\]/.test(fn),
    "rows: [] on the error path renders a failed query as a healthy zero",
  );
});
