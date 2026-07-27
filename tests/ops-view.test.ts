import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The cockpit RENDERER — the half a route's honesty cannot survive without.
 *
 * Every finding pinned here came from one QA round, and they share a shape:
 * the four ops routes were careful to report what they could not establish,
 * and the screen in front of them dropped exactly those fields on the floor.
 * A route that says "this detector could not be evaluated" and a renderer that
 * shows nothing is worse than either alone, because the operator reads a short
 * list as "nothing is wrong".
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

test("object-valued fields are rendered — the 'could not establish' half", () => {
  /*
   * `lists` took only arrays and `scalars` took only non-objects, so an object
   * value matched NEITHER bucket and was rendered nowhere, with no trace.
   * What lived in those objects:
   *
   *   anomalies → detectors.undetermined  (which detectors could not run)
   *   activity  → chain                   (intact / broken / UNVERIFIABLE)
   *   pipeline  → release_lag, eval_canary, signals_hit_rate, position_checks
   *
   * The asymmetry was the damning part: a panel that SUCCEEDED returned an
   * object and vanished, while one that FAILED returned null — a scalar — and
   * rendered as trivia in the grey meta line. Success invisible, failure as
   * small print, under a header promising "a failed read is never rendered as
   * a healthy system".
   */
  const v = read("components/OpsView.tsx");
  assert.match(v, /const objects = Object\.entries\(data\)/, "objects must have their own bucket");
  assert.match(
    v, /typeof v === "object" && !Array\.isArray\(v\)/,
    "the object bucket must be the complement of lists and scalars, not another filter",
  );
  assert.match(v, /objects\.map\(/, "the object bucket must actually be rendered");
  // The empty state must account for objects too, or a payload of nothing but
  // objects renders "Nothing to show" above its own content.
  assert.match(
    v, /lists\.length === 0 && objects\.length === 0/,
    "the empty state must not fire while objects are present",
  );
});

test("failure-shaped keys reach the caveat banner, not the grey meta line", () => {
  const v = read("components/OpsView.tsx");
  const m = v.match(/const isCaveat = \(k: string\) =>\s*(\/[^\n]*\/i)/);
  assert.ok(m, "isCaveat must remain a single named predicate");
  const re = new RegExp(m[1].slice(1, -2), "i");
  // pipeline's `degraded` means "at least one sub-query failed" and was
  // rendering identically to `stage_order`.
  for (const k of ["degraded", "undetermined", "not_implemented", "private_exclusion", "errors"]) {
    assert.ok(re.test(k), `"${k}" announces a failure and must be promoted to the caveat banner`);
  }
});

test("the row header probes the fields the routes actually return", () => {
  /*
   * `/api/ops/activity` returns {action, at, by, tenant_id}. The title chain
   * probed `actor` and not `action`, so EVERY row in that tab rendered titled
   * with the literal string "row"; the timestamp chain probed `created_at` and
   * not `at`, so none had an Age chip. N identical cards headed "row".
   *
   * This is the `body as T` failure class the component's own header warns
   * about, committed by the renderer written to avoid it — the probe chain was
   * a guess at the shape, and nothing failed when the guess was wrong.
   */
  const v = read("components/OpsView.tsx");
  const title = v.slice(v.indexOf("const title ="), v.indexOf("const when ="));
  assert.match(title, /r\.action/, "activity rows are keyed `action`");
  const when = v.slice(v.indexOf("const when ="), v.indexOf("const shown"));
  assert.match(when, /"at"/, "activity rows carry their timestamp as `at`");

  // Anything shown in the header must be excluded from the body, or it prints
  // twice — once as a relative chip and once as a raw ISO string.
  const shown = v.slice(v.indexOf("const shown = new Set(["), v.indexOf("const rest ="));
  for (const k of ["action", "at", "first_seen"]) {
    assert.match(shown, new RegExp(`"${k}"`), `${k} renders in the header and must not repeat in the body`);
  }
});

test("structured values are not cut mid-token at a fixed width", () => {
  /*
   * A tenant row's `participation`, `desks`, `users`, `channel_accounts` and
   * `recent_actions` were JSON.stringify'd and sliced to 140 chars, which put
   * `needs_reconnect` — which the route itself calls an operator-visible
   * incident — inside an unreadable blob.
   */
  const v = read("components/OpsView.tsx");
  const body = v.slice(v.indexOf("function OpsRow"));
  assert.ok(
    !/JSON\.stringify\(v\)\.slice\(0, 140\)/.test(body),
    "row values must be rendered structurally, not truncated as JSON",
  );
  assert.match(body, /ValueList|ObjectLines/, "arrays and objects need a real renderer");
});

test("switching tabs does not show the previous tab's payload", () => {
  /*
   * The placeholder was gated `loading && !data` and `data` was never cleared,
   * so a new tab's copper chip and icon sat above the OLD tab's rows for the
   * whole fetch. The anomalies route runs a full detection cycle at up to 60s,
   * so that window is a minute wide with nothing marking it stale.
   */
  const v = read("components/OpsView.tsx");
  assert.match(v, /keepData/, "load must distinguish a tab switch from a refresh");
  assert.match(v, /if \(!keepData\) \{ setData\(null\); setError\(null\); \}/);
  assert.match(v, /load\(tab, true\)/, "Refresh keeps its data; only a tab switch clears");
});

test("the header does not state an absolute the routes qualify", () => {
  /*
   * It read "anything a desk has marked private is absent entirely rather than
   * redacted". `flows/route.ts` says the opposite for two stages: `messages`
   * and `evidence_facets` carry no private flag and no thread link, so those
   * dates come from unfiltered rows. The screen stated the strong version and
   * the route's own correction landed in the grey scalar line.
   */
  const v = read("components/OpsView.tsx");
  const header = v.slice(v.indexOf('<p className="sub">'), v.indexOf("</p>"));
  assert.match(header, /except where a route says otherwise|Read the caveats/i,
    "the header must defer to the per-route caveats rather than overriding them");
  assert.ok(
    !/anything a desk has marked\s+private is absent entirely/.test(header.replace(/\s+/g, " ")),
    "the unqualified absolute must not return",
  );
});

test("the tablist owns only tabs, and arrows move between them", () => {
  const v = read("components/OpsView.tsx");
  const tablist = v.slice(v.indexOf('role="tablist"'), v.indexOf("</div>", v.indexOf('role="tablist"')));
  assert.ok(!/className="btn quiet"/.test(tablist), "Refresh is not a tab and must live outside the tablist");
  assert.match(v, /aria-controls="opspanel"/);
  assert.match(v, /role="tabpanel"/, "aria-controls must resolve to a real panel");
  assert.match(v, /tabIndex=\{tab === t\.key \? 0 : -1\}/, "roving tabindex: one stop for the set");
  assert.match(v, /ArrowRight/, "arrow keys must move between tabs");
});

test("an ops read is attributable and lands in the desk's own timeline", () => {
  /*
   * The cockpit's central promise is "opening a desk's timeline puts you in
   * that timeline". `logOpsView` wrote neither `actor` nor `tenant_id`, so:
   *   - `redactAuditRow` reads the human from `tool_call.actor` → every
   *     ops:view entry rendered `by: null`, a read by nobody;
   *   - `/api/ops/activity` filters on `tool_call->>tenant_id` → an ops:view
   *     of ONE desk was dropped from precisely that desk's filtered timeline.
   * The read that most needed to be visible was the one guaranteed missing.
   */
  const a = read("lib/ops/auth.ts");
  const fn = a.slice(a.indexOf("export async function logOpsView"), a.indexOf("return { ok: true }"));
  assert.match(fn, /actor: operatorId/, "the audit renderer reads the human from `actor`");
  assert.match(fn, /tenant_id: descriptor\.tenantFilter/, "the tenant-filtered timeline keys on tenant_id");
  // A platform-wide sweep belongs to no tenant and must not be attributed.
  assert.match(fn, /descriptor\.tenantFilter \?/, "tenant_id is set only for a scoped read");
});

test("a real OAuth failure is shown to somebody", () => {
  /*
   * `signInWithOAuth` builds the authorize URL in the browser and calls
   * `window.location.assign` — no network call — so it returns `{error: null}`
   * whatever the provider's state, and the "if this says the provider is not
   * enabled" branch was unreachable. A disabled provider is rejected by GoTrue
   * at /authorize, which bounces back with `?error=`. Nothing read it, so the
   * screen re-rendered silently: indistinguishable from a mis-click.
   */
  const c = read("components/SignIn.tsx");
  assert.match(c, /window\.location\.search/, "the redirect carries the error in the query (PKCE)");
  assert.match(c, /window\.location\.hash/, "…or the fragment (implicit) — both must be read");
  assert.match(c, /error_description/);
  assert.match(c, /replaceState/, "the error must be cleared, or a reload re-raises it");
});

test("the sign-in fields keep a keyboard focus indicator", () => {
  /*
   * An inline `outline: "none"` beats the stylesheet's :focus-visible ring at
   * every specificity, so the email and password fields had NO focus cue —
   * WCAG 2.4.7, on the one screen every user must operate. globals.css records
   * the identical bug on the composer textarea; this was the second instance.
   */
  // Comments are stripped first: the first version of this assertion failed on
  // the comment that EXPLAINS the rule, which is the kind of false red that
  // gets a good test deleted.
  const c = read("components/SignIn.tsx").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const style = c.slice(c.indexOf("const inputStyle"));
  assert.ok(!/outline:\s*"none"/.test(style), "an inline outline:none removes the only focus cue");
});

test("marketAccess distinguishes 'no' from 'could not tell'", () => {
  /*
   * Neither query's error was checked, so a failed read produced
   * `inbox_connected: false` — indistinguishable from an unconnected firm. The
   * checklist then told a desk with a live, ingesting inbox to go connect one,
   * which is exactly the checklist/database disagreement that reading the ONE
   * shared predicate was supposed to make impossible.
   */
  const p = read("lib/market/participation.ts");
  assert.match(p, /error: inboxErr/);
  assert.match(p, /error: tenantErr/);
  assert.match(p, /determined/, "an undetermined answer must be reportable as such");
  assert.match(
    p, /allowed: determined && inbox_connected && terms_accepted/,
    "an unreadable answer must never open the gate",
  );
  const o = read("components/Onboarding.tsx");
  assert.match(o, /undetermined/, "the checklist must say 'unknown', not 'not yet'");
});
