import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRequire } from "node:module";
import { tabIntent } from "../lib/ui/tabs";

/**
 * The cockpit's tablist — the container, which had NO test of any kind.
 *
 * An adversarial round applied fifteen sabotages to it and every one was green:
 * `role="tablist"` deleted, roving tabindex removed, `aria-controls` and
 * `role="tabpanel"` deleted, `aria-selected` true on all five tabs, hardcoded
 * DOM ids restored, and — the expensive one — arrow keys switched from MANUAL
 * activation to AUTOMATIC, which re-runs a 60-second detection cycle that
 * upserts `ops_incidents` and appends an audit row ONCE PER KEY REPEAT.
 *
 * Two halves, because no DOM library is available here and adding one to a
 * shared tree is not mine to decide:
 *   - the keyboard DECISION is a pure function, tested by calling it;
 *   - the ARIA STRUCTURE is asserted against a server render of the container.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
(globalThis as unknown as { React: typeof React }).React = React;
const { OpsView } = createRequire(import.meta.url)("../components/OpsView") as {
  OpsView: () => React.ReactElement;
};

test("arrows move FOCUS and never select — the difference costs a detection cycle", () => {
  /*
   * Automatic activation is the ARIA default and is wrong here. Selecting a tab
   * refetches; the default tab runs a full detection cycle at up to 60s that
   * WRITES. Holding ArrowRight for two seconds is ~60 repeats.
   */
  for (const key of ["ArrowRight", "ArrowLeft", "Home", "End"]) {
    const intent = tabIntent(key, 2, 5);
    assert.ok(intent, `${key} must be handled`);
    assert.equal(intent.kind, "focus", `${key} must move focus, never select`);
  }
  assert.deepEqual(tabIntent("Enter", 2, 5), { kind: "select", index: 2 }, "explicit activation selects");
  assert.deepEqual(tabIntent(" ", 2, 5), { kind: "select", index: 2 });
});

test("arrows wrap, Home/End jump, and unrelated keys are left alone", () => {
  assert.deepEqual(tabIntent("ArrowRight", 4, 5), { kind: "focus", index: 0 }, "last wraps to first");
  assert.deepEqual(tabIntent("ArrowLeft", 0, 5), { kind: "focus", index: 4 }, "first wraps to last");
  assert.deepEqual(tabIntent("Home", 3, 5), { kind: "focus", index: 0 });
  assert.deepEqual(tabIntent("End", 1, 5), { kind: "focus", index: 4 });
  // Not ours: returning null is what stops the caller preventDefault-ing Tab,
  // typing and browser shortcuts.
  for (const key of ["Tab", "a", "Escape", "PageDown", "Shift"]) {
    assert.equal(tabIntent(key, 1, 5), null, `${key} must not be captured`);
  }
  // Degenerate input must not produce an out-of-range index.
  assert.equal(tabIntent("ArrowRight", 0, 0), null);
  assert.deepEqual(tabIntent("ArrowRight", 0, 1), { kind: "focus", index: 0 });
});

test("the container maps a focus intent to focus, and only an explicit one to select", () => {
  /*
   * The one source assertion here. The intent logic above is real, but the
   * manual/automatic distinction ultimately lives in which setter the handler
   * calls, and that cannot be observed without a DOM. This guards that single
   * mapping; everything else about the keyboard model is behavioural.
   */
  const src = readFileSync(join(ROOT, "components/OpsView.tsx"), "utf8");
  const handler = src.slice(src.indexOf("onKeyDown={(e) =>"), src.indexOf("</button>", src.indexOf("onKeyDown={(e) =>")));
  assert.match(handler, /tabIntent\(e\.key, i, TABS\.length\)/, "the handler must use the tested decision");
  assert.match(handler, /if \(intent\.kind === "focus"\)[\s\S]{0,120}setFocused\(/,
    "a focus intent must move focus");
  assert.ok(
    !/if \(intent\.kind === "focus"\)[\s\S]{0,120}setTab\(/.test(handler),
    "a focus intent must NOT select — that is automatic activation, and it writes",
  );
});

test("the tablist renders the ARIA structure a screen reader needs", () => {
  /*
   * Server-rendered, so effects do not run and the container renders its
   * loading state — which is exactly the state whose structure matters. All of
   * the assertions below correspond to a sabotage that was previously green.
   */
  const html = renderToStaticMarkup(createElement(OpsView));

  assert.match(html, /role="tablist"/, "the tab strip must be a tablist");
  assert.match(html, /aria-label="Cockpit views"/);
  const tabs = html.match(/role="tab"/g) ?? [];
  assert.ok(tabs.length >= 5, `expected the five cockpit tabs, saw ${tabs.length}`);

  // Exactly ONE selected tab, or a screen reader reads every tab as current.
  const selectedTrue = (html.match(/aria-selected="true"/g) ?? []).length;
  assert.equal(selectedTrue, 1, `exactly one tab may be selected, saw ${selectedTrue}`);

  // Roving tabindex: one stop for the whole set.
  const zero = (html.match(/tabindex="0"/gi) ?? []).length;
  const minusOne = (html.match(/tabindex="-1"/gi) ?? []).length;
  assert.ok(minusOne >= 4, `unselected tabs must be tabindex=-1, saw ${minusOne}`);
  assert.ok(zero >= 1, "the selected tab must be reachable by Tab");

  // aria-controls must resolve to a real panel, and the panel must point back.
  const controls = /aria-controls="([^"]+)"/.exec(html);
  assert.ok(controls, "each tab must declare the panel it controls");
  assert.ok(
    html.includes(`id="${controls[1]}"`) && html.includes('role="tabpanel"'),
    "aria-controls must resolve to an element that is actually a tabpanel",
  );
  const labelled = /aria-labelledby="([^"]+)"/.exec(html);
  assert.ok(labelled && html.includes(`id="${labelled[1]}"`), "the panel must name the tab that labels it");

  // Refresh is not a tab and must not be inside the tablist.
  const strip = html.slice(html.indexOf('role="tablist"'), html.indexOf('id="'));
  assert.ok(!/Refresh|Loading…/.test(strip), "the refresh control must live outside the tablist");
});

test("the panel and tab ids are instance-scoped, so two mounts cannot collide", () => {
  const one = renderToStaticMarkup(createElement(OpsView));
  const two = renderToStaticMarkup(createElement("div", null, createElement(OpsView), createElement(OpsView)));
  const idOf = (h: string) => /aria-controls="([^"]+)"/.exec(h)?.[1] ?? "";
  assert.ok(idOf(one), "the panel id must exist");
  const both = [...two.matchAll(/id="(opspanel[^"]*)"/g)].map((m) => m[1]);
  assert.equal(new Set(both).size, both.length, `two mounts produced duplicate panel ids: ${both.join(", ")}`);
});
