import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The sign-in screen's OAuth error handling.
 *
 * An adversarial round applied eleven mutations here and every one was green —
 * the only test touching this file checked the scope string and one sentence of
 * copy. Among the survivors: short-circuiting the entire redirect-error effect
 * (a disabled provider becomes indistinguishable from a mis-click, which is the
 * exact defect the effect was written for), reading only the query and not the
 * hash (so implicit-flow errors vanish), dropping `replaceState` (a bookmarked
 * sign-in URL re-raises a dismissed error forever), never clearing `busy` on a
 * client-side throw (every control latched disabled), and restoring
 * `outline: "none"` — the WCAG 2.4.7 regression this codebase has now found
 * twice.
 *
 * These are source assertions, and that is a real limitation: there is no DOM
 * in this project, and the effect cannot run without one. They are written over
 * COMMENT-STRIPPED source, because the last three times a check like this went
 * red it was matching the prose that documented the rule rather than the rule.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const raw = () => readFileSync(join(ROOT, "components/SignIn.tsx"), "utf8");
const code = () => raw().replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

test("an OAuth failure that comes back on the REDIRECT is reported", () => {
  /*
   * `signInWithOAuth` builds the authorize URL in the browser and calls
   * `window.location.assign` — no network call — so it returns `{error: null}`
   * whatever the provider's state. A disabled provider is rejected by GoTrue at
   * /authorize, which bounces back to `redirectTo` with an error. If nothing
   * reads that, the screen re-renders silently.
   */
  const c = code();
  assert.match(c, /window\.location\.search/, "the query carries it under PKCE");
  assert.match(c, /window\.location\.hash/, "and the fragment under implicit flow");
  /*
   * The FALLBACK, not merely the presence of both sources. Dropping
   * `?? h.get(…)` leaves the hash params constructed and unused, so an
   * assertion that only looks for `window.location.hash` stays green while
   * every implicit-flow error goes unreported.
   */
  assert.match(c, /q\.get\("error"\) \?\? h\.get\("error"\)/, "both sources must actually be consulted");
  assert.match(c, /q\.get\("error_description"\) \?\? h\.get\("error_description"\)/);
  assert.match(c, /error_description/, "the human-readable half must be shown, not just the code");
  // The effect must not be short-circuited: the ONLY early return is the
  // no-error one.
  const effect = c.slice(c.indexOf("useEffect(() => {"), c.indexOf("async function submit"));
  assert.ok(effect.length > 100, "could not locate the redirect-error effect");
  const returns = effect.match(/return;/g) ?? [];
  assert.ok(returns.length <= 2, `the effect has ${returns.length} early returns — one of them may be disabling it`);
  assert.match(effect, /if \(!code\) return;/, "it must return only when there is no error to report");
  assert.match(effect, /setErr\(/, "and it must actually set the error");
});

test("a reported error is cleared from the URL, so a reload does not re-raise it", () => {
  const c = code();
  assert.match(
    c, /window\.history\.replaceState\(\{\}, "", window\.location\.pathname\)/,
    "the sign-in URL is one people bookmark; leaving ?error= on it re-raises a dismissed error forever",
  );
});

test("the likeliest cause is named rather than left to the reader", () => {
  const c = code();
  assert.match(
    c, /provider\|not enabled\|unsupported/,
    "a disabled provider is the likeliest cause and the one the operator can act on",
  );
  assert.match(c, /Supabase Auth/, "the hint must say where to turn it on");
  // `+`-encoded spaces make the message unreadable if not decoded.
  assert.match(c, /replace\(\/\\\+\/g, " "\)/, "GoTrue encodes spaces as + in error_description");
});

test("a client-side OAuth throw does not latch every control disabled", () => {
  const c = code();
  assert.match(
    c, /if \(error\) \{ setBusy\(false\); setErr\(error\.message\); \}/,
    "without setBusy(false) the OAuth buttons AND the password form stay disabled until reload",
  );
});

test("the sign-in fields keep a keyboard focus indicator", () => {
  /*
   * An inline `outline: "none"` beats the stylesheet's :focus-visible ring at
   * every specificity. WCAG 2.4.7, on the one screen every user must operate.
   * globals.css records the identical bug being found on the composer
   * textarea; this file records it being found here. Twice is a pattern.
   */
  assert.ok(
    !/outline:\s*["']none["']/.test(code()),
    "an inline outline:none removes the only keyboard focus cue these fields have",
  );
});

test("an OAuth error does not mark the password fields invalid", () => {
  /*
   * `err` renders inside the password form, and both inputs bound
   * `aria-invalid={Boolean(err)}` — so a "provider not enabled" error from the
   * Microsoft button flagged two unrelated fields as invalid to a screen
   * reader.
   */
  const c = code();
  assert.match(c, /aria-invalid=\{errFromForm && Boolean\(err\)\}/, "only a form error may invalidate the form");
  assert.match(c, /setErrFromForm\(false\)/, "and the OAuth paths must say the error is not theirs");
  assert.match(c, /setErrFromForm\(true\)/, "while the password path claims it");
});

test("identity scope only — the screen's central promise about mail", () => {
  const c = code();
  assert.match(c, /scopes: "openid email profile"/, "no mail, calendar or contacts scope may be requested");
  for (const forbidden of ["gmail.readonly", "mail.read", "https://mail.google", "Mail.Read", "offline_access"]) {
    assert.ok(!c.includes(forbidden), `${forbidden} contradicts the sentence this screen prints`);
  }
  assert.match(
    raw(), /does not give us access to your mail|not.{0,20}access to your mail/i,
    "and the promise must be on screen, unconditionally",
  );
});
