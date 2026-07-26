import { test } from "node:test";
import assert from "node:assert/strict";
import {
  freshnessStep, shortAge, fmtNum, fmtPct, isThin, channelLabel, threadTitle,
} from "../lib/ui/format";

const NOW = new Date("2026-07-26T12:00:00Z");
const ago = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

// ---------- freshness: the gray ramp IS the age signal ----------

test("freshnessStep walks the ramp monotonically and never inverts", () => {
  const steps = [0.5, 6, 18, 30, 70, 120, 400].map((h) => freshnessStep(ago(h), NOW));
  assert.deepEqual(steps, [0, 0, 1, 2, 3, 4, 5]);
  for (let i = 1; i < steps.length; i++) assert.ok(steps[i] >= steps[i - 1], "ramp must not invert");
});

test("freshnessStep degrades to the stalest step on missing/garbage input, never throws", () => {
  assert.equal(freshnessStep(null, NOW), 5);
  assert.equal(freshnessStep(undefined, NOW), 5);
  assert.equal(freshnessStep("not-a-date", NOW), 5);
  assert.equal(freshnessStep("", NOW), 5);
});

test("freshnessStep treats clock skew as fresh, not as 40 years stale", () => {
  const future = new Date(NOW.getTime() + 3_600_000).toISOString();
  assert.equal(freshnessStep(future, NOW), 0);
});

// ---------- shortAge ----------

test("shortAge picks a humane unit at each scale", () => {
  assert.equal(shortAge(ago(0.004), NOW), "now");
  assert.equal(shortAge(ago(0.5), NOW), "30m");
  assert.equal(shortAge(ago(5), NOW), "5h");
  assert.equal(shortAge(ago(72), NOW), "3d");
  assert.equal(shortAge(ago(24 * 45), NOW), "1mo");
  assert.equal(shortAge(ago(24 * 400), NOW), "1y");
});

test("shortAge returns an em dash for missing/garbage, never 'NaN'", () => {
  for (const bad of [null, undefined, "", "soon", "2026-13-45"]) {
    const out = shortAge(bad as string | null, NOW);
    assert.ok(out === "—", `expected em dash for ${String(bad)}, got ${out}`);
  }
});

// ---------- number formatting: never NaN on screen ----------

test("fmtNum and fmtPct print an em dash rather than NaN/Infinity", () => {
  assert.equal(fmtNum(56732), "56,732");
  assert.equal(fmtNum(12.345, 2), "12.35");
  for (const bad of [NaN, Infinity, -Infinity, null, undefined, "x", {}]) {
    assert.equal(fmtNum(bad), "—", `fmtNum(${String(bad)})`);
    assert.equal(fmtPct(bad), "—", `fmtPct(${String(bad)})`);
  }
});

test("fmtPct clamps out-of-range confidence instead of printing 140%", () => {
  assert.equal(fmtPct(0.834), "83%");
  assert.equal(fmtPct(1.4), "100%");
  assert.equal(fmtPct(-0.2), "0%");
  assert.equal(fmtPct(0), "0%");
});

// ---------- corroboration honesty ----------

test("isThin flags anything under two independent logical sources", () => {
  assert.equal(isThin(1), true);
  assert.equal(isThin(0), true);
  assert.equal(isThin(2), false);
  assert.equal(isThin(5), false);
  // unknown corroboration is thin, not confident — the safe direction
  assert.equal(isThin(null), true);
  assert.equal(isThin(undefined), true);
  assert.equal(isThin(NaN), true);
});

// ---------- labels ----------

test("channelLabel names known channels and passes unknown ones through", () => {
  assert.equal(channelLabel("email"), "Email");
  assert.equal(channelLabel("whatsapp"), "WhatsApp");
  assert.equal(channelLabel("telegram"), "Telegram");
  assert.equal(channelLabel("carrier_pigeon"), "carrier_pigeon");
});

test("threadTitle truncates opaque provider ids and survives empties", () => {
  assert.equal(threadTitle({ thread_key: "MV Ocean Star — Santos/Alexandria" }), "MV Ocean Star — Santos/Alexandria");
  assert.equal(threadTitle({ thread_key: "" }), "Untitled thread");
  const long = "x".repeat(80);
  const out = threadTitle({ thread_key: long });
  assert.ok(out.length <= 46, `expected truncation, got ${out.length} chars`);
  assert.ok(out.endsWith("…"));
});

test("threadTitle never splits a ZWJ cluster — and this test FAILS on the code-point slice", () => {
  // The previous version of this test was vacuous: its fixture was a 5-code-point
  // family repeated, and the cut is at 45 code points, so BOTH the old Array.from
  // slice and the grapheme segmenter landed on exactly 9 whole families. It could
  // only ever have caught a UTF-16 .split(""), which was never the shipped code.
  //
  // This fixture puts the boundary INSIDE a cluster: 44 plain chars then families,
  // so code point #45 is the man of the first family. Array.from() keeps that lone
  // man (a fragment); Intl.Segmenter keeps the whole family or none of it.
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";   // 👨‍👩‍👧, 5 code points
  const out = threadTitle({ thread_key: "a".repeat(44) + family.repeat(10) });
  assert.ok(out.endsWith("…"), "should truncate");
  assert.ok(!out.includes("\uFFFD"), "no replacement char");
  const kept = out.slice(0, -1);
  // the fragment the old implementation produced is a bare 👨 with no ZWJ after it
  assert.ok(
    !/\u{1F468}(?!\u200D)/u.test(kept),
    `kept a bare man with no ZWJ — cluster was split: ${JSON.stringify(kept.slice(-6))}`,
  );
  // and a retained family must be whole
  const tail = kept.slice(44);
  assert.equal(tail.length % family.length, 0, `partial cluster retained: ${JSON.stringify(tail)}`);
});

test("threadTitle leaves short unicode titles untouched", () => {
  const s = "MV Ø Kestrel — 大連/漢堡 🇩🇪";
  assert.equal(threadTitle({ thread_key: s }), s);
});
