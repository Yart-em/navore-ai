/**
 * Appendix A #16: long messages are chunked at line boundaries with overlap
 * and fact sets merged — a position list is fully read, never half-cut.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { chunkText, extractText, mergeFacts } from "../lib/pipeline/extract";

test("short text is one chunk, untouched", () => {
  assert.deepEqual(chunkText("mv ALPHA open santos ppt"), ["mv ALPHA open santos ppt"]);
});

test("chunks break at line boundaries, never mid-line (lines shorter than maxChars)", () => {
  const lines = Array.from({ length: 400 }, (_, i) => `mv VESSEL-${String(i).padStart(3, "0")} 55,000 dwt open santos ${i} jan`);
  const text = lines.join("\n");
  const chunks = chunkText(text, 1000, 200);
  assert.ok(chunks.length > 1, "long text must chunk");
  for (const c of chunks) {
    const first = c.split("\n")[0];
    assert.ok(lines.includes(first), `chunk starts mid-line: ${first.slice(0, 50)}`);
    const last = c.split("\n").at(-1)!;
    // a chunk either ends on a whole source line or is the final chunk
    const isWholeLine = lines.includes(last) || c === chunks[chunks.length - 1];
    assert.ok(isWholeLine, `chunk ends mid-line: ${last.slice(0, 50)}`);
  }
  // every vessel line appears in at least one chunk, whole
  for (const line of lines) {
    assert.ok(chunks.some((c) => c.includes(line)), `lost: ${line}`);
  }
});

test("a sparse-newline blob takes a hard cut over a degenerate back-off", () => {
  // The first newline sits at ~4% of the window — backing off to it would
  // shrink the chunk below the overlap and the resume would step backwards
  // (the 404-chunks degeneration the bounty swarm proved). The healthy choice
  // is the hard cut: a long line splits mid-line, loudly documented.
  const head = Array.from({ length: 6 }, (_, i) => `line-${i} short`).join("\n");
  const tail = "x".repeat(5000);
  const text = `${head}\n${tail}`;
  const chunks = chunkText(text, 2000, 200);
  assert.ok(chunks.length >= 2 && chunks.length <= 6, `bounded chunk count, got ${chunks.length}`);
  const last = chunks[chunks.length - 1];
  assert.ok(last.endsWith(tail.slice(-20)), "the tail is covered to its final character");
  assert.ok(chunks.some((c) => c.includes("x".repeat(1500))), "long x-runs survive whole inside chunks");
  // and everything is covered: walking the chunks reaches every character
  let cursor = 0;
  for (const c of chunks) {
    const at = text.indexOf(c, cursor);
    assert.ok(at >= cursor, "chunks are contiguous forward steps");
    cursor = at + 1;
  }
});

test("pathological params throw instead of looping forever", () => {
  assert.throws(() => chunkText("abcdefghij".repeat(200), 100, 60), /progress must be guaranteed/);
  assert.throws(() => chunkText("abc", 0), /maxChars must be positive/);
});

test("overlap keeps boundary entries present in consecutive chunks", () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line-${String(i).padStart(3, "0")} ${"x".repeat(40)}`);
  const text = lines.join("\n");
  const chunks = chunkText(text, 1200, 300);
  for (let i = 0; i < chunks.length - 1; i++) {
    const tail = chunks[i].split("\n").at(-1)!;
    assert.ok(chunks[i + 1].includes(tail), `no overlap between chunk ${i} and ${i + 1}`);
  }
});

test("mergeFacts collapses overlap duplicates but keeps distinct facts", () => {
  const a = [
    { subject: "ALPHA", value: 55000, unit: "dwt", currency: null, load_port: "santos", disch_port: null, laycan_from: null },
    { subject: "BETA", value: 63000, unit: "dwt", currency: null, load_port: "santos", disch_port: null, laycan_from: null },
  ];
  const b = [
    { subject: "BETA", value: 63000, unit: "dwt", currency: null, load_port: "santos", disch_port: null, laycan_from: null },
    { subject: "GAMMA", value: 57000, unit: "dwt", currency: null, load_port: "houston", disch_port: null, laycan_from: null },
  ];
  const merged = mergeFacts([a, b]);
  assert.equal(merged.length, 3);
  assert.deepEqual(merged.map((f) => f.subject), ["ALPHA", "BETA", "GAMMA"]);
});

test("mergeFacts keeps the highest-confidence copy, and laycan_to/dwt distinguish facts", () => {
  const low = [{ subject: "ALPHA", value: 55000, unit: "dwt", currency: null, load_port: "santos", disch_port: null, laycan_from: null, laycan_to: null, dwt: 55000, confidence: 0.4 }];
  const high = [{ subject: "ALPHA", value: 55000, unit: "dwt", currency: null, load_port: "santos", disch_port: null, laycan_from: null, laycan_to: null, dwt: 55000, confidence: 0.9 }];
  const merged = mergeFacts([low, high]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].confidence, 0.9, "the confident copy survives, not the first by chunk order");

  const differing = mergeFacts([
    [{ subject: "ALPHA", value: 55000, unit: "dwt", currency: null, load_port: "santos", disch_port: null, laycan_from: "1 jan", laycan_to: null, dwt: null, confidence: 0.8 }],
    [{ subject: "ALPHA", value: 55000, unit: "dwt", currency: null, load_port: "santos", disch_port: null, laycan_from: "1 jan", laycan_to: "5 jan", dwt: null, confidence: 0.8 }],
  ]);
  assert.equal(differing.length, 2, "facts differing only in laycan_to are NOT duplicates");
});

test("HTML position lists keep line structure through strip + chunk (App A #16 review)", () => {
  const rows = Array.from({ length: 60 }, (_, i) => `<tr><td>mv VESSEL-${String(i).padStart(3, "0")}</td><td>55,000 dwt</td></tr>`).join("");
  const raw = { message: { subject: "position list", body: `<html><body><table>${rows}</table></body></html>` } };
  const text = extractText(raw);
  const lines = text.split("\n").filter((l) => l.includes("VESSEL-"));
  assert.equal(lines.length, 60, `HTML rows must become lines, got ${lines.length}`);
  const chunks = chunkText(text, 2000, 300);
  for (let i = 0; i < 60; i++) {
    const needle = `VESSEL-${String(i).padStart(3, "0")}`;
    assert.ok(chunks.some((c) => c.includes(needle)), `lost ${needle}`);
  }
});

test("a 200-vessel position list survives whole through chunk+merge", () => {
  const lines = Array.from({ length: 200 }, (_, i) => `mv VESSEL-${String(i).padStart(3, "0")} 55,000 dwt open santos ppt`);
  const text = lines.join("\n");
  const chunks = chunkText(text, 5000, 400);
  const factSets = chunks.map((c) =>
    c.split("\n")
      .filter((l) => l.startsWith("mv "))
      .map((l) => ({ subject: l.split(" ")[1], value: 55000, unit: "dwt", currency: null, load_port: "santos", disch_port: null, laycan_from: null })),
  );
  const merged = mergeFacts(factSets);
  assert.equal(merged.length, 200, "every vessel fact lands exactly once");
});

test("a sparse-newline blob yields a bounded chunk count (the 404-chunks degeneration is dead)", () => {
  // 15k newline-free run between line blocks — the old back-off accepted a
  // newline arbitrarily far behind `end`, shrank the chunk below the overlap,
  // and the +1 clamp advanced ONE CHARACTER per iteration (~404 LLM calls).
  const blob = "header line\n" + "x".repeat(15000) + "\nfooter line\n".repeat(3);
  const chunks = chunkText(blob, 6000, 400);
  assert.ok(chunks.length <= 7, `expected ≤7 chunks, got ${chunks.length}`);
  assert.ok(chunks.join("").length >= blob.length, "coverage is preserved by construction");
  assert.ok(chunks.every((c) => c.length <= 6000));
});

test("the realistic 7k disclaimer paragraph does not degenerate either", () => {
  const msg = "MV ALPHA open Santos ppt\n" + "disclaimer ".repeat(640) + "\nMV BETA open Ravenna\n";
  const chunks = chunkText(msg, 6000, 400);
  assert.ok(chunks.length <= 3, `expected ≤3 chunks, got ${chunks.length}`);
  assert.ok(chunks.join("").includes("MV BETA"));
});

test("mergeFacts keeps two DISTINCT indicated rates on the same stem (price signals, not dupes)", () => {
  const base = {
    subject: "grain", value: 45000, unit: "mt", currency: "USD", dwt: null,
    laycan_from: "2026-08-01", laycan_to: "2026-08-10", load_port: "BRSSZ", disch_port: "CNSHA",
  };
  const merged = mergeFacts([
    [{ ...base, indicated_rate: 34.0, indicated_rate_unit: "usd_per_mt", confidence: 0.6 }],
    [{ ...base, indicated_rate: 32.5, indicated_rate_unit: "usd_per_mt", confidence: 0.9 }],
  ]);
  assert.equal(merged.length, 2, "owners idea 34.0 vs bid 32.5 are two facts, not one");
});
