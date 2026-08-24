/**
 * X55.7 — declared_opens gets legitimacy or absorption, no third state.
 *
 *  1. The X42.3/4 validity window (declared end + 3d, else heard_at + 10d
 *     decay — the match_opens rules, ported per X55.6.1) lives in ONE shared
 *     module, lib/vessels/declared-opens, and ALL FOUR readers consume it:
 *     the copilot read plane (registry tonnage_search), the raw MCP read
 *     default (dispatch declared_opens), match_opens itself (the rule's
 *     reference implementation, now a consumer), and the vessel-find dwt
 *     band hint.
 *  2. The table finally gets its migration — 0127: the shape the readers
 *     select, RLS with the initplan-wrapped tenant_read (the X52.8 ratchet),
 *     DML revoked from anon/authenticated, the two read indexes, notify pgrst,
 *     and a byte-identical apply-chunk.
 *  3. The loop's reachable instrument surface carries the validity verdict
 *     PER ROW (the X52.9.2 named-gap mechanism, now on every live row too).
 *  4. Absorption stays the END state, gated on the MEASURED parity pair
 *     (declared_opens_parity on the open-tonnage read — X42.18's condition),
 *     never an assumption.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  DECLARED_OPEN_GRACE_MS, DECLARED_OPEN_HEARD_DECAY_MS, declaredOpenValidity,
} from "../lib/vessels/declared-opens";
import { DECLARED_OPEN_GRACE_MS as REGISTRY_GRACE_MS, getCapability } from "../lib/copilot/registry";
import { fakeSupabase } from "./fake-supabase";
import type { SupabaseClient } from "@supabase/supabase-js";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

/* ── 1: the shared validity helper — the window arithmetic ───────────── */

test("X55.7: the rule's constants are the doctrine's numbers, named once", () => {
  assert.equal(DECLARED_OPEN_GRACE_MS, 3 * 86_400_000, "X42.4: last date + 3 days");
  assert.equal(DECLARED_OPEN_HEARD_DECAY_MS, 10 * 86_400_000, "X42.5/X42.21d: heard + 10 days");
  assert.equal(REGISTRY_GRACE_MS, DECLARED_OPEN_GRACE_MS, "the registry's historic import path re-exports the ONE constant");
});

test("X55.7: end + 3d — valid inside, expired past, the boundary is the doctrine's", () => {
  const now = Date.parse("2026-08-24T12:00:00.000Z");
  const at = (iso: string) => declaredOpenValidity({ open_date_to: iso, heard_at: "2026-08-01" }, now);
  assert.equal(at("2026-08-30").valid, true, "window ends in the future — live");
  assert.equal(at("2026-08-22").valid, true, "ended 2d ago — inside the 3-day grace (X42.4)");
  assert.equal(at("2026-08-21T12:00:00.000Z").valid, false, "ended exactly 3d ago — the grace is over");
  assert.equal(at("2026-08-10").valid, false, "long past — expired");
  assert.match(at("2026-08-30").basis, /declared end 2026-08-30 \+ 3d \(X42\.4\)/, "the basis names the rule and the raw value");
});

test("X55.7: an unparseable end is never expired EARLY — it rides the heard + 10d decay", () => {
  const now = Date.parse("2026-08-24T12:00:00.000Z");
  // fresh hearing, free-text end: the end+3d rule cannot touch it
  const live = declaredOpenValidity({ open_date_to: "prompt", heard_at: "2026-08-20" }, now);
  assert.equal(live.valid, true, "unparseable end + fresh heard — live (never expired early)");
  assert.match(live.basis, /no parseable open date — heard 2026-08-20 \+ 10d decay \(X42\.21d\)/);
  // …but the decay still kills it when the hearing itself is old
  const dead = declaredOpenValidity({ open_date_to: "END JUNE", heard_at: "2026-08-01" }, now);
  assert.equal(dead.valid, false, "heard 23d ago with no parseable end — the 10d decay expires it");
  const boundary = declaredOpenValidity({ open_date_to: "mid aug", heard_at: "2026-08-14T12:00:00.000Z" }, now);
  assert.equal(boundary.valid, false, "heard exactly 10d ago — the decay window is over");
  // undated is invalid, never default-valid
  const undated = declaredOpenValidity({}, now);
  assert.equal(undated.valid, false);
  assert.match(undated.basis, /undated positions do not match/);
  // the free-text `open_dates` column is read too (the X42.21d field)
  const viaOpenDates = declaredOpenValidity({ open_dates: "2026-08-30" }, now);
  assert.equal(viaOpenDates.valid, true, "open_dates parses as the window end when open_date_to is absent");
});

/* ── 2: ALL FOUR readers consume the ONE helper ──────────────────────── */

test("X55.7: the wiring — every reader imports the shared rule, no inline copies survive", () => {
  const helperHome = read("../lib/vessels/declared-opens.ts");
  assert.ok(helperHome.includes("export function declaredOpenValidity"), "the one home");

  const registry = read("../lib/copilot/registry.ts");
  assert.ok(registry.includes('import { declaredOpenValidity } from "@/lib/vessels/declared-opens"'), "read plane imports the rule");
  assert.ok(registry.includes("declaredOpenValidity(r, nowMs)"), "read plane applies it per row");
  assert.ok(registry.includes('export { DECLARED_OPEN_GRACE_MS } from "@/lib/vessels/declared-opens"'), "the constant is re-exported, not re-defined");
  assert.ok(!registry.includes("3 * 86_400_000;"), "no second arithmetic copy in the read plane");

  const dispatch = read("../lib/mcp/dispatch.ts");
  assert.ok(dispatch.includes('import { declaredOpenValidity } from "@/lib/vessels/declared-opens"'), "the MCP dispatch imports the rule");
  const rawRead = dispatch.slice(dispatch.indexOf('case "declared_opens"'), dispatch.indexOf('case "vessel_graph"'));
  assert.ok(rawRead.includes("declaredOpenValidity("), "the raw MCP read default applies the window");
  assert.ok(rawRead.includes("include_expired"), "the expired history stays reachable behind an explicit flag");
  assert.ok(rawRead.includes("valid_basis"), "the verdict rides every row");
  assert.ok(!rawRead.includes("if (!p.valid_only)"), "no more unfiltered default — the window IS the default (X55.7)");
  const matchOpens = dispatch.slice(dispatch.indexOf('case "match_opens"'), dispatch.indexOf("/* ── (f) DESK WRITES ── */"));
  assert.ok(matchOpens.includes("declaredOpenValidity(row, now)"), "match_opens — the rule's reference implementation — is now a consumer");
  assert.ok(!dispatch.includes("heard + 10 * 86_400_000"), "the inline ladder is GONE from the dispatch — the rule cannot fork");

  const find = read("../lib/pipeline/vessel-find.ts");
  assert.ok(find.includes('import { declaredOpenValidity } from "@/lib/vessels/declared-opens"'), "vessel-find imports the rule");
  assert.ok(find.includes('.select("vessel_name, dwt, open_date_to, heard_at")'), "the hint read fetches the window fields it judges");
  assert.ok(find.includes("declaredOpenValidity(openRow, Date.now())"), "the dwt band hint is gated on the window");
  assert.ok(find.includes("past its validity window"), "an expired hint is named, never silently trusted");
});

test("X55.7: the read plane behavior — the heard+10d class now expires, NAMED; live rows carry the verdict", async () => {
  const now = new Date("2026-08-24T12:00:00.000Z");
  const { db } = fakeSupabase({
    declared_opens: [
      // valid by the window rule: end 6d out
      { tenant_id: "t1", vessel_name: "WINDOW SHIP", dwt: 30000, open_port: "FCONST", open_date_from: "2026-08-20", open_date_to: "2026-08-30", heard_at: "2026-08-20" },
      // valid by the decay rule: free-text end, heard 4d ago — never expired early
      { tenant_id: "t1", vessel_name: "DECAY LIVE", dwt: 31000, open_port: "ROCMV", open_date_to: "prompt", heard_at: "2026-08-20" },
      // EXPIRED by the decay rule — the X55.7 change: before, an unparseable
      // end never expired on this plane at all
      { tenant_id: "t1", vessel_name: "DECAY DEAD", dwt: 32000, open_port: "ESAQQ", open_date_to: "END JUNE", heard_at: "2026-08-01" },
    ],
  });
  const cap = getCapability("tonnage_search");
  assert.ok(cap, "the read-plane capability exists");
  const res = await cap!.handler(
    {},
    { db: db as unknown as SupabaseClient, tenantId: "t1", deskId: null, now, threadIsPrivate: false },
  );
  const vessels = (res.payload.vessels as { vessel?: string; valid_now?: boolean; valid_basis?: string }[]);
  const names = vessels.map((v) => v.vessel);
  assert.ok(names.includes("WINDOW SHIP"), "inside the declared window — live");
  assert.ok(names.includes("DECAY LIVE"), "unparseable end + fresh heard — never expired early");
  assert.ok(!names.includes("DECAY DEAD"), "heard 23d ago with no parseable end — the decay expires it");
  // item 3: the per-row validity verdict rides every declared row — the
  // loop's instrument surface (executeCapabilityCall → tonnage_search) reads
  // exactly this payload
  const declaredRows = vessels.filter((v) => v.valid_basis != null);
  assert.equal(declaredRows.length, 2, "both live declared rows carry the verdict");
  assert.match(declaredRows.find((v) => v.vessel === "WINDOW SHIP")!.valid_basis!, /\+ 3d \(X42\.4\)/, "the window rule's basis");
  assert.match(declaredRows.find((v) => v.vessel === "DECAY LIVE")!.valid_basis!, /\+ 10d decay \(X42\.21d\)/, "the decay rule's basis");
  assert.ok(declaredRows.every((v) => v.valid_now === true), "only valid rows join the live list");
  const expiredNote = res.gaps.find((g) => g.includes("stale/expired"));
  assert.ok(expiredNote, "the expiry is a NAMED gap, never a silent absence");
  assert.ok(expiredNote!.includes("DECAY DEAD"), "the expired row is named per row");
  assert.ok(expiredNote!.includes("+ 10d decay"), "the basis that killed it is named too");
  const run = read("../lib/copilot/loop/run.ts");
  assert.ok(run.includes("executeCapabilityCall"), "the loop commissions through the validated registry runner — this payload is its read path (X51 lane, untouched)");
});

/* ── 3: the migration (0127) — legitimacy on paper ───────────────────── */

test("X55.7: 0127 creates the table the readers select, RLS complete, initplan-wrapped, idempotent", () => {
  const mig = read("../supabase/migrations/0127_declared_opens.sql");
  assert.ok(mig.includes("X55.7"), "the X55.7 provenance");
  assert.match(mig, /create table if not exists declared_opens \(/, "idempotent create — the live interim table is not clobbered");
  // the shape the readers select (the writer's `source` included)
  for (const col of ["id", "tenant_id", "vessel_name", "dwt", "open_port", "open_area", "open_date_from", "open_date_to", "heard_at", "source", "created_at"]) {
    assert.match(mig, new RegExp(`\\n\\s+${col}\\s`), `column ${col} — used by the readers`);
  }
  assert.ok(mig.includes("alter table declared_opens enable row level security"), "RLS enabled");
  assert.ok(mig.includes("drop policy if exists tenant_read on declared_opens"), "the policy re-create is guarded");
  assert.ok(
    mig.includes("create policy tenant_read on declared_opens for select using (tenant_id = (select current_tenant_id()))"),
    "tenant_read select policy, initplan-wrapped (the X52.8 ratchet)",
  );
  assert.ok(mig.includes("revoke insert, update, delete on declared_opens from anon, authenticated"), "DML revoked from anon/authenticated");
  assert.match(mig, /create index if not exists \w+ on declared_opens \(tenant_id, open_date_to\)/, "the (tenant_id, open_date_to) index");
  assert.match(mig, /create index if not exists \w+ on declared_opens \(tenant_id, heard_at\)/, "the (tenant_id, heard_at) index");
  assert.ok(mig.includes("notify pgrst, 'reload schema'"), "the REST-cache reload");
  // the gate is recorded where the table is defined: absorption is the END
  // state, triggered by the measured pair, never declared by feel
  assert.ok(mig.includes("declared_opens_parity"), "the absorption gate names its measurement");
});

test("X55.7: the apply-chunks copy is byte-identical", () => {
  assert.equal(
    read("../supabase/apply-chunks/0127_declared_opens.sql"),
    read("../supabase/migrations/0127_declared_opens.sql"),
    "the apply-chunk is byte-identical to the migration",
  );
});

/* ── 4: the parity measurement — the absorption gate, measured ───────── */

test("X55.7: the open-tonnage read carries the named COUNT pair — evidence-opens vs table rows", () => {
  const route = read("../app/api/data/open-tonnage/route.ts");
  assert.ok(route.includes("declared_opens_parity"), "the metric is NAMED");
  assert.ok(route.includes("evidence_opens") && route.includes("declared_opens_rows"), "both counts, side by side");
  assert.ok(route.includes('from("open_tonnage_current")') && route.includes('from("declared_opens")'), "evidence plane measured against the table");
  assert.ok(route.includes("X42.18"), "the gate condition is recorded at the measurement");
  assert.ok(route.includes("UNMEASURED"), "a failed parity read is named, never a silent zero");
});
