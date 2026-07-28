/**
 * Candidate assembly + enrichment unit tests (SOW F4).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { enrichCandidate, matchPortCode, toCandidate } from "../lib/engine/matching/candidates";

test("port text matches the routing port table by exact normalized name only", () => {
  assert.equal(matchPortCode("Santos"), "BRSSZ");
  assert.equal(matchPortCode("santos brazil"), "BRSSZ");
  assert.equal(matchPortCode("Rotterdam"), "NLRTM");
  assert.equal(matchPortCode("Houston"), "USHOU");
  assert.equal(matchPortCode("up river"), null, "a reach, not a port — no guessing");
  assert.equal(matchPortCode("somewhere warm"), null);
  assert.equal(matchPortCode(null), null);
  assert.equal(matchPortCode(""), null);
});

test("candidate assembly carries score, position and registry facts", () => {
  const c = toCandidate(
    { imo: 9123456, vessel_name: "OCEAN STAR", dwt: 56732, vessel_class: "supramax", current_score: 0.87, last_seen_at: "2026-07-24T10:00:00Z" },
    { load_port: "Santos", subject: "OCEAN STAR" },
    { built_year: 2013, draft_m: 12.8, geared: false, grain_fitted: true },
  );
  assert.equal(c.open_port, "BRSSZ");
  assert.equal(c.open_date, "2026-07-24");
  assert.equal(c.confidence, 0.87);
  assert.equal(c.built_year, 2013);
  assert.equal(c.grain_fitted, true);
});

test("enrichment never invents registry facts", () => {
  const e = enrichCandidate(null, 0);
  assert.equal(e.sanctions_status, "unknown");
  assert.equal(e.sanctions_checked_at, null);
  assert.equal(e.fixture_history, 0);
  const e2 = enrichCandidate({ sanctions_status: "clear", sanctions_checked_at: "2026-07-01T00:00:00Z", vessel_class: "ultramax" }, 3);
  assert.equal(e2.sanctions_status, "clear");
  assert.equal(e2.fixture_history, 3);
});

test("diacritics fold: the local spelling of a port resolves (Constanța → ROCND)", () => {
  assert.equal(matchPortCode("Constanța"), "ROCND");
  assert.equal(matchPortCode("Constanta"), "ROCND");
});
