import { test } from "node:test";
import assert from "node:assert/strict";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRequire } from "node:module";

/**
 * The onboarding screen's promises, tested by RENDERING it.
 *
 * `OnboardingScreen` is already pure, and nothing rendered it. An adversarial
 * round applied seven mutations and every one was green — including enabling
 * Continue for a user whose selection cannot be saved, deleting the only place
 * the "not in this firm's roster" sentence appears, and rendering a FAILED
 * participation check as "not yet", which tells a firm with a connected inbox
 * to go and connect one.
 */

(globalThis as unknown as { React: typeof React }).React = React;
const { OnboardingScreen } = createRequire(import.meta.url)("../components/Onboarding") as {
  OnboardingScreen: (p: Record<string, unknown>) => React.ReactElement;
};

const state = (over: Record<string, unknown> = {}) => ({
  known: true,
  user_id: "u1",
  seats: [],
  onboarded_at: null,
  desk_id: null,
  market_access: { allowed: false, inbox_connected: false, terms_accepted: false, determined: true },
  ...over,
});

const render = (over: Record<string, unknown> = {}, props: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(OnboardingScreen, {
    state: state(over), picked: [], busy: false, error: null,
    onToggle: () => {}, onSave: () => {}, onSkip: () => {},
    ...props,
  }));

/** Tags stripped AND entities decoded — `renderToStaticMarkup` escapes `'` as
 *  `&#x27;`, so a regex written with a plain apostrophe silently never matches. */
const text = (h: string) =>
  h.replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&#x2F;/g, "/")
    .replace(/\s+/g, " ")
    .trim();

/** The attributes of the button whose visible label contains `label`. */
function button(html: string, label: string): string | null {
  for (const m of html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)) {
    if (text(m[2]).includes(label)) return m[1];
  }
  return null;
}

test("a user with no roster row is told why, and is never trapped", () => {
  /*
   * Three separate mutations were green here: enabling Continue for a user
   * whose write always 404s, deleting the roster banner (the only place that
   * sentence appears in the product), and DISABLING Skip — which traps exactly
   * the user who most needs to get past this screen.
   */
  /*
   * `picked` is deliberately NON-empty. With an empty selection the Continue
   * button is disabled by `picked.length === 0` anyway, so the assertion below
   * would pass even with the `!state.known` clause removed — the fixture would
   * be satisfying the test instead of the code.
   */
  const html = render({ known: false }, { picked: ["owner"] });
  assert.match(text(html), /not in this firm's roster/i, "the reason must be on screen, not just in a comment");

  const cont = button(html, "Continue");
  assert.ok(cont !== null, "the Continue button must exist");
  assert.match(cont, /disabled/, "Continue must be disabled — the write cannot succeed for this user");

  const skip = button(html, "Skip");
  assert.ok(skip !== null, "the Skip button must exist");
  assert.ok(!/disabled/.test(skip), "Skip must stay enabled — it is the only way out of this screen");
});

test("a known user with a selection can actually continue", () => {
  // The complement, so the assertion above cannot be satisfied by disabling
  // Continue for everybody.
  const html = render({}, { picked: ["owner"] });
  const cont = button(html, "Continue");
  assert.ok(cont !== null);
  assert.ok(!/disabled/.test(cont), "a known user who has picked a seat must be able to save");
  assert.ok(!/not in this firm's roster/i.test(text(html)), "and must not see the roster warning");
});

test("a FAILED participation check reads as unknown, never as 'not yet'", () => {
  /*
   * `determined: false` means the read failed. Rendering it as "not yet" tells
   * a firm with a live, ingesting inbox to go and connect one — falsifying the
   * screen's own claim that this checklist and the database cannot disagree.
   */
  const html = text(render({
    market_access: { allowed: false, inbox_connected: false, terms_accepted: false, determined: false },
  }));
  assert.match(html, /could not check/i, "a failed check must say so");
  assert.match(html, /unknown/i, "and the chips must read unknown");
  assert.ok(!/not yet/i.test(html), "'not yet' is a claim about the firm, and we do not have one");
});

test("a determined check still reports the two steps plainly", () => {
  const done = text(render({
    market_access: { allowed: true, inbox_connected: true, terms_accepted: true, determined: true },
  }));
  assert.match(done, /done/i);
  assert.ok(!/unknown/i.test(done), "a determined answer must not read as unknown");

  const pending = text(render());
  assert.match(pending, /not yet/i, "an honest 'no' must still be sayable");
});

test("a save failure offers a way out, not just a message", () => {
  /*
   * The escape hatch existed only on the pre-load failure branch, which is
   * unreachable once the GET has succeeded — so every save failure was a dead
   * end on a screen whose docstring says "it does not block".
   */
  const html = render({}, { error: "500 — your selection could not be saved" });
  assert.match(text(html), /could not be saved/, "the error must be shown");
  const out = button(html, "Continue anyway");
  assert.ok(out !== null, "a failed save must offer an escape");
  assert.ok(!/disabled/.test(out), "and the escape must be usable");
});

test("the seat panel shows what the picked seats open, and nothing when none are picked", () => {
  const empty = text(render());
  assert.match(empty, /Pick a seat and this fills in/i, "the empty state must invite the choice");

  const owner = text(render({}, { picked: ["owner"] }));
  assert.match(owner, /FLOOR/, "an owner's walk-away is a floor — the one seat-dependent promise");
  assert.ok(!/CEILING/.test(owner), "and not also a ceiling");

  const charterer = text(render({}, { picked: ["charterer"] }));
  assert.match(charterer, /CEILING/);
});

test("while saving, the screen cannot be double-submitted", () => {
  // The primary button's LABEL changes to "Saving…" while busy, which is
  // itself the feedback; what matters is that neither control is clickable.
  const html = render({}, { busy: true, picked: ["owner"] });
  for (const label of ["Saving", "Skip"]) {
    const b = button(html, label);
    assert.ok(b !== null, `${label} must exist while busy`);
    assert.match(b, /disabled/, `${label} must be disabled while a save is in flight`);
  }
  assert.match(text(html), /Saving/, "and the primary action must say what it is doing");
});
