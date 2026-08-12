/**
 * X46.8 — the company's role comes from what the company DOES.
 *
 * gmzhellas.com was classified snp_broker because its enriched contacts were
 * S&P people — while GMZ sat in vessel_ownership as the registry commercial
 * manager of three hulls. The pins:
 *
 *  1. a company in vessel_ownership as commercial_manager CANNOT be classified
 *     into a broker role by contact titles alone — the registry reading wins,
 *     and the message verdict is kept in classification.secondary_role WITH
 *     its evidence;
 *  2. the graph's own IMO-keyed tonnage links are the second evidence rung;
 *  3. a failed registry read writes NOTHING (a resolved company is never
 *     re-judged — a blind broker label would stand forever);
 *  4. with no tonnage evidence the message verdict stands untouched.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { fakeSupabase } from "./fake-supabase";
import { runCounterpartyResolve, registryTonnageRole } from "../lib/mining/resolve";
import { BROKER_ROLES, TONNAGE_ROLES } from "../lib/companies/roles";

const T = "t-1";

const REAL_FETCH = globalThis.fetch;
const ENV_KEYS = ["OPENROUTER_API_KEY", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"] as const;
let savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.OPENROUTER_API_KEY = "test";
  process.env.R2_ACCOUNT_ID = "acct";
  process.env.R2_ACCESS_KEY_ID = "key";
  process.env.R2_SECRET_ACCESS_KEY = "secret";
});
afterEach(() => {
  globalThis.fetch = REAL_FETCH;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const envelope = (content: unknown) => JSON.stringify({
  model: "test",
  choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }],
  usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
});
/** The S&P-flavoured message verdict — GMZ's actual failure shape. */
function stubVerdict(role: string) {
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? "{}") as { response_format?: { json_schema?: { name?: string } } };
    const name = body.response_format?.json_schema?.name ?? "";
    if (name === "counterparty_role") {
      return new Response(envelope({
        role, can_supply_tonnage: false,
        evidence: "2 of 3 enriched contacts are S&P desk titles (Director – ship sale & purchase; sale and purchase broker)",
        artifact_note: "short dry-cargo circulars, no fixtures",
      }), { status: 200 });
    }
    return new Response("{}", { status: 200 }); // R2 GETs land here
  }) as typeof fetch;
}

function gmzTables(over: Record<string, Record<string, unknown>[]> = {}) {
  return {
    companies: [{ id: "co-gmz", tenant_id: T, name: "GMZ Ship Management Co (Hellas) SA", role: null, can_supply_tonnage: null, company_imo: 5800001, classification: null }],
    contacts: [{ id: "ct-1", tenant_id: T, company_id: "co-gmz", channel_ids: { email: [{ v: "chartering@gmzhellas.com" }] } }],
    messages: [
      { id: "m-1", tenant_id: T, received_at: "2026-07-20T09:00:00Z", raw_ref: "r2://raw-messages/raw/x/raw-x.json", direction: "inbound", is_own_origin: false, sender: "chartering@gmzhellas.com" },
      { id: "m-2", tenant_id: T, received_at: "2026-07-21T09:00:00Z", raw_ref: "r2://raw-messages/raw/x/raw-x.json", direction: "inbound", is_own_origin: false, sender: "chartering@gmzhellas.com" },
      { id: "m-3", tenant_id: T, received_at: "2026-07-22T09:00:00Z", raw_ref: "r2://raw-messages/raw/x/raw-x.json", direction: "inbound", is_own_origin: false, sender: "chartering@gmzhellas.com" },
    ],
    relationship_notes: [],
    ...over,
  };
}

test("X46.8 acceptance: the registry's commercial_manager is never a broker by contact titles — the reading flips, the verdict is kept as secondary", async () => {
  stubVerdict("snp_broker");
  const db = fakeSupabase(gmzTables({
    vessel_ownership: [
      { imo: 9128154, registered_name: "NEW VICTORY", commercial_manager_imo: 5800001, beneficial_owner_imo: null, operator_imo: null },
      { imo: 9128155, registered_name: "NEW LIBERTY", commercial_manager_imo: 5800001, beneficial_owner_imo: null, operator_imo: null },
      { imo: 9128156, registered_name: "AGORA", commercial_manager_imo: 5800001, beneficial_owner_imo: null, operator_imo: null },
    ],
    vessel_contacts: [],
  }));
  const stats = await runCounterpartyResolve(T, 25, db.db);
  assert.equal(stats.resolved, 1);
  assert.equal(stats.registry_overrides, 1, "the veto fired and is counted");

  const write = db.to("companies").find((w) => w.op === "update" && "role" in (w.row as Record<string, unknown>));
  assert.ok(write);
  const payload = write!.row as Record<string, unknown>;
  assert.equal(payload.role, "operator", "registry commercial_manager → operator — never snp_broker off the contact mix");
  assert.equal(payload.can_supply_tonnage, true, "three hulls under its control");
  const cls = payload.classification as { secondary_role: { role: string; evidence: string; overridden_by: string } };
  assert.equal(cls.secondary_role.role, "snp_broker", "the competing reading is KEPT, not dropped");
  assert.match(cls.secondary_role.evidence, /S&P desk titles/, "with its evidence");
  assert.equal(cls.secondary_role.overridden_by, "registry_tonnage");

  const note = db.to("relationship_notes").find((w) => w.op === "insert");
  const deriv = (note!.row as Record<string, unknown>).derivation as Record<string, unknown>;
  assert.equal(deriv.registry_role, "operator");
  assert.match(String(deriv.registry_evidence), /commercial_manager of 3/, "the derivation quotes the registry evidence");
});

test("X46.8: the graph's own tonnage links are the second rung (no company_imo needed)", async () => {
  const db = fakeSupabase({
    vessel_ownership: [],
    vessel_contacts: [
      { id: "v1", tenant_id: T, company_id: "co-graph", imo: 9128154, relation: "operates", sign: 1 },
      { id: "v2", tenant_id: T, company_id: "co-graph", imo: 8404460, relation: "commercial_operator", sign: 1 },
      { id: "v3", tenant_id: T, company_id: "co-graph", imo: null, relation: "operates", sign: 1 }, // imo-less: excluded
      { id: "v4", tenant_id: T, company_id: "co-other", imo: 7000001, relation: "operates", sign: 1 },
    ],
  });
  const ev = await registryTonnageRole(db.db, T, { id: "co-graph", company_imo: null });
  assert.ok(ev);
  assert.equal(ev!.role, "operator");
  assert.deepEqual(ev!.hulls.sort(), [8404460, 9128154], "IMO-keyed links only");
  assert.match(ev!.evidence, /2 tonnage link/);

  const none = await registryTonnageRole(db.db, T, { id: "co-nobody", company_imo: null });
  assert.equal(none, null);

  // beneficial_owner outranks manager → shipowner
  const db2 = fakeSupabase({
    vessel_ownership: [{ imo: 9128154, registered_name: "NEW VICTORY", beneficial_owner_imo: 5800001, operator_imo: null, commercial_manager_imo: 999 }],
    vessel_contacts: [],
  });
  const own = await registryTonnageRole(db2.db, T, { id: "co-x", company_imo: 5800001 });
  assert.equal(own!.role, "shipowner");
});

test("X46.8: a failed registry read writes NOTHING — the company stays unresolved for the next round", async () => {
  stubVerdict("snp_broker");
  const db = fakeSupabase(gmzTables(), { errors: { vessel_ownership: { message: "statement timeout" } } });
  const stats = await runCounterpartyResolve(T, 25, db.db);
  assert.equal(stats.resolved, 0, "no blind verdict is written");
  assert.ok(stats.errors.some((e) => e.includes("registry tonnage read") && e.includes("statement timeout")), "the failure is named");
  const roleWrite = db.to("companies").filter((w) => w.op === "update" && "role" in ((w.row ?? {}) as Record<string, unknown>));
  assert.equal(roleWrite.length, 0, "the broker label never lands — a resolved company is never re-judged");
});

test("X46.8: with no tonnage evidence the message verdict stands, untouched", async () => {
  stubVerdict("cargo_broker");
  const db = fakeSupabase(gmzTables({ vessel_ownership: [], vessel_contacts: [] }));
  const stats = await runCounterpartyResolve(T, 25, db.db);
  assert.equal(stats.resolved, 1);
  assert.equal(stats.registry_overrides ?? 0, 0);
  const write = db.to("companies").find((w) => w.op === "update" && "role" in (w.row as Record<string, unknown>));
  const payload = write!.row as Record<string, unknown>;
  assert.equal(payload.role, "cargo_broker");
  assert.equal(payload.can_supply_tonnage, false);
  assert.equal(payload.classification, undefined, "no competing reading — no secondary_role invented");
});

test("X46.8: the role vocabulary — tonnage readings outrank every broker reading", () => {
  const brokerSet = new Set<string>(BROKER_ROLES);
  for (const t of TONNAGE_ROLES) assert.ok(!brokerSet.has(t as string), "the vocabularies are disjoint");
  assert.ok(BROKER_ROLES.includes("snp_broker"), "the GMZ misclassification is a broker reading");
});
