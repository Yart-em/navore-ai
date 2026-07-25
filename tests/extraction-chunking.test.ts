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

test("chunks break at line boundaries, never mid-line", () => {
  const lines = Array.from({ length: 400 }, (_, i) => `mv VESSEL-${String(i).padStart(3, "0")} 55,000 dwt open santos ${i} jan`);
  const text = lines.join("\n");
  const chunks = chunkText(text, 1000, 200);
  assert.ok(chunks.length > 1, "long text must chunk");
  for (const c of chunks) {
    const first = c.split("\n")[0];
    assert.ok(lines.includes(first), `chunk starts mid-line: ${first.slice(0, 50)}`);
    const last = c.split("\n").at(-1)!;
    assert.ok(lines.includes(last) || c.endsWith("\n") === false, "chunk ends mid-line");
  }
  // every vessel line appears in at least one chunk, whole
  for (const line of lines) {
    assert.ok(chunks.some((c) => c.includes(line)), `lost: ${line}`);
  }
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
