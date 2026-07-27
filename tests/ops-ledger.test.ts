import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  projectLedger, projectTenantActions, projectApprovalIndex, privateDenylist, tenantOfRow,
  loadPrivateDenylist, PRIVATE_ROW_TABLES, rowExcluded,
} from "../lib/ops/auth";
import { readdirSync } from "node:fs";

/**
 * The ledger exclusion, tested by RUNNING it.
 *
 * An adversarial round changed
 *
 *     if (isPrivateDerivative(raw, denylist)) continue;
 *   → if (false && isPrivateDerivative(raw, denylist)) continue;
 *
 * in all THREE ledger routes, and the entire 1121-test suite stayed green. The
 * only guard was `assert.match(src, /isPrivateDerivative\(/)` — a grep for the
 * identifier, which that edit preserves. Emptying the denylist by REPLACING the
 * call WAS caught; keeping the call and neutering it was not.
 *
 * That asymmetry is the lesson: a grep proves a name is present, never that it
 * is obeyed. So the projection moved into `lib/ops/auth.ts` and this file calls
 * it.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const THREAD = "11111111-1111-4111-8111-111111111111";
const FIXTURE = "22222222-2222-4222-8222-222222222222";

const row = (actor: string, toolCall: Record<string, unknown>) => ({
  actor, created_at: "2026-07-27T06:00:00Z", tool_call: toolCall,
});

test("a P&C-flagged row is ABSENT from the projection, not merely unlabelled", () => {
  const deny = privateDenylist([{ id: THREAD, linked_refs: { fixture_id: FIXTURE } }]);
  const rows = [
    row("chat:turn", { via_thread_id: THREAD, tenant_id: "t1" }),
    row("voyage:create", { fixture_id: FIXTURE, tenant_id: "t1" }),
    row("estimate:run", { tenant_id: "t1", actor: "u1" }),
  ];
  const out = projectLedger(rows, deny, 100);
  assert.equal(out.entries.length, 1, "both flagged rows must be gone");
  assert.equal(out.entries[0].action, "estimate:run");
  const serialised = JSON.stringify(out);
  assert.ok(!serialised.includes(THREAD), "no trace of the flagged thread may survive");
  assert.ok(!serialised.includes(FIXTURE), "nor of a row reached through its linked_refs");
});

test("the counters count SURVIVORS — a withheld row never reaches them", () => {
  /*
   * `matched` and `shown` are both published. If `matched++` runs before the
   * exclusion, `matched − shown` becomes an EXACT count of P&C-withheld
   * entries — the arithmetic channel the activity route spends 25 lines
   * explaining that it closes. Nothing enforced the one line ordering that
   * closes it, and swapping the two lines was green.
   */
  const deny = privateDenylist([{ id: THREAD }]);
  const rows = [
    row("a", { via_thread_id: THREAD, tenant_id: "t1" }),
    row("b", { via_thread_id: THREAD, tenant_id: "t1" }),
    row("c", { tenant_id: "t1" }),
  ];
  const out = projectLedger(rows, deny, 100);
  assert.equal(out.matched, 1, "matched must count only rows that survived the exclusion");
  assert.equal(out.entries.length, 1);
  assert.equal(
    out.matched - out.entries.length, 0,
    "matched − shown must not reveal how many rows were withheld",
  );
  assert.equal(out.withTenant, 1, "attribution counters are derived after the exclusion too");
});

test("an empty denylist withholds nothing, and a full one withholds everything", () => {
  const rows = [row("a", { via_thread_id: THREAD }), row("b", { tenant_id: "t1" })];
  assert.equal(projectLedger(rows, new Set(), 100).entries.length, 2);
  assert.equal(projectLedger(rows, privateDenylist([{ id: THREAD }]), 100).entries.length, 1);
});

test("the display limit truncates ENTRIES without distorting the counters", () => {
  const rows = Array.from({ length: 10 }, (_, i) => row(`a${i}`, { tenant_id: "t1" }));
  const out = projectLedger(rows, new Set(), 3);
  assert.equal(out.entries.length, 3, "the page limit applies to what is shown");
  assert.equal(out.matched, 10, "and not to what was counted");
});

test("a row whose action IS a P&C claim is excluded whatever ids it carries", () => {
  // The cascade behind `market:private_flag` can partially fail, which would
  // leave the id scan with nothing to match on.
  const out = projectLedger([row("market:private_flag", { tenant_id: "t1" })], new Set(), 100);
  assert.equal(out.entries.length, 0, "the action alone is disqualifying");
});

test("tenant attribution comes from the payload, and a missing one is null not a guess", () => {
  assert.equal(tenantOfRow({ tool_call: { tenant_id: "t9" } }), "t9");
  assert.equal(tenantOfRow({ tool_call: { tenant_id: "" } }), null);
  assert.equal(tenantOfRow({ tool_call: {} }), null);
  assert.equal(tenantOfRow({}), null);
  assert.equal(tenantOfRow({ tool_call: "not-an-object" }), null);
});

test("all three ledger routes go through the tested projection", () => {
  /*
   * The one source assertion here, and it exists only to keep the tested code
   * and the shipped code the same code. Without it the projection could be
   * correct and unused.
   */
  const activity = readFileSync(join(ROOT, "app/api/ops/activity/route.ts"), "utf8");
  assert.match(activity, /projectLedger\(rows, denylist, limit\)/,
    "the activity timeline must use the tested projection rather than an inline loop");
});

test("the TENANTS tab excludes before it derives anything from a row", () => {
  /*
   * `projectLedger` covered the activity timeline only, so tenants kept an
   * inline loop — and neutering ITS exclusion, or moving it below the
   * tenant/bucket derivation, was still green. A timestamp derived from a
   * withheld entry is that entry leaking: "this broker was active at 03:12" is
   * exactly the metadata a P&C clause covers.
   */
  const deny = privateDenylist([{ id: THREAD }]);
  const rows = [
    row("chat:turn", { via_thread_id: THREAD, tenant_id: "t1" }),
    row("estimate:run", { tenant_id: "t1" }),
    row("estimate:run", { tenant_id: "t2" }),
    row("estimate:run", { tenant_id: "other" }),
  ];
  const out = projectTenantActions(rows, deny, ["t1", "t2"], 10);
  assert.deepEqual([...out.keys()].sort(), ["t1", "t2"], "a tenant outside the page must not appear");
  assert.equal(out.get("t1")!.length, 1, "the flagged row must not reach the bucket");
  assert.ok(!JSON.stringify([...out]).includes(THREAD));

  // The per-tenant cap bounds the bucket, and the exclusion still runs first.
  const many = Array.from({ length: 8 }, () => row("estimate:run", { tenant_id: "t1" }));
  assert.equal(projectTenantActions(many, new Set(), ["t1"], 3).get("t1")!.length, 3);
  // A row with no tenant is attributable to nobody and must be dropped, not
  // guessed into the first bucket.
  assert.equal(projectTenantActions([row("x", {})], new Set(), ["t1"], 3).size, 0);
});

test("the FLOWS approval index excludes first, and keeps the EARLIEST date", () => {
  /*
   * Two rules, both previously unpinned. Flipping "first entry wins" to
   * last-wins let a re-approval after a status flip overwrite the original
   * approval date, which the comment it replaced explicitly forbids.
   */
  const deny = privateDenylist([{ id: THREAD }]);
  const rows = [
    { actor: "outreach:approve", created_at: "2026-07-01T00:00:00Z", tool_call: { outreach_id: "o1" } },
    { actor: "outreach:approve", created_at: "2026-07-09T00:00:00Z", tool_call: { outreach_id: "o1" } },
    { actor: "outreach:approve", created_at: "2026-07-05T00:00:00Z", tool_call: { outreach_id: "o2", via_thread_id: THREAD } },
  ];
  const idx = projectApprovalIndex(rows, deny);
  assert.equal(idx.get("o1"), "2026-07-01T00:00:00Z", "a re-approval must not overwrite the original date");
  assert.equal(idx.has("o2"), false, "a P&C-flagged approval must not be indexed at all");
});

test("no ops route asks for the rows it is NOT trying to exclude", () => {
  /*
   * `.eq("private", true)` → `.eq("private", false)` survived in the flows
   * denylist loader, and it is the worst mutation in the round: the denylist
   * becomes the set of NON-private rows, so the exclusion filters out
   * everything EXCEPT the flagged deals, while the envelope reports that it
   * held.
   */
  /*
   * `lib/ops/auth.ts` is in scope because the denylist loaders MOVED there —
   * and the `seen >= 4` floor below is what caught that: the scan silently
   * dropped from 7 matches to 5 when they left `app/api/ops`, which is exactly
   * how a lint goes blind without going red.
   */
  const files = [
    ...(readdirSync(join(ROOT, "app/api/ops"), { recursive: true, withFileTypes: true } as never) as unknown as
      { name: string; parentPath: string }[]).filter((f) => f.name === "route.ts"),
    { name: "auth.ts", parentPath: join(ROOT, "lib/ops") },
  ];
  let seen = 0;
  for (const f of files) {
    const src = readFileSync(join(f.parentPath, f.name), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    for (const m of src.matchAll(/\.eq\("private",\s*([^)]+)\)/g)) {
      seen++;
      assert.equal(
        m[1].trim(), "true",
        `${f.parentPath}/${f.name} selects private=${m[1].trim()} for an exclusion — that inverts the denylist ` +
        `into the set of rows a desk did NOT flag, so the filter removes everything except the flagged deals`,
      );
    }
  }
  /*
   * The floor tracks the real topology, and it has moved three times: 7 when
   * every route carried its own loader, 5 when the paging moved to lib/, and 2
   * now that the four near-identical loaders are ONE — `loadPrivateDenylist`'s
   * shared `scoped()` plus the anomalies evidence scan. Each drop was caught by
   * this assertion rather than by a review, which is the entire point of having
   * a floor.
   *
   * Two is thin, and it is not what protects the exclusion: the behavioural
   * tests above build the denylist from a fake database, and the wiring test
   * below pins every route's denylist to the loader's result. This one only
   * catches an inverted predicate.
   */
  assert.ok(seen >= 2, `expected the P&C exclusion queries to be found, saw ${seen} — this scan has gone blind`);
});

test("no guard anywhere is short-circuited by a literal", () => {
  /*
   * The shape that defeated every grep in this codebase:
   *   if (false && isPrivateDerivative(raw, denylist)) continue;
   * The identifier is still present, so every `assert.match(src, /name\(/)`
   * stays green while the guard does nothing. There are no legitimate uses of
   * this pattern in the tree, so it is simply banned.
   */
  const roots = ["app", "lib", "components", "tools"];
  const offenders: string[] = [];
  const walk = (d: string): string[] =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.name === "node_modules" || e.name.startsWith(".") ? []
      : e.isDirectory() ? walk(join(d, e.name))
      : /\.tsx?$/.test(e.name) ? [join(d, e.name)] : []);
  for (const r of roots) {
    for (const f of walk(join(ROOT, r))) {
      const code = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
      /*
       * Widened three times, each after a round walked straight past it:
       * `0 &&`, then `length === -1`, then `!true &&` and `false as boolean`.
       * That history is the argument for the sentence below, not against it. This is a TRIPWIRE, not a guarantee — it can only ever catch
       * the spellings it enumerates, and the durable answer is the behavioural
       * tests above that call the projections and the denylist loader. It is
       * kept because the one spelling it started with was the one actually used
       * against this codebase, twice.
       */
      /*
       * The zero must be a STANDALONE literal. A first attempt at widening this
       * matched the `0` in `p.cargoes.length > 0 &&` across six healthy files —
       * the fourth over-broad lint this session, and the shape that gets a good
       * rule deleted. The lookbehind excludes anything that makes the zero the
       * right-hand side of a comparison or an expression.
       *
       * This is a TRIPWIRE, not a guarantee: it can only catch the spellings it
       * enumerates. The durable answer is the behavioural tests above, which
       * call the projections and the denylist loader. It is kept because the
       * one spelling it started with is the one actually used against this
       * codebase, twice.
       */
      const m = /(false(\s+as\s+\w+)?\)?\s*&&|&&\s*\(?false\b|!true\)?\s*&&|&&\s*!true\b|!1\s*&&|\|\|\s*\(?true\b|if\s*\(\s*\(?(?:false|0|!true)(\s+as\s+\w+)?\)?\s*\)|(?<![>=<!+\-*/%\w.$]\s{0,4})0\s*&&)/.exec(code);
      if (m) offenders.push(`${f.slice(ROOT.length + 1)}: ${m[0].trim()}`);
    }
  }
  assert.deepEqual(offenders, [], `a guard is disabled by a constant:\n  ${offenders.join("\n  ")}`);
});

test("the denylist is BUILT from the database, not merely constructed empty", async () => {
  /*
   * The last untested link in the exclusion chain, and the one that made every
   * other guarantee vacuous:
   *
   *   return privateDenylist(threads.slice(0, 0), flagged.slice(0, 0));
   *
   * was green in every route. So was the softer `const flagged: string[] = []`,
   * which is WORSE — it discloses some flagged deals while looking correct.
   * Both leave every `.eq("private", true)` intact and contain no literal
   * short-circuit, so both lints pass, and `projectLedger` does its job
   * perfectly on an empty Set.
   */
  const T = "aaaaaaaa-1111-4111-8111-111111111111";
  const NEG = "bbbbbbbb-2222-4222-8222-222222222222";
  const FIX = "cccccccc-3333-4333-8333-333333333333";
  const seen: { table: string; filters: Record<string, unknown> }[] = [];
  const exhausted = new Set<string>();

  const db = {
    from(table: string) {
      const filters: Record<string, unknown> = {};
      let selected: string | undefined;
      seen.push({ table, filters });
      /*
       * The fake returns ONLY THE COLUMNS ASKED FOR.
       *
       * It used to return `{id, linked_refs}` for chat_threads whatever
       * `.select()` requested, so dropping `linked_refs` from the select list
       * was invisible here — while in production PostgREST returns only `id`
       * and every negotiation, fixture, cargo order and estimate reached
       * through a flagged thread's linked_refs drops off the denylist. A stub
       * that ignores the query is a stub that cannot see a query regression.
       */
      const full: Record<string, Record<string, unknown>[]> = {
        chat_threads: [{ id: T, linked_refs: { negotiation_id: NEG } }],
        fixtures: [{ id: FIX }],
      };
      const project = (r: Record<string, unknown>) => {
        const cols = (selected ?? "").split(",").map((c) => c.trim()).filter(Boolean);
        if (cols.length === 0 || cols.includes("*")) return r;
        return Object.fromEntries(cols.filter((c) => c in r).map((c) => [c, r[c]]));
      };
      const chain: Record<string, unknown> = {};
      const self = () => chain;
      chain.select = (cols: string) => { selected = cols; return chain; };
      chain.order = self; chain.limit = self;
      chain.eq = (k: string, v: unknown) => { filters[k] = v; return chain; };
      chain.in = (k: string, v: unknown) => { filters[k] = v; return chain; };
      chain.gt = self;
      /*
       * Exhaustion tracked per TABLE, not per `from()` call: the loader builds
       * a fresh query object for every page, so a per-call flag re-serves page
       * one forever. The pager's ascending-cursor check caught that
       * immediately — the fake was the thing that was wrong, and the guard said
       * so precisely.
       */
      chain.then = (res: (v: unknown) => unknown) => {
        const data = exhausted.has(table) ? [] : (full[table] ?? []).map(project);
        exhausted.add(table);
        return res({ data, error: null });
      };
      return chain;
    },
  };

  const deny = await loadPrivateDenylist(db as never, { tenantId: "t1" });

  assert.ok(deny.has(T.toLowerCase()), "the flagged thread itself must be on the denylist");
  assert.ok(deny.has(NEG.toLowerCase()), "and everything its linked_refs cascade to");
  assert.ok(deny.has(FIX.toLowerCase()), "and rows flagged directly, with no thread at all");

  // Every cascade table must actually be read — dropping one silently stops
  // excluding a whole class of flagged row.
  for (const t of ["chat_threads", ...PRIVATE_ROW_TABLES]) {
    assert.ok(seen.some((x) => x.table === t), `${t} was never scanned — its flagged rows are not excluded`);
  }
  // And each scan must select the FLAGGED rows, scoped to the caller.
  for (const x of seen) {
    assert.equal(x.filters.private, true, `${x.table} did not filter on private=true`);
    assert.equal(x.filters.tenant_id, "t1", `${x.table} was not scoped to the asking tenant`);
  }
});

test("every ops route's denylist IS the loaded one", () => {
  /*
   * The unit was closed and the WIRING was left. At all four call sites,
   *
   *     const denylist = await loadPrivateDenylist(db, …)
   *   → const denylist = new Set<string>()
   *
   * was green. No literal short-circuit, no `.eq("private", …)` change — both
   * lints pass, `loadPrivateDenylist` is perfect and simply not called, and
   * every projection does its job faithfully on nothing. Every P&C-flagged deal
   * becomes visible in a cross-tenant operator view while every envelope
   * reports the exclusion held.
   *
   * This is a source assertion and it is narrow on purpose: it pins the one
   * line that binds a tested loader to a tested projection. The pieces on
   * either side of it are covered behaviourally above.
   */
  const routes = (readdirSync(join(ROOT, "app/api/ops"), { recursive: true, withFileTypes: true } as never) as unknown as
    { name: string; parentPath: string }[]).filter((f) => f.name === "route.ts");
  assert.ok(routes.length >= 4, `expected the ops routes, saw ${routes.length}`);

  let bound = 0;
  for (const f of routes) {
    const src = readFileSync(join(f.parentPath, f.name), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    if (!/\bdenylist\b/.test(src)) continue;
    const name = f.parentPath.slice(ROOT.length + 1);
    assert.match(
      src, /const denylist = await loadPrivateDenylist\(/,
      `${name}: its denylist is not the awaited loader result — it can be an empty Set with every ` +
      `\`.eq("private", true)\` intact, and nothing else in the suite would notice`,
    );
    bound++;
  }
  assert.ok(bound >= 4, `expected 4 ops routes to build a denylist, saw ${bound} — this scan has gone blind`);
});

test("the FLOWS funnel excludes a flagged row by any id column it carries", () => {
  /*
   * A fourth inline copy of the exclusion rule lived in the flows route, and
   * nothing called it — so `if (!true && excluded(…)) continue;` and dropping
   * the `.filter()` outright were both green. `!true &&` is also a spelling the
   * short-circuit lint does not enumerate, which is exactly why that lint's
   * comment calls itself a tripwire.
   *
   * The funnel counts every stage of every desk's pipeline, so a dead exclusion
   * here reports P&C-flagged deals as ordinary throughput.
   */
  const ID = "aaaaaaaa-1111-4111-8111-111111111111";
  const CARGO = "bbbbbbbb-2222-4222-8222-222222222222";
  const deny = privateDenylist([], [ID, CARGO]);

  assert.equal(rowExcluded({ id: ID }, ["id"], deny), true, "flagged by its own id");
  assert.equal(rowExcluded({ id: "other", cargo_order_id: CARGO }, ["id", "cargo_order_id"], deny), true,
    "or by a linked id the cascade reached");
  assert.equal(rowExcluded({ id: "other" }, ["id", "cargo_order_id"], deny), false, "an unflagged row passes");

  // Case cannot decide it — ids arrive from route params and worker payloads.
  assert.equal(rowExcluded({ id: ID.toUpperCase() }, ["id"], deny), true);

  // A key the caller does not name is not consulted: the caller decides which
  // columns of ITS row are ids, and a row carrying a flagged id under an
  // unlisted key must not be excluded by accident.
  assert.equal(rowExcluded({ other_id: ID }, ["id"], deny), false);

  // An empty denylist excludes nothing — and must not throw on odd shapes.
  assert.equal(rowExcluded({ id: ID }, ["id"], new Set()), false);
  assert.equal(rowExcluded({ id: 42, nested: { id: ID } }, ["id", "nested"], deny), false);

  // And the route must use the shared, tested rule rather than a local copy.
  const flows = readFileSync(join(ROOT, "app/api/ops/flows/route.ts"), "utf8");
  assert.match(flows, /rowExcluded\(/, "the funnel must use the shared exclusion");
  assert.ok(!/function excluded\(/.test(flows), "and must not keep a private copy of it");
});
