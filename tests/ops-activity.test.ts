import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { auditTenantFilter } from "../lib/ops/auth";

import { fakeSupabase } from "./fake-supabase";

/**
 * `/api/ops/activity` (X11.3.2) and `/api/ops/flows` (X11.3.3).
 *
 * Three kinds of test, each aimed at a defect class the others cannot see:
 *
 *   1. THE ROUTES ARE EXECUTED. Both handlers are imported and called, which is
 *      the only thing that catches a module that does not load, a temporal dead
 *      zone, or a gate that runs after something it was meant to precede. The
 *      reachable-without-a-database surface is the refusal surface, and that is
 *      exactly the surface these two routes must never get wrong.
 *   2. EVERY COLUMN THEY SELECT IS CHECKED AGAINST THE MIGRATIONS, through
 *      `fake-supabase`'s DDL parser. PostgREST rejects the whole query when a
 *      select names a column that does not exist, and both routes were written
 *      against a schema spread over 47 migrations where `outreach_log` has no
 *      approval timestamp, `fixtures` gained `heard_at` in 0033 and `messages`
 *      is keyed on `received_at`. A column asserted from memory is the failure
 *      mode; this is the check that makes it impossible.
 *   3. SOURCE INVARIANTS, the idiom `tests/ops-auth.test.ts` sets out: the
 *      alternative is a live Postgres, and a rule only checked when someone
 *      remembers to start one is not checked. These pin the ordering (ledger
 *      entry before data), the two known `audit_log` defects and their
 *      workarounds, the redaction rule, and the three-state semantics that stop
 *      a failed query from rendering as a stalled desk.
 *
 * Both routes go through `authenticateOperator`, so nothing past the gate is
 * reachable here without a Supabase instance — which is why (2) exists at all.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

const ACTIVITY = "app/api/ops/activity/route.ts";
const FLOWS = "app/api/ops/flows/route.ts";
const activitySrc = () => read(ACTIVITY);
const flowsSrc = () => read(FLOWS);

// ───────────────────────────── 1. the routes run ─────────────────────────────

const CONFIGURED = {
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_ANON_KEY: "anon-key-for-test",
  SUPABASE_SERVICE_ROLE_KEY: "service-key-for-test",
};

const withEnv = (t: { after: (fn: () => void) => void }, env: Record<string, string>) => {
  const keys = ["SUPABASE_URL", "SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  for (const k of keys) delete process.env[k];
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
};

type Handler = (req: unknown) => Promise<{ status: number; json: () => Promise<Record<string, unknown>> }>;

async function handlers(): Promise<[string, Handler][]> {
  // Imported dynamically so the env manipulation in each test happens BEFORE the
  // module graph is evaluated — a top-level import would freeze whatever
  // configuration the first test left behind.
  const a = await import("../app/api/ops/activity/route");
  const f = await import("../app/api/ops/flows/route");
  return [["activity", a.GET as unknown as Handler], ["flows", f.GET as unknown as Handler]];
}

async function call(name: string, h: Handler, query = "", headers: Record<string, string> = {}) {
  const { NextRequest } = await import("next/server");
  const res = await h(new NextRequest(`http://localhost/api/ops/${name}${query}`, { headers }));
  return { status: res.status, body: await res.json() };
}

test("both routes load and refuse an anonymous caller — the gate is the first statement", async (t) => {
  withEnv(t, CONFIGURED);
  for (const [name, h] of await handlers()) {
    const { status, body } = await call(name, h);
    assert.equal(status, 401, `${name} must refuse a request with no bearer token`);
    assert.match(String(body.error), /Bearer/);
    // Nothing else came back with it. A refusal that also carries a view name,
    // a tenant list or an envelope is a refusal that answered the question.
    assert.equal(body.entries, undefined);
    assert.equal(body.tenants, undefined);
    assert.equal(body.chain, undefined);
  }
});

test("the gate precedes parameter validation: a bad filter still gets 401, not 400", async (t) => {
  withEnv(t, CONFIGURED);
  // Otherwise an anonymous caller can probe which parameters this cross-tenant
  // surface accepts — and, once the filters grow, which values exist — from the
  // difference between a 400 and a 401.
  for (const [name, h] of await handlers()) {
    for (const q of ["?tenant_id=not-a-uuid", "?limit=999999", "?since=nonsense", "?action_prefix=%3B%20drop"]) {
      const { status } = await call(name, h, q);
      assert.equal(status, 401, `${name}${q} leaked a validation result to an unauthenticated caller`);
    }
  }
});

test("an unconfigured deployment refuses; it never degrades to open", async (t) => {
  withEnv(t, { SUPABASE_URL: CONFIGURED.SUPABASE_URL, SUPABASE_ANON_KEY: CONFIGURED.SUPABASE_ANON_KEY });
  for (const [name, h] of await handlers()) {
    const { status, body } = await call(name, h, "", { authorization: "Bearer x" });
    assert.equal(status, 500, `${name} must refuse when SUPABASE_SERVICE_ROLE_KEY is absent`);
    assert.match(String(body.error), /not configured/);
  }
});

// ──────────────────── 2. every selected column exists ────────────────────

/**
 * `.from("t").select("c")` pairs written literally, plus the `earliest(db, "t",
 * "c", …)` call sites — the stage queries build their table and column list from
 * parameters, so a regex over `.from(` alone would silently check none of them.
 */
function selectPairs(src: string): { table: string; cols: string }[] {
  const out: { table: string; cols: string }[] = [];
  for (const m of src.matchAll(/\.from\("(\w+)"\)\s*\n?\s*\.select\("([^"]*)"\)/g)) {
    out.push({ table: m[1], cols: m[2] });
  }
  for (const m of src.matchAll(/earliest\(\s*db,\s*"(\w+)",\s*"([^"]*)"/g)) {
    out.push({ table: m[1], cols: m[2] });
  }
  return out;
}

/** The tables both routes reach through a parameterised helper, from their constants. */
const DENYLIST_SELECTS = [
  { table: "chat_threads", cols: "id, linked_refs" },
  { table: "fixtures", cols: "id" },
  { table: "cargo_orders", cols: "id" },
  { table: "negotiations", cols: "id" },
  { table: "evidence", cols: "id" },
];

test("every column either route selects exists in the migrations", async () => {
  const pairs = [...selectPairs(activitySrc()), ...selectPairs(flowsSrc()), ...DENYLIST_SELECTS];
  // NON-VACUITY: eight stage queries + two audit reads + the tenants page + the
  // five denylist reads. If this number falls, the extractor stopped seeing
  // queries and the assertion below stopped checking anything.
  assert.ok(pairs.length >= 13, `only ${pairs.length} select(s) found — the extractor is missing queries`);

  const { db } = fakeSupabase({});
  for (const { table, cols } of pairs) {
    const { error } = await db.from(table).select(cols);
    assert.equal(
      error, null,
      `${table}.select("${cols}") names a column no migration creates — PostgREST rejects the WHOLE query ` +
      `with 42703, so this stage would 500 in production, not degrade: ${error?.message}`,
    );
  }
});

test("the column check is not vacuous", async () => {
  const { db } = fakeSupabase({});
  const { error } = await db.from("outreach_log").select("id, approved_timestamp");
  // `approved_timestamp` (sic) is a column that has never existed — 0064 added
  // the real `approved_at`, which is why this proof moved off it. A harness
  // that cannot reject a fabricated name would miss exactly the 42703 class
  // it exists to catch.
  assert.equal(error?.code, "42703", "the harness would not have caught a fabricated column");
});

test("the stage tables are the ones X11.3.3 names, and each is dated from a real timestamp column", () => {
  const src = flowsSrc();
  const expected: [string, string, string][] = [
    ["signed_up", "tenants", "created_at"],
    ["connected_inbox", "channel_accounts", "connected_at"],
    ["first_message_ingested", "messages", "received_at"],
    ["first_corroborated_fact", "evidence_facets", "computed_at"],
    ["first_shortlist_run", "matching_runs", "created_at"],
    ["first_estimate", "estimates", "created_at"],
    ["first_outreach_approved", "outreach_log", "approved_by"],
    ["first_fixture_detected", "fixtures", "heard_at"],
  ];
  for (const [stage, table, col] of expected) {
    assert.ok(src.includes(`"${stage}"`), `stage ${stage} is missing from the funnel`);
    assert.ok(src.includes(`"${table}`), `stage ${stage} must be derived from ${table}`);
    assert.ok(src.includes(col), `stage ${stage} must read ${table}.${col}`);
  }
  // The order IS the semantics of "first gap" and of days-stuck. A reordering
  // silently changes which stage a desk is reported as stuck at.
  const positions = expected.map(([s]) => src.indexOf(`"${s}"`));
  for (let i = 1; i < positions.length; i++) {
    assert.ok(positions[i] > positions[i - 1], `${expected[i][0]} is declared out of funnel order`);
  }
});

// ───────────────── 3. invariants that need no database ─────────────────

test("the ops:view entry is appended BEFORE the first data query, in both routes", () => {
  for (const [name, src] of [["activity", activitySrc()], ["flows", flowsSrc()]] as const) {
    const logged = src.indexOf("logOpsView(");
    const firstRead = src.indexOf("db\n") >= 0 ? Math.min(...[src.indexOf("db.from("), src.indexOf("db\n")].filter((i) => i >= 0)) : src.indexOf("db.from(");
    const firstRpc = src.indexOf("db.rpc(");
    assert.ok(logged > 0, `${name} does not log the read at all — X11.1 has no exemption for operators`);
    assert.ok(
      firstRead === -1 || logged < firstRead,
      `${name} queries data before appending ops:view — an unlogged cross-tenant read is the one thing X11.1 exists to make impossible`,
    );
    assert.ok(firstRpc === -1 || logged < firstRpc, `${name} calls an rpc before appending ops:view`);
    // And the append FAILING must end the request, not be reported alongside data.
    assert.match(
      src, /if \(!logged\.ok\) return NextResponse\.json\(\{ error: logged\.error \}, \{ status: logged\.status \}\)/,
      `${name} does not refuse when the ledger append fails`,
    );
  }
});

test("defect 1 REVISITED: audit_log is filtered on the column AND the payload", () => {
  /*
   * The original defect: `appendAuditLog` wrote only `{actor, tool_call}`, so
   * the `tenant_id` COLUMN was NULL on every row ever written and a filter on
   * it matched nothing — which renders as a platform where nobody has done
   * anything, the most convincing possible wrong answer. Both routes therefore
   * filtered on `tool_call->>tenant_id`.
   *
   * That has now changed underneath us: another session's commit made
   * `lib/audit.ts` write the column. The assertion that used to pin the old
   * shape said, in its own failure message, that this "should be revisited, not
   * left" — and this is the revisit. The column is correct for NEW rows and
   * NULL for every historical one, so either filter ALONE is wrong in a
   * different direction. Both routes now match on either.
   */
  assert.match(
    read("lib/audit.ts"), /insert\(\{ actor, tool_call: toolCall, tenant_id \}\)/,
    "lib/audit.ts changed shape again — the two-sided filter below is calibrated to what it writes",
  );

  for (const [name, src] of [["activity", "app/api/ops/activity/route.ts"], ["tenants", "app/api/ops/tenants/route.ts"]] as const) {
    const code = read(src);
    assert.match(code, /auditTenantFilter\(tenantFilter\)/, `${name} must use the shared two-sided predicate`);
    // A bare column filter would silently drop every historical row.
    const auditBlock = code.slice(code.indexOf('from("audit_log")'));
    assert.doesNotMatch(
      auditBlock.slice(0, 1500), /\.eq\("tenant_id"/,
      `${name} filters audit_log on the column alone — historical rows have NULL there`,
    );
  }

  const src = activitySrc();
  assert.match(
    src, /tenant_filter_caveat[\s\S]{0,900}(NULL|historical)/,
    "the caveat must ship in the response — a caveat that lives only in a comment does not travel with the data",
  );
});

test("the audit tenant predicate covers both homes, and refuses a non-uuid", () => {
  /*
   * A PostgREST `or=` string is PARSED, not parameterised, so an unvalidated
   * tenant id is an injection into the filter that scopes one desk's timeline
   * from another's. The route 400s rather than issuing an unscoped read.
   */
  const id = "11111111-1111-4111-8111-111111111111";
  const pred = auditTenantFilter(id);
  assert.ok(pred, "a uuid must produce a predicate");
  assert.match(pred, new RegExp(`(^|,)tenant_id\\.eq\\.${id}(,|$)`), "the column must be matched");
  assert.match(pred, new RegExp(`tool_call->>tenant_id\\.eq\\.${id}`), "and the payload, for historical rows");

  for (const bad of ["", "not-a-uuid", "*", `${id},actor.eq.x`, `${id}) or (true`, "11111111-1111-4111-8111"]) {
    assert.equal(auditTenantFilter(bad), null, `"${bad}" must be refused, never interpolated into an or= filter`);
  }
  // And the routes must REFUSE on null rather than fall through unscoped.
  for (const f of ["app/api/ops/activity/route.ts", "app/api/ops/tenants/route.ts"]) {
    assert.match(read(f), /if \(!pred\) return NextResponse\.json/, `${f} must refuse an unparseable tenant id`);
  }
});

test("defect 2: the human is read from tool_call.actor, never from the actor column", () => {
  const src = activitySrc();
  assert.match(src, /\.eq\("tool_call->>actor", userFilter\)/);
  // The `actor` COLUMN holds the ACTION — all ~50 appendAuditLog call sites pass
  // a verb. Filtering it by uuid can never match, silently.
  assert.doesNotMatch(src, /\.eq\("actor", userFilter\)/);
  assert.match(src, /attribution_caveat[\s\S]{0,700}BEST EFFORT/);
  assert.match(
    src, /never|NEVER/,
    "the caveat must say an empty result is not 'this user did nothing'",
  );
  assert.match(src, /attribution_caveat[\s\S]{0,900}'no attributed action'/);
});

test("the action-prefix filter is validated before it reaches a LIKE pattern", () => {
  const src = activitySrc();
  assert.match(src, /ACTION_PREFIX_RE\s*=\s*\//);
  assert.match(src, /if \(actionPrefix[\s\S]{0,200}status: 400/);
  assert.match(src, /\.like\("actor", `\$\{actionPrefix\}%`\)/);
});

test("audit_log_verify is surfaced with three states, and never green by omission", () => {
  const src = activitySrc();
  assert.match(src, /db\.rpc\("audit_log_verify"/, "X11.3.2's hash-chain panel is the reason this tab exists");
  for (const s of ['"intact"', '"broken"', '"unverifiable"']) {
    assert.ok(src.includes(s), `chain status ${s} is missing`);
  }
  // An error path that returns `intact` — or nothing — is the failure: a blank
  // integrity panel reads as fine, and a green one asserts a property nobody
  // checked. Both error branches must land on `unverifiable`.
  const errorBranches = src.match(/status: "unverifiable"/g) ?? [];
  assert.ok(errorBranches.length >= 2, "both the error-value and the thrown-rejection paths must report unverifiable");
  assert.match(src, /PGRST202/, "a missing function means migration 0007 was never applied — that is the finding");
  assert.match(src, /checked_at/, "X11.3.2 asks for 'last verified', not just a colour");
});

test("audit_log_verify() actually exists in the migrations under that name", () => {
  const dir = join(ROOT, "supabase/migrations");
  const defining = readdirSync(dir).filter((f) => f.endsWith(".sql"))
    .filter((f) => /create or replace function audit_log_verify/.test(readFileSync(join(dir, f), "utf8")));
  assert.deepEqual(defining, ["0007_queue_and_chain_fixes.sql"],
    "the verifier moved or was renamed — the cockpit's rpc name would now silently report `unverifiable` forever");
});

test("the P&C exclusion is joined in, and a saturated denylist is a refusal", () => {
  for (const [name, src] of [["activity", activitySrc()], ["flows", flowsSrc()]] as const) {
    /*
     * The loaders were four near-identical copies and are now ONE
     * (`loadPrivateDenylist` in lib/ops/auth.ts) — extracted because returning
     * an empty Set from any of them was green in every route while every
     * `.eq("private", true)` stayed intact. `tests/ops-ledger.test.ts` now
     * calls it against a stub db.
     */
    assert.match(
      src, /privateDenylist\(|loadPrivateDenylist\(/,
      `${name} does not build a denylist`,
    );
    /*
     * The exclusion may be applied INLINE or through one of the shared
     * projections — all three routes now delegate, which is what made the
     * neutering (`if (false && isPrivateDerivative(…))`) catchable at all.
     * A grep for the identifier alone cannot tell a call from an obeyed call;
     * `tests/ops-ledger.test.ts` runs the projections.
     */
    assert.match(
      src, /isPrivateDerivative\(|project(Ledger|TenantActions|ApprovalIndex)\(/,
      `${name} does not apply the P&C exclusion to its ledger rows`,
    );
    /*
     * The cascade tables and `chat_threads` are read by the shared loader now,
     * so this rule moved with them: `tests/ops-ledger.test.ts` asserts every
     * one of them is actually scanned, by running the loader against a stub and
     * checking which tables it touched. Dropping a table there fails; dropping
     * it here would only have failed a grep.
     */
    const auth = read("lib/ops/auth.ts");
    assert.match(auth, /"chat_threads"/, "the flagged threads must be read, not just the flagged rows");
    assert.match(auth, /PRIVATE_ROW_TABLES/, `${name}'s denylist must cover the cascade tables`);
    // audit_log is in no cascade, so a flagged thread's activity is fully
    // visible to anything that reads the ledger and stops there.
    /*
     * PAGED, not capped. The original assertion demanded a saturation refusal —
     * a weaker guarantee that was ALSO unreachable: the caps were set above
     * PostgREST's `db-max-rows`, so `length >= CAP` never fired and the
     * denylist silently came back short while the envelope reported it held.
     * The invariant now is that the exclusion is fetched to exhaustion.
     */
    // The paging lives in the shared loader now; the rule follows it.
    assert.match(
      src.includes("loadPrivateDenylist") ? auth : src, /fetchAllPrivate</,
      `${name} must page its denylist to exhaustion — a bare .limit() is truncated by ` +
      `db-max-rows before any client-side check can see it`,
    );
    assert.doesNotMatch(
      src, /\.eq\("private", true\)\.limit\(/,
      `${name} still caps a P&C exclusion query — that is the shape that silently truncates`,
    );
    assert.match(
      src, /private_exclusion[\s\S]{0,600}no count of/,
      `${name} must not report how many entries were withheld — the count is itself the disclosure`,
    );
  }
});

test("no route returns tool_call, and neither selects *", () => {
  for (const [name, src] of [["activity", activitySrc()], ["flows", flowsSrc()]] as const) {
    assert.doesNotMatch(src, /\.select\("\*"\)/, `${name} selects everything`);
    // `redactAuditRow` is the only permitted projection of a ledger row: the
    // payload carries broker emails, free-text P&C reasons and commercial values.
    assert.doesNotMatch(
      src, /tool_call: (raw|row)\b/, `${name} puts a raw payload in its response`,
    );
    assert.doesNotMatch(src, /\.\.\.raw\b/, `${name} spreads a ledger row into its response`);
  }
  /*
   * The projection MOVED into `lib/ops/auth.ts` (`projectLedger`) so it could be
   * tested by calling rather than by grepping — an adversarial round switched
   * the exclusion off entirely with `if (false && isPrivateDerivative(…))` and
   * the whole suite stayed green, because a grep proves a name is present, never
   * that it is obeyed.
   *
   * So this asserts the route DELEGATES, and `tests/ops-ledger.test.ts` asserts
   * what the delegate does — including that a flagged row is absent from the
   * output and that the counters never see it.
   */
  assert.match(activitySrc(), /projectLedger\(rows, denylist, limit\)/,
    "the timeline must go through the tested projection");
  const auth = readFileSync(join(ROOT, "lib/ops/auth.ts"), "utf8");
  const fn = auth.slice(auth.indexOf("export function projectLedger"), auth.indexOf("export function tenantOfRow"));
  assert.match(fn, /redactAuditRow\(raw\)/, "the projection is still the only permitted view of a ledger row");
});

/**
 * Comments stripped, because both routes DISCUSS the patterns being asserted
 * against — the first version of the test below flagged the sentence "NO `?? []`"
 * in the comment explaining why there is no `?? []` there. A scanner that reads
 * prose as code is the same defect as `fake-supabase`'s DDL parser reading a
 * docstring as a column list, and it fails in the direction of a false alarm.
 */
const codeOnly = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/[^\n]*$/gm, "");

test("a failed read is never served as an empty result", () => {
  for (const [name, src] of [["activity", codeOnly(activitySrc())], ["flows", codeOnly(flowsSrc())]] as const) {
    // supabase-js RESOLVES on failure, so `data ?? []` next to an unread `error`
    // is how a database fault becomes "this desk did nothing" on the screen.
    for (const m of src.matchAll(/\?\?\s*\[\]/g)) {
      const before = src.slice(Math.max(0, m.index - 400), m.index);
      assert.ok(
        /if \(error\)|if \(\w*[eE]rr\w*\)|res\.ok|!res\.ok|r\.error/.test(before),
        `${name} falls back to [] without having checked the error first`,
      );
    }
    assert.match(src, /This is a FAILURE, not an? (empty ledger|stalled funnel)/,
      `${name}'s 500 must not be mistakable for "there is nothing here"`);
  }
});

test("flows keeps not_reached and unknown apart, and suppresses the stall on unknown", () => {
  const src = flowsSrc();
  assert.match(src, /"reached" \| "not_reached" \| "unknown"/, "the third state is the whole point of this view");
  /**
   * EVERY failed-read branch, not just one of them. The first version of this
   * assertion matched a single `status: "unknown"` anywhere in the file, so
   * flipping one of the two branches to `not_reached` — turning a database error
   * into a churn signal for a desk that is doing fine — left the test green.
   */
  const failBranches = [...src.matchAll(/if \(!res\.ok\) \{/g)];
  assert.ok(failBranches.length >= 2, "the failed-read branches moved; this assertion no longer covers them");
  for (const m of failBranches) {
    assert.match(
      src.slice(m.index, m.index + 300), /status: "unknown"/,
      "a failed stage query reported as anything but `unknown` is a database fault rendered as a stalled desk",
    );
  }
  assert.match(src, /NOT 'not reached'/, "the distinction must be spelled out where a reader of the JSON sees it");
  assert.match(
    src, /if \(gap\.status === "unknown"\)[\s\S]{0,700}stalled: false/,
    "an undecidable gap must not be counted as a stall — that puts healthy desks in X11.4's flow_stall queue",
  );
  // Reached-but-undated is a third thing again: outreach_log has no approval
  // timestamp, so the stage can be true with no date.
  assert.match(src, /REACHED BUT UNDATED/);
  assert.match(src, /status_semantics/, "the three-state rule must ship in the response, not only in a comment");
});

test("every query is bounded, and the bound is a named constant", () => {
  for (const [name, src] of [["activity", activitySrc()], ["flows", flowsSrc()]] as const) {
    const limits = [...src.matchAll(/\.limit\(([^)]*)\)/g)].map((m) => m[1].trim());
    const paged = [...src.matchAll(/\.range\(/g)].length;
    /*
     * Bounded OR paged — the two honest options, and which one is right depends
     * on what a short answer would mean.
     *
     * A display query is bounded and reports `truncated`: showing 100 of 500
     * timeline rows is fine as long as it says so. A P&C EXCLUSION cannot be
     * bounded at all, because a short denylist does not under-display, it
     * under-filters — and the route would then report that it had filtered.
     * Those queries page to exhaustion instead, so they carry no `.limit()`.
     */
    /*
     * The floor dropped from 3 to 1 when the four denylist scans moved into the
     * shared loader — they are still paged, just not in this file. The count is
     * a smoke test for "a bound got dropped", and `tests/ops-auth.test.ts`
     * carries the real rule (no ops route may cap a P&C exclusion, and every
     * `.limit()` guarded above db-max-rows is rejected).
     */
    assert.ok(
      limits.length + paged >= 1,
      `${name} has almost no bounded or paged queries — did a bound get dropped?`,
    );
    for (const l of limits) {
      assert.doesNotMatch(
        l, /^\d+$/,
        `${name} bounds a query with the literal ${l}; a magic number here is a bound nobody can find or test`,
      );
    }
    // And truncation is REPORTED. A page that silently ends is a page a reader
    // believes is complete.
    assert.match(src, /truncated|TRUNCATED|too narrow|window/, `${name} never mentions truncation`);
  }
  assert.match(activitySrc(), /const saturated = rows\.length >= scan;[\s\S]*truncated: saturated,/);
});

test("the envelope is unconditional — the empty response carries the same caveats", () => {
  const src = flowsSrc();
  // The zero-tenant branch is also where a well-formed but wrong uuid lands. A
  // short-circuit that drops the caveats is how "no match" reads as "empty
  // platform".
  assert.match(src, /count: 0,[\s\S]{0,200}\.\.\.envelope\(/);
  assert.equal((src.match(/\.\.\.envelope\(/g) ?? []).length, 2, "both exits must carry the envelope");
});

test("attribution coverage is withheld on a saturated read", () => {
  /*
   * The route already refuses a pre-exclusion total, because
   * `scanned − matched` counts the withheld entries exactly. Saturation handed
   * that number back anyway: when the scan saturates, `rows.length` IS `scan`
   * by definition, and `scan` is published in the envelope — so `scan − matched`
   * reconstructs precisely what the refusal protected, from two fields the
   * route volunteered.
   *
   * Dropping `matched` alone is not enough: `with_tenant + without_tenant` sums
   * back to it. The whole object goes, or none of it does.
   */
  const src = activitySrc();
  assert.match(src, /attribution: saturated \? null :/,
    "the entire attribution object must be withheld when the scan saturates — a partial withhold is reconstructible");
  assert.match(src, /attribution_withheld/, "the operator must be told why coverage is missing, not just shown a null");
  // And the reason must still hold: if `scan` ever stops being published, this
  // withholding can be revisited rather than kept as folklore.
  assert.match(src, /scan,/, "the envelope publishes `scan`, which is what makes the subtraction possible");
});
