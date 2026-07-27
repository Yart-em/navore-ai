import { test } from "node:test";
import assert from "node:assert/strict";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRequire } from "node:module";

/*
 * The repo's tsconfig is `jsx: "preserve"` because Next requires it, so tsx
 * compiles the components with the CLASSIC runtime — `React.createElement(…)`
 * against a bare `React` the component files never import. Putting React on
 * the global and then importing dynamically satisfies that without giving this
 * file its own build config: a test that needs a special tsconfig is a test
 * that stops being run.
 */
(globalThis as unknown as { React: typeof React }).React = React;
// `require`, not `import`: esbuild emits CJS here (top-level await is not
// available), and a hoisted `import` would run the component module BEFORE the
// assignment above.
const { OpsPayload } = createRequire(import.meta.url)("../components/OpsView") as {
  OpsPayload: (p: { tab: string; data: Record<string, unknown> }) => React.ReactElement;
};

/**
 * The cockpit renderer, tested by RENDERING it.
 *
 * ── why this file was rewritten ──────────────────────────────────────────────
 *
 * Its first version asserted against the component's SOURCE TEXT. A QA agent
 * then built a deliberately broken renderer — object bucket filtered to
 * nothing and never rendered, `isCaveat = /e/i` (which swallows `tenants`,
 * `entries`, `incidents`, so NO data renders at all), the title chain reduced
 * to `r.title || "row"`, `setData(stale)` restored immediately after the clear,
 * no key handler at all, and `JSON.stringify(...).slice(0, 80)` in both
 * helpers — and **all eleven tests passed**.
 *
 * They passed because a regex over source cannot tell code from a comment, and
 * every field name they looked for was present *in the comments explaining the
 * fix*. The tests were measuring my prose.
 *
 * So: no `readFileSync` in this file. Every assertion below renders a component
 * with a realistic payload and reads the markup. `createElement` rather than
 * JSX because the repo tsconfig is `jsx: "preserve"` for Next, and a test that
 * needs its own build config is a test that gets skipped.
 */

const strip = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

/**
 * The caveat banner's own markup, or null if it is absent.
 *
 * Balanced-tag extraction from the banner's opening div, so the assertion is
 * about what is INSIDE the banner rather than about what happens to sit within
 * N characters of it.
 */
function bannerOf(html: string): string | null {
  const at = html.indexOf('class="banner');
  if (at < 0) return null;
  const open = html.lastIndexOf("<div", at);
  let depth = 0;
  const tag = /<\/?div\b[^>]*>/g;
  tag.lastIndex = open;
  for (let m = tag.exec(html); m; m = tag.exec(html)) {
    depth += m[0].startsWith("</") ? -1 : 1;
    if (depth === 0) return strip(html.slice(open, m.index + m[0].length));
  }
  return strip(html.slice(open));
}
const render = (tab: string, data: Record<string, unknown>) =>
  strip(renderToStaticMarkup(createElement(OpsPayload, { tab, data } as never)));

/** The real top-level shape of GET /api/ops/anomalies, objects and all. */
const ANOMALIES = {
  view: "anomalies",
  incidents: [
    {
      id: "i1", detector: "worker_silent", subject: "release", severity: 3, count: 4,
      first_seen: "2026-07-26T02:10:00Z", last_seen: "2026-07-27T06:40:00Z", resolved_at: null,
      evidence: { runs_seen: 0, expected_every_min: 15 },
    },
  ],
  detectors: {
    ran: 11,
    undetermined: [{ detector: "worker_dry", reason: "one or more queue depths were unavailable" }],
    caveats: [{ detector: "rate", reason: "blind above the scan ceiling" }],
    not_implemented: [],
  },
  queue_depths: { ingest: 12, resolve: null, release: 0 },
  silence: "An empty incidents list means NO DETECTOR FIRED — it does not mean the platform is healthy.",
  private_exclusion:
    "Records a desk marked private are absent. This notice is unconditional and says nothing about whether anything was excluded.",
};

/** The real top-level shape of GET /api/ops/activity. */
const ACTIVITY = {
  view: "activity",
  entries: [{ action: "ops:view", at: "2026-07-27T06:42:11Z", by: "op_9f3", tenant_id: "t_114" }],
  chain: { status: "unverifiable", checked: 340, broken_at: null },
  attribution: { matched: 318, shown: 300, with_tenant: 291 },
  truncated: false,
};

test("a field the route returns as an object is RENDERED, key and value", () => {
  /*
   * `lists` took arrays and `scalars` took non-objects, so an object matched
   * neither bucket and was rendered nowhere. What that deleted: which detectors
   * could not be evaluated, whether the audit chain is intact or UNVERIFIABLE,
   * and all five pipeline panels — under a header promising that a failed read
   * is never rendered as a healthy system.
   */
  const out = render("anomalies", ANOMALIES);
  assert.match(out, /detectors/, "the detectors object must appear");
  assert.match(out, /worker_dry/, "the UNDETERMINED detector is the whole point of the object");
  // `undetermined` is an ARRAY OF OBJECTS whose `reason` is a full sentence.
  // It rendered as an uncapped run of raw JSON inside a 300px card — the one
  // field the object bucket was added for, arriving unreadable.
  assert.match(out, /queue depths were unavailable/, "the reason must be readable prose, not JSON");
  assert.ok(!/\{&quot;|\{"/.test(out), `raw JSON reached the screen: ${out.slice(0, 400)}`);
  assert.match(out, /queue_depths/);
  assert.match(out, /ingest/);

  const act = render("activity", ACTIVITY);
  assert.match(act, /chain/);
  assert.match(act, /unverifiable/, "the tamper signal must reach the screen");
  assert.match(act, /matched|318/, "attribution coverage must render");
});

test("the success half and the failure half are equally visible", () => {
  /*
   * The asymmetry was the damning part: a panel that SUCCEEDED returned an
   * object and vanished, while one that FAILED returned null — a scalar — and
   * rendered as trivia. Success invisible, failure as small print.
   */
  const ok = render("pipeline", { view: "pipeline", eval_canary: { ran: 4, passed: 4 } });
  assert.match(ok, /eval_canary/, "a panel that succeeded must be visible");
  assert.match(ok, /ran|4/);

  /*
   * A null panel means "this could not be established". It used to render as
   * `eval_canary: null` in the grey · -joined meta line — a failed panel
   * presented as trivia, beside actual trivia. It belongs with the other things
   * the view could not establish.
   */
  const failed = render("pipeline", { view: "pipeline", eval_canary: null, signals_hit_rate: null });
  assert.match(failed, /eval_canary/, "a panel that failed must be at least as visible");
  assert.match(failed, /not established/, "a null panel must say it could not be established");
  assert.ok(!/eval_canary: null/.test(failed), "a failed panel must not render as the word 'null'");

  /*
   * But a null the route WITHHELD on purpose is a decision, not a failure.
   * `/api/ops/activity` nulls `attribution` on a saturated read — because
   * `scan − matched` would count P&C-withheld entries exactly — and explains it
   * in `attribution_withheld`. Filing that under "could not establish"
   * misreports a deliberate act as a broken one.
   */
  const withheld = render("activity", {
    view: "activity", entries: [],
    attribution: null,
    attribution_withheld: "withheld on a saturated read: the difference would count excluded entries",
  });
  assert.match(withheld, /withheld on a saturated read/, "the explanation must render");
  assert.ok(
    !/attribution: not established/.test(withheld),
    "a deliberate withholding must not be reported as a failure to establish",
  );
});

test("a null value never crashes the payload render", () => {
  /*
   * `typeof null === "object"`, so treating null as non-empty without guarding
   * the object branch sends `Object.keys(null)` a null and takes down the whole
   * screen — every tab, not just the field. Found by the test above the moment
   * the null rule was introduced.
   */
  assert.doesNotThrow(() => render("pipeline", {
    view: "pipeline", a: null, b: { x: null }, c: [null], d: {}, e: [], f: undefined,
  }));
});

test("every row is titled by a field the route actually returns", () => {
  /*
   * `/api/ops/activity` returns {action, at, by}. The probe chain looked for
   * `actor`, never `action`, so EVERY row rendered titled with the literal
   * string "row" and no timestamp — N identical cards. The `body as T` class,
   * committed by the renderer written to avoid it.
   */
  const out = render("activity", ACTIVITY);
  assert.match(out, /ops:view/, "the row must be titled by its action");
  assert.ok(!/\brow\b/.test(out), `no row may fall through to the literal "row": ${out.slice(0, 300)}`);
  // `at` must be consumed by the header's relative-age chip, not printed raw.
  assert.ok(!/2026-07-27T06:42:11Z/.test(out), "the timestamp must render as an age, not a raw ISO string");
});

test("a structured value is rendered as its parts, never as cut JSON", () => {
  /*
   * A tenant row's `participation`, `desks`, `users` and `recent_actions` were
   * JSON.stringify'd and sliced at 140 chars, which put `needs_reconnect` —
   * which the route calls an operator-visible incident — inside an unreadable
   * blob. A later round found the same cut surviving at 80 chars one level
   * deeper, outside the old test's inspected slice.
   */
  const out = render("tenants", {
    view: "tenants",
    tenants: [{
      id: "t_1", name: "Desk A",
      participation: { allowed: false, inbox_connected: true, terms_accepted: false },
      channel_accounts: [{ id: "c1", needs_reconnect: true, provider: "gmail" }],
    }],
  });
  assert.match(out, /needs_reconnect/, "a nested operator-visible flag must survive rendering");
  assert.match(out, /terms_accepted/);
  assert.match(out, /gmail/, "a value two levels down must still be readable");
  // No JSON punctuation should survive anywhere — that is the signature of a
  // stringify-and-slice, at any depth and any width.
  assert.ok(!/\{&quot;|\{"/.test(out), `a raw JSON object reached the screen: ${out.slice(0, 300)}`);
});

test("an unconditional legal notice is NOT filed under 'could not establish'", () => {
  /*
   * The widened caveat regex stole `private_exclusion`, whose text ends
   * verbatim: "This notice is unconditional and says nothing about whether
   * anything was excluded." Rendering it under "What this view could not
   * establish" tells the operator that P&C exclusion DID occur — on four of
   * five tabs, on every single load.
   *
   * The previous version of this file pinned that mis-categorisation as a
   * requirement, which is worse than not testing it.
   */
  const html = renderToStaticMarkup(createElement(OpsPayload, { tab: "anomalies", data: ANOMALIES } as never));

  /*
   * The banner is EXTRACTED, not sliced at a character count.
   *
   * The first version did `html.slice(html.indexOf("could not establish"), … + 1200)`.
   * `indexOf` returns -1 when the banner is absent, so `slice(-1, 1199)` was the
   * last character of the document — meaning DELETING THE BANNER ENTIRELY made
   * this test pass. A QA agent proved that. And once the banner grew, the fixed
   * 1200-char window spilled into the notices card below it and started
   * reporting the notice as mis-filed when it was filed correctly. Both
   * failures come from measuring by offset instead of by element.
   */
  const banner = bannerOf(html);
  assert.ok(banner !== null, "the caveat banner must exist — this fixture has real caveats to report");
  assert.ok(
    !/unconditional/.test(banner),
    `an unconditional notice must not be presented as something the view could not establish: ${banner}`,
  );
  // It must still be ON the page — the fix is where it goes, not whether it goes.
  assert.match(strip(html), /unconditional/, "the notice must still be rendered somewhere");
});

test("a payload of nothing but objects does not render 'Nothing to show'", () => {
  const out = render("pipeline", { view: "pipeline", counts: { fixtures: 3 } });
  assert.ok(!/Nothing to show/.test(out), "the empty state must not fire while objects are present");
  assert.match(out, /counts/);
});

test("the recursion bound actually bounds", () => {
  /*
   * `depth >= 4` is a runaway stop for unversioned jsonb — `ops_incidents.facts`
   * and `source_refs` are not shape-checked anywhere. Removing the bound passed
   * every test, so nothing was holding it.
   */
  const deep = (n: number): unknown => (n === 0 ? "bottom" : { level: n, next: deep(n - 1) });
  const out = render("anomalies", { view: "anomalies", incidents: [{ id: "i", facts: deep(12) }] });
  assert.ok(!/bottom/.test(out), "a value 12 levels down must be summarised, not rendered");
  assert.match(out, /keys\)/, "the bound must announce itself as a shape summary");

  // A cycle must not hang or throw the render.
  const cyclic: Record<string, unknown> = { name: "loop" };
  cyclic.self = cyclic;
  assert.doesNotThrow(() => render("anomalies", { view: "anomalies", incidents: [{ id: "c", facts: cyclic }] }));
});

test("a value that SAYS it was truncated reaches the banner, whatever its key is called", () => {
  /*
   * `/api/ops/activity` puts the actionable sentence in `window`, not in a
   * caveat-named key: "TRUNCATED: … older matching activity exists beyond it.
   * Narrow with ?since=/?until=". The bare `truncated: true` flag reached the
   * banner; the sentence telling the operator what to DO about it sat in the
   * grey meta line. Disabling the value-based check passed every test.
   */
  const banner = bannerOf(renderToStaticMarkup(createElement(OpsPayload, {
    tab: "activity",
    data: {
      view: "activity", entries: [],
      window: "TRUNCATED: older matching activity exists beyond it. Narrow with ?since=/?until=",
    },
  } as never)));
  assert.ok(banner, "a truncated read must raise the banner");
  assert.match(banner, /Narrow with/, "the sentence that says what to do must be in the banner");
});

test("a caveat renders once, and never also as data", () => {
  const out = render("anomalies", ANOMALIES);
  const occurrences = (out.match(/An empty incidents list means NO DETECTOR FIRED/g) ?? []).length;
  assert.equal(occurrences, 1, "a notice printed twice teaches the reader to skim both");

  /*
   * NESTED caveats too. This assertion counted one top-level string, so it
   * could not see the live defect underneath it: `detectors.undetermined` was
   * promoted to the banner AND still rendered in full inside the `detectors`
   * card, because the card filtered on top-level classification only.
   */
  const twice = (out.match(/worker_dry/g) ?? []).length;
  assert.equal(twice, 1, `a promoted nested caveat must not also render in its card (${twice} occurrences)`);
  // The promotion itself must still have happened.
  assert.match(out, /detectors\.undetermined/, "the nested caveat belongs in the banner");
  // And the SIBLINGS of a promoted field must survive in the card.
  assert.match(out, /ran/, "promoting one field must not remove the rest of the object");
  assert.match(out, /11/);
});

test("a row that drops fields SAYS how many, and drops the least useful first", () => {
  /*
   * C1: `rest.slice(0, 12)` with no indicator. A pipeline worker row carries 16
   * fields, and the four it silently dropped were `error_tail`, `queue`,
   * `dry_last_run` and `degraded` — the per-worker error tail and the
   * claim-queue depth, on the tab whose whole purpose is worker health, while
   * the route shipped an envelope paragraph explaining a field the screen could
   * not show. `sparkline` (24 run objects) ate the budget and the cut landed
   * exactly before `queue`.
   */
  const worker = {
    worker: "release", cron_path: "/api/cron/release", schedule: "*/15 * * * *",
    cron_interval_minutes: 15, fires_per_matching_day: 96, status: "healthy",
    status_note: "ran on time", last_run: "2026-07-27T06:40:00Z", overdue_by_minutes: 0,
    silent_multiple: 0, sparkline: Array.from({ length: 24 }, (_, i) => ({ run: i, ok: true })),
    window: "24h", totals: { claimed: 10, processed: 10 },
    error_tail: { errors: [{ at: "2026-07-27T05:00:00Z", error: "upsert conflict" }], total: 1 },
    queue: { depth: 42, bound: "exact" },
    dry_last_run: false, degraded: ["queue depth unavailable"],
  };
  const out = render("pipeline", { view: "pipeline", workers: [worker] });

  // The two that used to fall off the end.
  assert.match(out, /queue/, "the claim-queue depth must reach the screen");
  // The error STRING, not a "(2 keys)" summary — a depth bound set one level
  // too shallow swallowed exactly the field an operator opens this card for.
  assert.match(out, /upsert conflict/, "the per-worker error text must reach the screen, not a shape summary");
  assert.match(out, /42/, "the claim-queue depth must be the number, not a summary");
  /*
   * UNCONDITIONAL. This assertion used to be `if (/more field/.test(out))
   * assert.match(out, /\+\d+ more field/)` — guarded by its own precondition,
   * so deleting the indicator made the `if` false and the test passed,
   * restoring the silent `slice(0, 12)` it was written for. The fixture below
   * is built to guarantee a drop, so the indicator must be there.
   */
  const wide = { worker: "release", ...Object.fromEntries(
    Array.from({ length: 30 }, (_, i) => [`f${String(i).padStart(2, "0")}`, i]),
  ) };
  const dropped = render("pipeline", { view: "pipeline", workers: [wide] });
  assert.match(dropped, /\+\d+ more field/, "a card that drops fields must say how many");

  /*
   * And ORDERING, asserted by position rather than by proximity. The old check
   * was `!/sparkline[\s\S]{0,40}queue/`, which could never fail: sparkline
   * renders ~200 characters of run objects, so `queue` was never within 40 of
   * it. Neutering the rank function entirely passed.
   */
  const qi = out.indexOf("queue");
  const si = out.indexOf("sparkline");
  assert.ok(qi >= 0, "the claim-queue depth must render");
  // `sparkline` is 24 run objects. It may legitimately be the field that gets
  // dropped — that is the ordering working. What must never happen is the
  // reverse: bulk series present while an operational field is cut.
  assert.ok(si < 0 || qi < si, "operational fields come before bulk series, or the series is what gets dropped");
});

test("a caveat-named key with a falsy value is reported, not silently dropped", () => {
  // L1: `truncated: false` and `degraded: []` matched the caveat name but were
  // empty, so they fell out of every bucket and rendered nowhere.
  const out = render("activity", { view: "activity", entries: [], truncated: false, degraded: [] });
  assert.match(out, /clear/, "an empty caveat must be reported as clear, not vanish");
  assert.match(out, /truncated/);
});

test("the nested 'could not establish' facts reach the banner, not just a card", () => {
  /*
   * Classification was TOP-LEVEL ONLY, so the two facts that most need the
   * banner never got there:
   *   `detectors.undetermined` — which detectors could not be evaluated at all
   *   `chain.status: "unverifiable"` — the audit-chain tamper signal, which is
   *   the entire reason the activity tab exists
   * Both rendered as one field inside an object card, which the file's own
   * docstring calls the way a caveat stops being read.
   */
  const anomalies = bannerOf(renderToStaticMarkup(
    createElement(OpsPayload, { tab: "anomalies", data: ANOMALIES } as never),
  ));
  assert.ok(anomalies, "the banner must exist");
  assert.match(anomalies, /undetermined/, "an undetermined detector must reach the banner");
  assert.match(anomalies, /worker_dry/, "and name the detector, readably");
  assert.ok(!/\[\{|\{&quot;/.test(anomalies), `the banner must not contain raw JSON: ${anomalies}`);

  const activity = bannerOf(renderToStaticMarkup(
    createElement(OpsPayload, { tab: "activity", data: ACTIVITY } as never),
  ));
  assert.ok(activity, "the activity banner must exist");
  assert.match(activity, /unverifiable/, "the tamper signal must reach the banner");
});

test("an array-valued caveat renders as text, never as JSON", () => {
  /*
   * `degraded` (pipeline) and `write_errors` (anomalies) are ARRAYS that match
   * the caveat rule, and `fmt` used to JSON.stringify them into the banner —
   * escaped quotes and all — for the single most important field on the
   * pipeline tab. The test written to catch this checked only for `{"`, never
   * `["`, so the defect passed the assertion meant for it.
   */
  const banner = bannerOf(renderToStaticMarkup(createElement(OpsPayload, {
    tab: "pipeline",
    data: {
      view: "pipeline", ok: false,
      degraded: ['release: queue depth: connection reset', 'eval_canary: relation "eval_runs" does not exist'],
    },
  } as never)));
  assert.ok(banner, "a degraded pipeline must show a banner");
  assert.match(banner, /connection reset/, "the failure text must be readable");
  assert.ok(!/\[&quot;|\["/.test(banner), `a JSON array reached the banner: ${banner}`);
  assert.ok(!/\\&quot;|\\"/.test(banner), `escaped quotes reached the banner: ${banner}`);
});

test("an unconditional envelope paragraph is a notice, not a caveat", () => {
  /*
   * `tenant_filter_caveat` and `attribution_caveat` are NAMED "caveat" but ship
   * in the UNCONDITIONAL envelope — they describe the ledger's permanent shape.
   * Left in the caveat bucket they fired "What this view could not establish"
   * on every single activity and tenants load: the always-shouting banner this
   * taxonomy exists to prevent, reproduced by key naming instead of by regex.
   */
  const html = renderToStaticMarkup(createElement(OpsPayload, {
    tab: "activity",
    data: {
      view: "activity", entries: [],
      tenant_filter_caveat: "audit rows carry no tenant column; this filter reads tool_call",
      attribution_caveat: "coverage is measured after the exclusion",
      window: "the last 24 hours",
    },
  } as never));
  assert.equal(bannerOf(html), null, "a payload with only unconditional prose must not raise a caveat banner");
  assert.match(strip(html), /How to read this view/, "it belongs in the notices region");
  assert.match(strip(html), /the last 24 hours/, "envelope prose must not fall into the grey meta line");
});

test("the banner formatter is plain(), and plain() has its own bounds", () => {
  /*
   * `fmt` could use `String(v)` instead of `plain(v)` and stay green: the array
   * test written for this checks for the JSON SIGNATURE (`["`, escaped quotes)
   * and `String(["a","b"])` is `"a,b"` — no signature, still wrong. On an
   * OBJECT it is `[object Object]`, in the caveat banner, for `degraded` — the
   * single most important field on the pipeline tab.
   *
   * And `plain`'s own depth bound was removable while `Value`'s was held, so a
   * cyclic or deeply-nested caveat value recursed until the render died. These
   * are different code paths; testing one proves nothing about the other.
   */
  const objectValued = render("pipeline", {
    view: "pipeline",
    degraded: { release: "queue depth: connection reset", eval_canary: "relation does not exist" },
  });
  assert.ok(!/\[object Object\]/.test(objectValued), `fmt must go through plain(): ${objectValued.slice(0, 200)}`);
  assert.match(objectValued, /connection reset/, "and the failure text must survive it");

  // plain()'s depth bound, exercised through a CAVEAT key so it is `fmt` doing
  // the work rather than `Value`.
  const deep = (n: number): unknown => (n === 0 ? "bottom" : { level: n, next: deep(n - 1) });
  const deepOut = render("pipeline", { view: "pipeline", degraded: deep(12) });
  assert.ok(!/bottom/.test(deepOut), "plain() must bound its own recursion, not rely on Value's");

  // A cycle must not take the render down.
  const cyclic: Record<string, unknown> = { note: "loop" };
  cyclic.self = cyclic;
  assert.doesNotThrow(() => render("pipeline", { view: "pipeline", degraded: cyclic }));

  // And plain()'s caps, which were also removable.
  const many = render("pipeline", {
    view: "pipeline", degraded: Array.from({ length: 40 }, (_, i) => `err${i}`),
  });
  /*
   * The COUNT of what rendered, not just the presence of the marker. The cap
   * and the message were two independent numbers, so raising the cap alone
   * left "+32 more" claiming items had been dropped that were in fact all
   * rendered — a truncation notice that does not match the truncation, which
   * is a false statement about how much the reader is missing.
   */
  assert.match(many, /\+32 more/, "plain() must cap a long array and say how much it dropped");
  const rendered = (many.match(/err\d+/g) ?? []).length;
  assert.equal(rendered, 8, `the cap and the "+N more" figure must agree — ${rendered} items rendered`);
  const wide = render("pipeline", {
    view: "pipeline",
    degraded: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i])),
  });
  assert.match(wide, /\+18 more/, "and cap a wide object the same way");
});
