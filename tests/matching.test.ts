/**
 * Matching funnel tests (SOW F4): spec fit, laycan feasibility, preservation.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { runMatchingFunnel, type TonnageCandidate } from "../lib/engine/matching/funnel";

const NOW = new Date("2026-07-25T00:00:00Z");
const REQ = {
  qty_mt: 45000,
  load_port: "EGALY",
  laycan_from: "2026-08-01",
  laycan_to: "2026-08-25",
  min_dwt: 40000,
  max_dwt: 65000,
  max_age_y: 20,
};

const good: TonnageCandidate = {
  name: "MV GOOD", dwt: 56732, built_year: 2013, open_port: "BRSSZ", open_date: "2026-07-20", confidence: 0.9,
};

test("spec stage drops loudly with reasons — never silently", () => {
  const cands: TonnageCandidate[] = [
    { name: "TOO SMALL", dwt: 30000, confidence: 0.9 },
    { name: "TOO OLD", dwt: 55000, built_year: 2000, confidence: 0.9 },
    { name: "TOO BIG", dwt: 82000, built_year: 2015, confidence: 0.9 },
    good,
  ];
  const r = runMatchingFunnel(REQ, cands, { now: NOW });
  assert.equal(r.stages.spec.in, 4);
  assert.equal(r.stages.spec.out, 1);
  assert.equal(r.dropped.length, 3);
  assert.ok(r.dropped.every((d) => d.stage === "spec" && d.reason.length > 5));
  assert.match(r.dropped.map((d) => d.reason).join(" "), /below minimum/);
  assert.match(r.dropped.map((d) => d.reason).join(" "), /max age/);
});

test("laycan stage prices the ballast through the routing engine", () => {
  const tight = runMatchingFunnel(
    { ...REQ, laycan_to: "2026-07-26" }, // impossible: Santos→Alex is ~25 days
    [good],
    { now: NOW },
  );
  assert.equal(tight.survivors.length, 0);
  assert.equal(tight.dropped[0].stage, "laycan");
  assert.match(tight.dropped[0].reason, /past laycan/);

  const wide = runMatchingFunnel(REQ, [good], { now: NOW });
  assert.equal(wide.survivors.length, 1);
  assert.ok(wide.survivors[0].ballast_nm! > 5000, "Santos→Alexandria is a real ballast leg");
  assert.ok(wide.survivors[0].eta_date! <= REQ.laycan_to);
});

test("candidates we cannot verify are kept and flagged, never discarded", () => {
  const noPos: TonnageCandidate = { name: "MV MYSTERY", dwt: 55000, built_year: 2015, confidence: 0.5 };
  const badPort: TonnageCandidate = { name: "MV NOWHERE", dwt: 55000, built_year: 2015, open_port: "ZZZZZ", confidence: 0.5 };
  const r = runMatchingFunnel(REQ, [noPos, badPort], { now: NOW });
  assert.equal(r.survivors.length, 2, "unverifiable ≠ dropped");
  assert.ok(r.survivors.every((s) => s.flags.length > 0));
  assert.match(r.survivors[0].flags[0] + r.survivors[1].flags[0], /unverifiable/);
});

test("scoring orders closer + fresher + more confident first", () => {
  const near: TonnageCandidate = { name: "NEAR", dwt: 56000, open_port: "EGPSD", open_date: "2026-07-24", confidence: 0.8 };
  const far: TonnageCandidate = { name: "FAR", dwt: 56000, open_port: "CNSHA", open_date: "2026-07-24", confidence: 0.8 };
  const stale: TonnageCandidate = { name: "STALE", dwt: 56000, open_port: "EGPSD", open_date: "2026-06-01", confidence: 0.8 };
  const r = runMatchingFunnel(REQ, [stale, far, near], { now: NOW });
  const names = r.survivors.map((s) => s.name);
  assert.equal(names[0], "NEAR");
  assert.ok(r.survivors.find((s) => s.name === "FAR")!.score < r.survivors.find((s) => s.name === "NEAR")!.score);
});

test("the funnel is preserved: dropped + survivors == input, with stage counts", () => {
  const cands: TonnageCandidate[] = [
    { name: "SMALL", dwt: 30000, confidence: 0.9 },
    good,
    { name: "LATE", dwt: 56000, open_port: "CNSHA", open_date: "2026-07-24", confidence: 0.9 },
  ];
  const r = runMatchingFunnel({ ...REQ, laycan_to: "2026-08-03" }, cands, { now: NOW });
  assert.equal(r.dropped.length + r.survivors.length, cands.length);
  assert.equal(r.stages.spec.in, 3);
  assert.ok(r.stages.spec.out + r.dropped.filter((d) => d.stage === "spec").length === 3);
});
