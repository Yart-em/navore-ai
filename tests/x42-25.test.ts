/**
 * X42.25 — the standing pipeline was inert: mine-mailbox on the wrong
 * tenant, extraction deadlocked behind it, and `queue_empty: true` lying
 * beside 8,747 held rows. (a) active-tenant mining, longest-waiting first;
 * (b) the deadlock is loud; (c) cascade parity.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { detectExtractStarved } from "../lib/ops/detect";
import { EXTRACT_STARVED_MIN_HELD, EXTRACT_STARVED_SEVERE_HELD } from "../lib/ops/thresholds";
import { runMiningAllTenants } from "../lib/mining/mine";
import { fakeSupabase } from "./fake-supabase";

const mineSrc = readFileSync(new URL("../lib/mining/mine.ts", import.meta.url), "utf8");
const extractSrc = readFileSync(new URL("../lib/pipeline/extract.ts", import.meta.url), "utf8");
const extractRouteSrc = readFileSync(new URL("../app/api/workers/extract/route.ts", import.meta.url), "utf8");
const mineRouteSrc = readFileSync(new URL("../app/api/workers/mine-mailbox/route.ts", import.meta.url), "utf8");
const anomaliesSrc = readFileSync(new URL("../app/api/ops/anomalies/route.ts", import.meta.url), "utf8");

/* ── (a) tenant scoping ── */

test("X42.25(a): the mining cron iterates ACTIVE accounts only, longest-waiting tenant first", () => {
  assert.ok(mineSrc.includes('.eq("status", "active")'), "inactive/revoked accounts are never mined");
  assert.ok(mineSrc.includes('from("mining_cursor")'), "the rotation reads the cursor");
  assert.ok(mineSrc.includes("(lastMined.get(a) ?? 0) - (lastMined.get(b) ?? 0)"), "oldest-first; never-mined at the front");
  assert.ok(!mineSrc.includes('.limit(200)'), "the arbitrary first-200 slice is gone");
});

test("X42.25(a): runMiningAllTenants over a fake db — active tenants only, rotation by cursor", async () => {
  const ACTIVE_1 = "11111111-1111-4111-8111-111111111111";
  const ACTIVE_2 = "22222222-2222-4222-8222-222222222222";
  const REVOKED = "33333333-3333-4333-8333-333333333333";
  const { db } = fakeSupabase({
    channel_accounts: [
      { tenant_id: ACTIVE_1, status: "active" },
      { tenant_id: ACTIVE_2, status: "active" },
      { tenant_id: REVOKED, status: "revoked" },
    ],
    mining_cursor: [
      { tenant_id: ACTIVE_1, updated_at: new Date().toISOString() },        // mined just now
      { tenant_id: ACTIVE_2, updated_at: "2026-08-01T00:00:00.000Z" },      // waiting longest
    ],
    messages: [],
    contacts: [],
    contact_suppression: [],
    audit_log: [],
  });
  const runs = await runMiningAllTenants(10, db as never);
  const tenants = runs.map((r) => r.tenant_id);
  assert.ok(!tenants.includes(REVOKED), "the revoked account's tenant is never mined");
  assert.equal(tenants[0], ACTIVE_2, "the longest-waiting tenant mines FIRST");
});

/* ── (b) the deadlock, loud ── */

test("X42.25(b): the starvation signature fires — hundreds held + consecutive claimed-≈0 runs", () => {
  const now = new Date();
  const fires = detectExtractStarved({ held_now: EXTRACT_STARVED_MIN_HELD + 1, recent_claimed: [0, 2] }, now);
  assert.equal(fires.length, 1);
  assert.equal(fires[0].detector, "extract_starved_by_mining");
  assert.equal(fires[0].severity, 2);
  const severe = detectExtractStarved({ held_now: EXTRACT_STARVED_SEVERE_HELD + 1, recent_claimed: [1, 0, 0] }, now);
  assert.equal(severe[0].severity, 3);
  // healthy shapes stay quiet
  assert.equal(detectExtractStarved({ held_now: EXTRACT_STARVED_MIN_HELD - 1, recent_claimed: [0, 0] }, now).length, 0, "a handful held is gate hygiene");
  assert.equal(detectExtractStarved({ held_now: 9000, recent_claimed: [61, 2] }, now).length, 0, "a run that CLAIMS is not starved");
  assert.equal(detectExtractStarved({ held_now: 9000, recent_claimed: [0] }, now).length, 0, "one quiet run is not a streak");
  assert.ok(anomaliesSrc.includes("detectExtractStarved"), "wired into the cockpit");
});

test("X42.25(b): queue_empty can no longer lie beside a held population", () => {
  assert.ok(extractSrc.includes("scan_exhausted"), "the scan's end is its own field");
  assert.ok(extractSrc.includes("stats.queue_empty = stats.scan_exhausted === true && heldTotal === 0"), "empty requires BOTH: drained scan AND zero held");
  assert.ok(extractSrc.includes("held_rows_total"), "the held population is counted on every run");
  assert.ok(extractSrc.includes("starved by the mining lane"), "the note names the cause");
  assert.ok(extractRouteSrc.includes("held_unmined_total"), "and it rides the heartbeat errors, where the dashboard reads it");
});

/* ── (c) cascade parity ── */

test("X42.25(c): the mine lane fires the per-tenant extract — the hand-fired chain, standing", () => {
  assert.ok(mineRouteSrc.includes("fireExtractForActiveTenants"), "the parity fire exists");
  assert.ok(mineRouteSrc.includes("r.messages_scanned > 0 || r.senders_seen > 0"), "only tenants with new work");
  assert.ok(mineRouteSrc.includes("tenant_id: r.tenant_id"), "tenant-scoped — one mailbox's drain, never the plane");
  assert.ok(extractRouteSrc.includes("tenantId") && extractRouteSrc.includes("body.tenant_id"), "the extract route accepts the scope");
});
