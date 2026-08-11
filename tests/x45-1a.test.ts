/**
 * X45.1a — the COMMERCIAL-CONTROL fleet plane (SOW X45.5.6 acceptance):
 *
 *   "a seeded operator with NO company IMO, hard-identified by verified
 *    domain, accrues a commercial fleet from a circular + a TC disclosure —
 *    each link kind: commercial_control with source and date; her risk-gate
 *    pass inherits across that fleet keyed on the domain; a link past its
 *    validity window drops out of 'controls now' while staying in history."
 *
 * The registry plane (fleet-sync) keys company_imo | name_keyed; this plane
 * keys company IMO when present, else the verified domain — NEVER the comms
 * name (X39.1 rungs 1–2 only, because the risk gate inherits through these
 * keys and a fuzzy key would be a fuzzy inheritance).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fakeSupabase } from "./fake-supabase";
import {
  accrueCommercialControl, commercialFleetNow, commercialControlKeysForImo,
  commercialControlKey, linkIsCurrent,
} from "../lib/discovery/commercial-control";
import { runRiskGate } from "../lib/engine/matching/risk-gates";
import { RISK_AREAS } from "../lib/engine/matching/x40-config";

const TENANT = "11111111-1111-1111-1111-111111111111";
const NOW = new Date("2026-08-10T00:00:00.000Z");
const GOA_LEG = [RISK_AREAS.goa];
/* the fixture's own evidence handles — asserted as write-vs-input carry-through */
const CIRCULAR_SRC = "circular:msg_100";
const DISCLOSURE_SRC = "tc_disclosure:td_7";

/** The seeded operator: NO company IMO, hard-identified by her verified domain. */
const OPERATOR = { id: "co_acme", name: "Acme Ops", company_imo: null, domain: "acme-ops.com" };

/* ── the writer: accrual from evidence ───────────────────────────────── */

test("X45.1a: a domain-keyed operator accrues a commercial fleet from a circular + a TC disclosure", async () => {
  const { db, writes } = fakeSupabase({ commercial_control_links: [] });
  const stats = await accrueCommercialControl(db, TENANT, OPERATOR, [
    // the circular: one message naming her as operator of TWO hulls
    { imo: 9600001, vessel_name: "TC ALPHA", source: CIRCULAR_SRC, source_date: "2026-08-01T09:00:00.000Z", valid_until: "2026-09-01T00:00:00.000Z" },
    { imo: 9600002, vessel_name: "TC BETA", source: CIRCULAR_SRC, source_date: "2026-08-01T09:00:00.000Z", valid_until: "2026-09-01T00:00:00.000Z" },
    // the TC disclosure: one more hull, window open-ended
    { imo: 9600003, vessel_name: "TC GAMMA", source: DISCLOSURE_SRC, source_date: "2026-08-03T12:00:00.000Z", valid_until: null },
  ]);
  assert.equal(stats.key, "co:domain:acme-ops.com", "no company IMO → the verified domain keys the plane");
  assert.equal(stats.links_written, 3);
  assert.deepEqual(stats.refusals, []);
  const rows = writes.filter((w) => w.table === "commercial_control_links" && w.op === "insert").map((w) => w.row as Record<string, unknown>);
  assert.equal(rows.length, 3);
  for (const r of rows) {
    assert.equal(r.kind, "commercial_control", "every link carries the kind");
    assert.equal(r.domain, "acme-ops.com", "keyed on the domain…");
    assert.equal(r.company_imo, null, "…with NO company IMO invented");
    assert.ok(typeof r.source === "string" && (r.source as string).length > 0, "each link names its source");
    assert.ok(Number.isFinite(Date.parse(String(r.source_date))), "each link carries the evidence's own date");
    assert.equal(r.tenant_id, TENANT);
  }
  assert.ok(rows.some((r) => r.source === CIRCULAR_SRC && r.imo === 9600001));
  assert.ok(rows.some((r) => r.source === DISCLOSURE_SRC && r.imo === 9600003 && r.valid_until === null), "the disclosure's open window stays open");
});

test("X45.1a: a company WITH an IMO keys co:imo — the domain rides along, never replaces rung 1", async () => {
  const { db, writes } = fakeSupabase({ commercial_control_links: [] });
  const stats = await accrueCommercialControl(db, TENANT, { id: "co_big", company_imo: 5656789, domain: "big-ops.com" }, [
    { imo: 9600009, vessel_name: "TC DELTA", source: "circular:msg_200", source_date: "2026-08-02T00:00:00.000Z", valid_until: null },
  ]);
  assert.equal(stats.key, "co:imo:5656789");
  const row = writes.find((w) => w.table === "commercial_control_links")!.row as Record<string, unknown>;
  assert.equal(row.company_imo, 5656789, "the IMO is the key…");
  assert.equal(row.domain, "big-ops.com", "…the domain stays on the row as the secondary rung");
});

test("X45.1a: NO IMO and NO domain is a named refusal — the comms name never keys this plane", async () => {
  const { db, writes } = fakeSupabase({ commercial_control_links: [] });
  const stats = await accrueCommercialControl(db, TENANT, { id: "co_name_only", name: "Acme Ops" }, [
    { imo: 9600001, vessel_name: "TC ALPHA", source: CIRCULAR_SRC, source_date: "2026-08-01T09:00:00.000Z" },
  ]);
  assert.equal(stats.key, null);
  assert.equal(stats.links_written, 0);
  assert.equal(writes.filter((w) => w.table === "commercial_control_links").length, 0, "nothing written");
  assert.ok(stats.refusals.some((r) => r.includes("NO company IMO and NO verified domain") && r.includes("never keys")), `the refusal is named; got: ${stats.refusals.join(" | ")}`);
  assert.equal(commercialControlKey({ company_imo: null, domain: null }), null, "the key function itself never falls through to a name");
});

test("X45.1a: a re-heard (hull, source) never duplicates; a later window end extends the living link", async () => {
  const { db, writes } = fakeSupabase({
    commercial_control_links: [
      { id: "lnk_1", tenant_id: TENANT, company_imo: null, domain: "acme-ops.com", imo: 9600001, vessel_name: "TC ALPHA", kind: "commercial_control", source: CIRCULAR_SRC, valid_until: "2026-09-01T00:00:00.000Z" },
    ],
  });
  const stats = await accrueCommercialControl(db, TENANT, OPERATOR, [
    { imo: 9600001, vessel_name: "TC ALPHA", source: CIRCULAR_SRC, source_date: "2026-08-05T00:00:00.000Z", valid_until: "2026-09-15T00:00:00.000Z" },
  ]);
  assert.equal(stats.links_written, 0);
  assert.equal(stats.links_existing, 1);
  assert.equal(stats.windows_extended, 1);
  const upd = writes.find((w) => w.op === "update");
  assert.ok(upd, "the window extension is an update on the living link");
  assert.equal((upd!.row as Record<string, unknown>).valid_until, "2026-09-15T00:00:00.000Z");
});

/* ── the window: controls-now versus history ─────────────────────────── */

test("X45.1a: linkIsCurrent — open-ended never expires, a future start is not current, garbage is not validity", () => {
  assert.equal(linkIsCurrent({ valid_from: "2026-08-01", valid_until: null }, NOW), true);
  assert.equal(linkIsCurrent({ valid_from: "2026-08-01", valid_until: "2026-09-01" }, NOW), true);
  assert.equal(linkIsCurrent({ valid_from: "2026-07-01", valid_until: "2026-08-01" }, NOW), false, "past the window");
  assert.equal(linkIsCurrent({ valid_from: "2026-09-01", valid_until: null }, NOW), false, "a future-dated link is not current yet");
  assert.equal(linkIsCurrent({ valid_from: "not-a-date", valid_until: null }, NOW), false, "garbage never invents validity");
});

/** The fleet the gate reads: three current hulls + one whose TC ended. */
const LINKS: Record<string, unknown>[] = [
  { id: "l1", tenant_id: TENANT, company_imo: null, domain: "acme-ops.com", imo: 9600001, vessel_name: "TC ALPHA", kind: "commercial_control", source: CIRCULAR_SRC, source_date: "2026-08-01T09:00:00.000Z", valid_from: "2026-08-01T09:00:00.000Z", valid_until: "2026-09-01T00:00:00.000Z" },
  { id: "l2", tenant_id: TENANT, company_imo: null, domain: "acme-ops.com", imo: 9600002, vessel_name: "TC BETA", kind: "commercial_control", source: CIRCULAR_SRC, source_date: "2026-08-01T09:00:00.000Z", valid_from: "2026-08-01T09:00:00.000Z", valid_until: "2026-09-01T00:00:00.000Z" },
  { id: "l3", tenant_id: TENANT, company_imo: null, domain: "acme-ops.com", imo: 9600003, vessel_name: "TC GAMMA", kind: "commercial_control", source: DISCLOSURE_SRC, source_date: "2026-08-03T12:00:00.000Z", valid_from: "2026-08-03T12:00:00.000Z", valid_until: null },
  // the expired charter: redelivered 2026-08-01, nine days before NOW
  { id: "l4", tenant_id: TENANT, company_imo: null, domain: "acme-ops.com", imo: 9600004, vessel_name: "TC EPSILON", kind: "commercial_control", source: "circular:msg_090", source_date: "2026-06-01T09:00:00.000Z", valid_from: "2026-06-01T09:00:00.000Z", valid_until: "2026-08-01T00:00:00.000Z" },
];

test("X45.1a: a link past its validity window drops out of 'controls now' and stays in history", async () => {
  const { db } = fakeSupabase({ commercial_control_links: LINKS });
  const fleet = await commercialFleetNow(db, TENANT, OPERATOR, NOW);
  assert.equal(fleet.key, "co:domain:acme-ops.com");
  assert.deepEqual(fleet.current.map((l) => l.imo).sort(), [9600001, 9600002, 9600003], "controls-now is the live window only");
  assert.equal(fleet.history.length, 4, "the expired link stays in history — 'what did she control in June' stays answerable");
  assert.ok(fleet.history.some((l) => l.imo === 9600004), "TC EPSILON is history, named, not deleted");
});

/* ── the risk-gate inheritance across the commercial fleet ───────────── */

test("X45.1a: the risk-gate pass inherits across the commercial-control fleet, keyed on the domain", async () => {
  // END TO END: links table → the operatorFor read → gate candidates → verdicts.
  const { db } = fakeSupabase({ commercial_control_links: LINKS });
  const keysFor = async (imo: number) => commercialControlKeysForImo(db, TENANT, imo, NOW);

  const r = runRiskGate(GOA_LEG, [
    // TC ALPHA proves the willingness with her own track…
    { imo: 9600001, name: "TC ALPHA", operator: null, commercial_control: await keysFor(9600001),
      track: { portCalls: [], corridorPresence: [{ corridor: "goa", at: "2026-07-15T00:00:00Z" }] } },
    // …her fleet-mates carry no track of their own (watched, provably absent)…
    { imo: 9600002, name: "TC BETA", operator: null, commercial_control: await keysFor(9600002),
      track: { portCalls: [], corridorPresence: [] } },
    { imo: 9600003, name: "TC GAMMA", operator: null, commercial_control: await keysFor(9600003),
      track: { portCalls: [], corridorPresence: [] } },
    // …the redelivered hull's link expired (the read yields NO key)…
    { imo: 9600004, name: "TC EPSILON", operator: null, commercial_control: await keysFor(9600004),
      track: { portCalls: [], corridorPresence: [] } },
    // …and a stranger with a registry-plane controller nobody proved.
    { imo: 9700005, name: "STRANGER", operator: "Other Ltd", operator_as_of: "2026-06-01",
      track: { portCalls: [], corridorPresence: [] } },
  ], NOW);

  assert.equal(r.verdicts.get(9600001)!.status, "proven");
  assert.ok(r.proven_operators.has("co:domain:acme-ops.com"), "the proven hull seeds the operator set keyed on the DOMAIN");
  for (const imo of [9600002, 9600003]) {
    const v = r.verdicts.get(imo)!;
    assert.equal(v.status, "inherited", `${imo} inherits across the commercial fleet`);
    assert.ok(v.legs[0].basis.includes("COMMERCIAL-CONTROL fleet"), `the plane is named in the basis; got: ${v.legs[0].basis}`);
    assert.ok(v.legs[0].basis.includes("co:domain:acme-ops.com"), "the domain key is quotable from the basis");
    assert.ok(v.legs[0].basis.includes("NEVER inherited"), "sanctions screening is never inherited — the boundary rides");
  }
  assert.equal(r.verdicts.get(9600004)!.status, "unproven",
    "the expired TC link produced no key — out of 'controls now', so NO inheritance (in history only)");
  assert.equal(r.verdicts.get(9700005)!.status, "unproven", "the stranger's registry controller was never proven");
});

test("X45.1a: a registry-plane key and a commercial key coexist — the proven registry controller still wins first", async () => {
  const { db } = fakeSupabase({ commercial_control_links: LINKS });
  const commercial = await commercialControlKeysForImo(db, TENANT, 9600002, NOW);
  const r = runRiskGate(GOA_LEG, [
    // the registry-plane proof: LDC's own hull, proven
    { imo: 9700001, name: "LDC-OWNED", operator: "LDC", operator_as_of: "2026-06-01",
      track: { portCalls: [], corridorPresence: [{ corridor: "goa", at: "2026-07-15T00:00:00Z" }] } },
    // TC BETA: registered to LDC AND commercially controlled by Acme — LDC proven, Acme not
    { imo: 9600002, name: "TC BETA", operator: "LDC", operator_as_of: "2026-06-01", commercial_control: commercial,
      track: { portCalls: [], corridorPresence: [] } },
  ], NOW);
  const v = r.verdicts.get(9600002)!;
  assert.equal(v.status, "inherited");
  assert.ok(v.legs[0].inherited_via?.includes("LDC"), "the registry plane takes precedence when both match");
  assert.ok(!v.legs[0].basis.includes("COMMERCIAL-CONTROL"), "no commercial-plane claim when the registry plane carried it");
});

/* ── the wiring pins ─────────────────────────────────────────────────── */

test("X45.1a: the lane's operatorFor consults the links table, and the gate carries the second plane (source pins)", () => {
  const laneRunSrc = readFileSync(new URL("../lib/engine/matching/lane-run.ts", import.meta.url), "utf8");
  assert.ok(/commercialControlKeysForImo\(db, tenant_id, imo\)/.test(laneRunSrc),
    "operatorFor keys the commercial plane per candidate, tenant-scoped");
  const laneSrc = readFileSync(new URL("../lib/engine/matching/x40-lane.ts", import.meta.url), "utf8");
  assert.ok(/commercial_control: operator\?\.commercial_control/.test(laneSrc),
    "the gate candidate receives the commercial keys");
  const gateSrc = readFileSync(new URL("../lib/engine/matching/risk-gates.ts", import.meta.url), "utf8");
  assert.ok(gateSrc.includes('plane: "commercial_control"'), "the gate's pass 2 spans both planes");
});
