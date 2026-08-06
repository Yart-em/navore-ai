/**
 * X42.23 — the trim rules that ate every candidate: the handysize/coaster
 * bands (a) and the dead-zone context ladder (b), pinned against the census
 * evidence (99 circles, 2026-08-06: 31 in-band hulls, 28 quarantined).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TRIM_BANDS } from "../lib/engine/matching/x40-config";
import { trimClass, trimClassWithContext } from "../lib/engine/matching/x40";

const laneSrc = readFileSync(new URL("../lib/engine/matching/x40-lane.ts", import.meta.url), "utf8");
const threadSrc = readFileSync(new URL("../components/ThreadView.tsx", import.meta.url), "utf8");
const historySrc = readFileSync(new URL("../app/api/chat/history/route.ts", import.meta.url), "utf8");

test("X42.23(a): the banded classes now span coaster→kamsarmax", () => {
  const handy = TRIM_BANDS.find((b) => b.cls === "handysize")!;
  assert.deepEqual([handy.min_dwt, handy.max_dwt, handy.laden_ge_m, handy.ballast_le_m], [10_000, 40_000, 9.8, 7.0]);
  const coaster = TRIM_BANDS.find((b) => b.cls === "coaster")!;
  assert.deepEqual([coaster.min_dwt, coaster.max_dwt], [3_000, 10_000]);
  // no overlaps, full coverage 3k–85k
  const sorted = [...TRIM_BANDS].sort((a, b) => a.min_dwt - b.min_dwt);
  for (let i = 1; i < sorted.length; i++) assert.equal(sorted[i].min_dwt, sorted[i - 1].max_dwt, `gap between ${sorted[i - 1].cls} and ${sorted[i].cls}`);
});

test("X42.23(a): the census's quarantined hulls read BALLAST on the new bands — the 51-tonne case included", () => {
  // RICARDA 39,949 dwt @ 6.9 m — 51 t below the OLD 40k classifier floor
  assert.equal(trimClass(6.9, 39949), "ballast");
  assert.equal(trimClass(5.8, 38981), "ballast", "KOCIEWIE, at Jorf Lasfar roads");
  assert.equal(trimClass(6.5, 38695), "ballast", "SIDER ONDA, Agadir");
  assert.equal(trimClass(6.6, 39100), "ballast", "TOMINI MISTRAL");
  assert.equal(trimClass(6.9, 37168), "ballast", "FEDERAL SUTTON, Tenerife anchorage");
  // the band's laden edge still bites
  assert.equal(trimClass(10.2, 38000), "laden");
});

test("X42.23(b): the dead zone resolves from context, each rule named on the row", () => {
  // design-draft ratio (secondary) — only against her OWN summer marks
  const ratioLaden = trimClassWithContext(10.8, 45494, { design_draft_m: 11.9 });
  assert.equal(ratioLaden.trim, "laden");
  assert.match(ratioLaden.basis, /0\.91|0\.9\d/);
  const ratioBallast = trimClassWithContext(10.0, 40393, { design_draft_m: 13.9 });
  assert.equal(ratioBallast.trim, "ballast");
  assert.match(ratioBallast.basis, /0\.72|0\.7[01]/);
  // a self-contradicting draft field judges NOTHING (the 3-Aug lesson)
  const unusable = trimClassWithContext(10.0, 40393, { design_draft_m: 7.0, status: "anchored", destination_text: null, dest_port_code: null });
  assert.equal(unusable.trim, "ballast", "falls through to the anchored-destinationless rule, never the bad ratio");

  // moored + stationary: working cargo → arrived laden
  const moored = trimClassWithContext(10.5, 45494, { status: "moored", days_stationary: 2, design_draft_m: null });
  assert.equal(moored.trim, "laden");
  assert.match(moored.basis, /working cargo/);

  // underway: destination decides
  assert.equal(trimClassWithContext(10.5, 45494, { status: "underway", dest_port_code: "BDCGP" }).trim, "laden");
  assert.equal(trimClassWithContext(10.5, 45494, { status: "underway", destination_text: null, dest_port_code: null }).trim, "ballast");
  assert.equal(trimClassWithContext(10.5, 45494, { status: "underway", destination_text: "FOR ORDERS" }).trim, "ballast", "an open marker is not a destination");

  // anchored destinationless: an open ship waiting
  assert.equal(trimClassWithContext(10.5, 45494, { status: "anchored", destination_text: null, dest_port_code: null }).trim, "ballast");

  // genuinely ambiguous → unknown WITH THE ZONE NAMED (the quarantine half survives)
  const still = trimClassWithContext(10.5, 45494, { status: "anchored", dest_port_code: "BRSSZ" });
  assert.equal(still.trim, "unknown");
  assert.match(still.basis, /dead-zone draught 10.5 m/);
});

test("X42.23(b): the bare classifier keeps its contract — context is the ladder, not a loosening", () => {
  assert.equal(trimClass(10.5, 45494), "unknown", "between the bands with no context: claim nothing");
  assert.equal(trimClass(6.0, 90000), "unknown", "outside every band: claim nothing");
  const direct = trimClassWithContext(6.5, 38695, {});
  assert.equal(direct.trim, "ballast");
  assert.match(direct.basis, /handysize bands/, "a direct band read says so — context never consulted");
});

test("X42.23: the lane runs the ladder and names the basis on the row", () => {
  assert.ok(laneSrc.includes("trimClassWithContext(pos?.draught_m"), "the lane calls the ladder with the row's context");
  assert.ok(laneSrc.includes("design_draft_m: row.draft_m ?? null"), "the registry's design draft is the ratio's denominator — never the vendor's draught_max");
  assert.ok(laneSrc.includes("trim resolved from context:"), "a context resolution is flagged on the candidate");
  assert.ok(laneSrc.includes("trimVerdict.basis"), "the quarantine carries the ladder's last word");
});

test("X42.18 surface (the distributed UI work, built): the thread shows the hop, not silence", () => {
  assert.ok(threadSrc.includes("turn_progress"), "the history response's trail is read");
  assert.ok(threadSrc.includes("marker?.label ??"), "the hop label renders");
  assert.ok(threadSrc.includes("progress.slice(-3)"), "the last trail entries render");
  assert.ok(historySrc.includes("turn_progress"), "the API ships it (X42.18d)");
});
