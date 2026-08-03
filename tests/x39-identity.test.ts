/**
 * X39 — company identity & the vessel⇄operator link. The pure rules (the one
 * normalizer, the key ladder, the churn decision, the tier order) are probed
 * directly; the compose gate and the graph writer are EXECUTED with an
 * injected client (the a3 pattern). The cases are the campaign weeks'
 * attribution failures: Kamer-"marine", the Wilson split, ZIFONA's denial,
 * OCEAN LEGEND's churn, Carkiroglu/Cakiroglu, BMI EMPEROR's first-person.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeCompanyName, companyKey, relationForClaim, churnDecision, tierRank, SOURCE_TIERS,
} from "../lib/companies/identity";
import { evaluateGuardrails } from "../lib/outreach/guardrails";
import { runGraphUpdate } from "../lib/mining/graph";

/* ── the fake db (a3's pattern: filters APPLIED for eq/neq/is/in) ── */

type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][]; columns: string[] | null };
function fakeDb(
  tables: Record<string, Record<string, unknown>[]>,
  opts: { insertErrors?: Record<string, { message: string; code?: string }> } = {},
) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const rec: Op = { op: "select", table, filters: [], columns: null };
      ops.push(rec);
      const rows = tables[table] ?? [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      for (const m of ["eq", "neq", "is", "in", "not", "order", "limit", "select", "or", "gt", "gte", "lt", "lte"]) {
        b[m] = (a?: unknown, c?: unknown) => {
          if (m === "select") rec.columns = typeof a === "string" ? a.split(",").map((s) => s.trim()).filter(Boolean) : null;
          else if (!["order", "limit"].includes(m)) rec.filters.push([m, String(a), c]);
          return chain();
        };
      }
      const cmp = (a: unknown, b: unknown): number => {
        if (typeof a === "number" && typeof b === "number") return a - b;
        const as = String(a), bs = String(b);
        const ad = as.includes("-") ? Date.parse(as) : NaN;
        const bd = bs.includes("-") ? Date.parse(bs) : NaN;
        if (!Number.isNaN(ad) && !Number.isNaN(bd)) return ad - bd;
        return as < bs ? -1 : as > bs ? 1 : 0;
      };
      const filtered = () =>
        rows.filter((r) => rec.filters.every(([m, c, v]) => {
          if (m === "eq") return String(r[c]) === String(v);
          if (m === "neq") return String(r[c]) !== String(v);
          if (m === "is") return v === null ? r[c] === null || r[c] === undefined : r[c] != null;
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[c])) : true;
          // range filters are APPLIED (numbers numerically, ISO strings by
          // date): the AIS window and the sign guards are range semantics,
          // and a fake that ignores them tests nothing
          if (m === "gt") return cmp(r[c], v) > 0;
          if (m === "gte") return cmp(r[c], v) >= 0;
          if (m === "lt") return cmp(r[c], v) < 0;
          if (m === "lte") return cmp(r[c], v) <= 0;
          return true; // ilike/or recorded, not applied — fixtures are the right set
        }));
      const project = (r: Record<string, unknown>) => {
        if (!rec.columns || rec.columns.includes("*")) return r;
        const out: Record<string, unknown> = {};
        for (const c of rec.columns) if (c in r) out[c] = r[c];
        return out;
      };
      b.maybeSingle = () => Promise.resolve(rec.op === "insert" || rec.op === "upsert"
        ? { data: rec.payload ? project(rec.payload as Record<string, unknown>) : null, error: opts.insertErrors?.[table] ?? null }
        : { data: filtered()[0] ? project(filtered()[0]) : null, error: null });
      b.single = () => Promise.resolve(rec.op === "insert" || rec.op === "upsert"
        ? { data: rec.payload ? project(rec.payload as Record<string, unknown>) : null, error: opts.insertErrors?.[table] ?? null }
        : { data: filtered()[0] ? project(filtered()[0]) : null, error: null });
      b.insert = (p: unknown) => { rec.op = "insert"; rec.payload = p; return chain(); };
      b.update = (p: unknown) => { rec.op = "update"; rec.payload = p; return chain(); };
      b.upsert = (p: unknown) => { rec.op = "upsert"; rec.payload = p; return chain(); };
      b.then = (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) => {
        if (rec.op === "insert" || rec.op === "upsert") {
          return Promise.resolve({ data: null, error: opts.insertErrors?.[table] ?? null }).then(ok, err);
        }
        return Promise.resolve({ data: filtered().map(project), error: null }).then(ok, err);
      };
      return b;
    },
  };
  return { client, ops };
}

/* ── X39.6 — the one normalizer ── */

test("X39.6 normalizer: diacritics, tabs and legal forms fold; a different romanization does NOT (Carkiroglu/Cakiroglu)", () => {
  assert.equal(normalizeCompanyName("ÇARKİROĞLU DENİZCİLİK\tSANAYİ"), "carkiroglu", "NFKD + mark strip + dotless-ı fold + tab + stopwords");
  assert.equal(normalizeCompanyName("Carkiroglu Denizcilik Sanayi"), "carkiroglu");
  assert.equal(normalizeCompanyName("Cakiroglu Denizcilik Sanayi"), "cakiroglu");
  assert.notEqual(
    normalizeCompanyName("ÇARKİROĞLU DENİZCİLİK"),
    normalizeCompanyName("Cakiroglu Denizcilik"),
    "transliterations stay distinct — the merge queue adjudicates, never a silent join",
  );
  assert.equal(normalizeCompanyName("  ACME\n\tShipping   Co. "), "acme", "ALL whitespace folds (the literal-TAB join break), stopwords die");
  assert.equal(normalizeCompanyName("Wilson Ship Management AS"), "wilson ship management");
  // the Kamer near-miss, stated as data: a hyphen is not whitespace, and
  // "marine" is not a legal form — the two spellings never join by string
  assert.notEqual(normalizeCompanyName("KAMER-MARINE"), normalizeCompanyName("KAMER MARINE"));
});

/* ── X39.1 — the companyKey ladder ── */

test("X39.1 companyKey: imo > domain > name+country; no rung is skipped_no_key, loud", () => {
  assert.deepEqual(
    companyKey({ company_imo: 1059600, domain: "deval.com", name: "Devbulk", country: "TR" }),
    { kind: "co:imo", value: "co:imo:1059600" },
    "the company's own IMO is identity by construction — it outranks everything",
  );
  assert.deepEqual(
    companyKey({ domain: "Devbulk.com ", name: "Devbulk", country: "TR" }),
    { kind: "co:domain", value: "co:domain:devbulk.com" },
    "mail traffic proves a domain; it survives renames and spelling",
  );
  assert.deepEqual(
    companyKey({ name: "Devbulk Denizcilik", country: "tr" }),
    { kind: "co:name", value: "co:name:devbulk:TR" },
    "name+country is the LAST rung — a claim, not an identity (fix #15 for firms)",
  );
  assert.deepEqual(
    companyKey({ name: "Devbulk Denizcilik" }),
    { kind: "skipped_no_key", value: null },
    "a name without a country builds NO key — loud, merge queue, never a fuzzy fallback",
  );
  assert.deepEqual(companyKey({}), { kind: "skipped_no_key", value: null });
});

/* ── X39.2 — the tier order ── */

test("X39.2 tier order: counterparty_said > market_corroborated > registry > web_resolution > unknown", () => {
  const ranks = SOURCE_TIERS.map((t) => tierRank(t));
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b), "the declared order IS the rank order");
  assert.ok(tierRank("counterparty_said") < tierRank("registry"), "their own word about their own ship outranks a vendor record");
  assert.ok(tierRank("registry") < tierRank("web_resolution"));
  assert.ok(tierRank("name-string-inference") > tierRank("web_resolution"), "name-string inference is not a tier — it sorts last");
  assert.ok(tierRank(null) > tierRank("web_resolution"));
});

/* ── X39.9.1 — first-person versus third-party ── */

test("X39.9.1 relationForClaim: first-person inventory is commercial_operator; third-party circulation is brokers FOREVER (BMI EMPEROR)", () => {
  assert.equal(relationForClaim({ firstPerson: true, claimKind: "ownership_offer" }).relation, "commercial_operator");
  assert.equal(
    relationForClaim({ firstPerson: false, claimKind: "ownership_offer" }).relation,
    "brokers",
    "identical sentence shape, different claim — they can offer her, they do not operate her",
  );
  assert.equal(relationForClaim({ firstPerson: true, claimKind: "vessel_mention" }).relation, "mentioned");
});

/* ── X39.9.5 — churn: supersede or dispute ── */

test("X39.9.5 churnDecision: same claimant refreshes; a stale prior is superseded; two live claims dispute; third-party moves nothing", () => {
  const prior = { contact_id: "ct-A", last_seen_at: "2026-03-01T00:00:00.000Z", relation: "commercial_operator" };
  assert.equal(churnDecision({ existing: null, incoming: { contact_id: "ct-B", seen_at: "2026-07-20T00:00:00.000Z", firstPerson: true } }).action, "write");
  assert.equal(
    churnDecision({ existing: prior, incoming: { contact_id: "ct-A", seen_at: "2026-07-20T00:00:00.000Z", firstPerson: true } }).action,
    "write",
    "the living refresh",
  );
  assert.equal(
    churnDecision({ existing: prior, incoming: { contact_id: "ct-B", seen_at: "2026-07-20T00:00:00.000Z", firstPerson: true } }).action,
    "supersede",
    "LADY ANNA: 141 days stale — the newer first-person voice owns the present (OCEAN LEGEND was sold the day before we wrote)",
  );
  assert.equal(
    churnDecision({ existing: { ...prior, last_seen_at: "2026-07-01T00:00:00.000Z" }, incoming: { contact_id: "ct-B", seen_at: "2026-07-20T00:00:00.000Z", firstPerson: true } }).action,
    "dispute",
    "two first-person claimants inside the decay window — both kept, flagged, never merged",
  );
  assert.equal(
    churnDecision({ existing: prior, incoming: { contact_id: "ct-B", seen_at: "2026-07-20T00:00:00.000Z", firstPerson: false } }).action,
    "ignore",
    "third-party circulation does not move a first-person claim, however often repeated",
  );
  // the boundary itself: exactly 90 days is INSIDE the window (dispute), 91 is out (supersede)
  const d90 = churnDecision({ existing: { ...prior, last_seen_at: "2026-04-21T00:00:00.000Z" }, incoming: { contact_id: "ct-B", seen_at: "2026-07-20T00:00:00.000Z", firstPerson: true } });
  assert.equal(d90.action, "dispute", "exactly 90 days is still inside the decay window");
  const d91 = churnDecision({ existing: { ...prior, last_seen_at: "2026-04-20T00:00:00.000Z" }, incoming: { contact_id: "ct-B", seen_at: "2026-07-20T00:00:00.000Z", firstPerson: true } });
  assert.equal(d91.action, "supersede");
});

/* ── X39.4 — the compose gate ── */

const GATE_BASE = { recentOutreach: [], activeNegotiations: [], now: new Date("2026-07-30T00:00:00.000Z") };
const FRESH_LINK = { relation: "commercial_operator", access_kind: "via_broker", source_tier: "counterparty_said", as_of: "2026-07-20T00:00:00.000Z", sign: 1, disputed: false };

test("X39.4: no graph link → the pair is refused LOUDLY (the Kamer-marine near-miss is structural)", () => {
  const v = evaluateGuardrails({ counterparty_id: "co-1", imo: 9876543 }, { ...GATE_BASE, vesselLink: null, registryRecheck: null });
  assert.equal(v.verdict, "block");
  assert.ok(v.reasons.some((r) => r.includes("no graph link")), "compose reads links — it never derives them");
});

test("X39.4: a NEGATIVE link hard-blocks — the counterparty's own denial supersedes every tier (ZIFONA)", () => {
  const v = evaluateGuardrails(
    { counterparty_id: "co-1", imo: 9876543 },
    { ...GATE_BASE, vesselLink: { ...FRESH_LINK, sign: -1 }, registryRecheck: { fetched_at: new Date().toISOString() } },
  );
  assert.equal(v.verdict, "block");
  assert.ok(v.reasons.some((r) => r.includes("denial")));
});

test("X39.4: a stale link blocks without a live re-check, and passes WITH a fresh registry one", () => {
  const stale = { ...FRESH_LINK, as_of: "2024-01-01T00:00:00.000Z" };
  const blocked = evaluateGuardrails({ counterparty_id: "co-1", imo: 9876543 }, { ...GATE_BASE, vesselLink: stale, registryRecheck: null });
  assert.equal(blocked.verdict, "block");
  assert.ok(blocked.reasons.some((r) => r.includes("stale")), "a four-year-old link outranks nothing that spoke last week");

  const allowed = evaluateGuardrails(
    { counterparty_id: "co-1", imo: 9876543 },
    { ...GATE_BASE, vesselLink: stale, registryRecheck: { fetched_at: "2026-07-01T00:00:00.000Z" } },
  );
  assert.equal(allowed.verdict, "allow", "the ONE live re-check the gate permits");
});

test("X39.4: a fresh link passes; a disputed link passes WITH a flag, never silently", () => {
  const ok = evaluateGuardrails({ counterparty_id: "co-1", imo: 9876543 }, { ...GATE_BASE, vesselLink: FRESH_LINK, registryRecheck: null });
  assert.equal(ok.verdict, "allow");
  const disp = evaluateGuardrails({ counterparty_id: "co-1", imo: 9876543 }, { ...GATE_BASE, vesselLink: { ...FRESH_LINK, disputed: true }, registryRecheck: null });
  assert.equal(disp.verdict, "allow", "disputed is a flag, not a block — two live claimants are information");
  assert.ok(disp.flags.some((f) => f.includes("disputed")));
});

test("X39.4: the gate only fires when a vessel is named AND the caller wired the link (back-compat)", () => {
  const noVessel = evaluateGuardrails({ counterparty_id: "co-1" }, { ...GATE_BASE, recentOutreach: [], activeNegotiations: [] });
  assert.equal(noVessel.verdict, "allow", "no imo — the gate has nothing to vouch for or against");
  const unwired = evaluateGuardrails({ counterparty_id: "co-1", imo: 9876543 }, { ...GATE_BASE });
  assert.equal(unwired.verdict, "allow", "vesselLink undefined = a caller that has not migrated — never a silent block");
});

/* ── X39.9 — the graph's behavioural ladder, executed ── */

const GRAPH_TABLES = {
  mining_cursor: [] as Record<string, unknown>[],
  evidence: [
    { id: "ev-1", tenant_id: "t-1", fact_type: "open_tonnage", payload: { subject: "BMI EMPEROR", dwt: 6259, load_port: "Constantza" }, imo: 9876543, source_message_id: "m-1", observed_at: "2026-07-28T09:00:00.000Z", extracted_at: "2026-07-28T10:00:00.000Z" },
  ],
  messages: [{ id: "m-1", sender: "+905326165563", channel: "whatsapp", is_own_origin: false, received_at: "2026-07-28T09:00:00.000Z" }],
  contacts: [{ id: "ct-1", tenant_id: "t-1", company_id: "co-1", channel_ids: { wa: [{ v: "+90 532 616 55 63" }] } }],
  companies: [{ id: "co-1", tenant_id: "t-1", role: null }],
  logical_sources: [] as Record<string, unknown>[],
};

test("X39.9.3: the FIRST first-person offer earns brokers — one message never confers operatorship (BMI EMPEROR, rung 1)", async () => {
  const db = fakeDb({ ...GRAPH_TABLES, vessel_contacts: [], vessel_positions: [] });
  const stats = await runGraphUpdate("t-1", db.client as never);
  assert.equal(stats.links_written, 1);
  const link = db.ops.find((o) => o.table === "vessel_contacts" && o.op === "insert")!.payload as Record<string, unknown>;
  assert.equal(link.relation, "brokers", "first-person offer, first sighting — the ladder starts at brokers");
  assert.equal(link.source_tier, "counterparty_said", "their own voice about their own ship — the strongest tier there is");
  assert.equal(link.as_of, "2026-07-28T09:00:00.000Z", "as_of is the MESSAGE date (X31.1), never ingest time");
  assert.equal(link.access_kind, "via_broker");
});

test("X39.9.3: the SECOND observation upgrades brokers → commercial_operator as a NEW row (the ladder, not a dupe)", async () => {
  const db = fakeDb({
    ...GRAPH_TABLES,
    vessel_contacts: [
      { id: "vc-prior", tenant_id: "t-1", vessel_key: "9876543", contact_id: "ct-1", relation: "brokers", n_observations: 1, last_seen_at: "2026-07-15T09:00:00.000Z" },
    ],
    vessel_positions: [],
  });
  const stats = await runGraphUpdate("t-1", db.client as never);
  assert.equal(stats.links_written, 1, "the unique key includes relation — the upgrade is a new row, not a 23505");
  const link = db.ops.find((o) => o.table === "vessel_contacts" && o.op === "insert")!.payload as Record<string, unknown>;
  assert.equal(link.relation, "commercial_operator", "repeated first-person positions climb the ladder");
  assert.equal(link.access_kind, "via_broker", "they operate, not own — the route is through them");
});

test("X39.9.5: a rival first-person claimant inside the decay window flags BOTH rows disputed, never merges", async () => {
  const db = fakeDb({
    ...GRAPH_TABLES,
    vessel_contacts: [
      { id: "vc-prior", tenant_id: "t-1", vessel_key: "9876543", contact_id: "ct-1", relation: "brokers", n_observations: 1, last_seen_at: "2026-07-15T09:00:00.000Z" },
      { id: "vc-rival", tenant_id: "t-1", vessel_key: "9876543", contact_id: "ct-2", relation: "commercial_operator", n_observations: 2, last_seen_at: "2026-07-10T09:00:00.000Z" },
    ],
    vessel_positions: [],
  });
  await runGraphUpdate("t-1", db.client as never);
  const dispute = db.ops.find((o) => o.table === "vessel_contacts" && o.op === "update" && (o.payload as Record<string, unknown>).disputed === true);
  assert.ok(dispute, "the EXISTING claimant is flagged disputed in place");
  const link = db.ops.find((o) => o.table === "vessel_contacts" && o.op === "insert")!.payload as Record<string, unknown>;
  assert.equal(link.disputed, true, "the NEW claim lands disputed too — both kept, outbound to the most recent");
});

test("X39.9.6: the AIS witness stamps when stated intention matches observed movement", async () => {
  const db = fakeDb({
    ...GRAPH_TABLES,
    vessel_contacts: [],
    vessel_positions: [{ imo: 9876543, destination_text: "CONSTANTZA", ts: "2026-07-27T00:00:00.000Z" }],
  });
  await runGraphUpdate("t-1", db.client as never);
  const witness = db.ops.find((o) => o.table === "vessel_contacts" && o.op === "update" && (o.payload as Record<string, unknown>).ais_witness === true);
  assert.ok(witness, "the claimed operator said Constantza; the ship said Constantza — free evidence, unfakeable retroactively");
});

test("X39.9.6: no matching movement, no witness — the stamp is earned, never default", async () => {
  const db = fakeDb({
    ...GRAPH_TABLES,
    vessel_contacts: [],
    vessel_positions: [{ imo: 9876543, destination_text: "NOVOROSSIYSK", ts: "2026-07-27T00:00:00.000Z" }],
  });
  await runGraphUpdate("t-1", db.client as never);
  assert.ok(!db.ops.some((o) => o.table === "vessel_contacts" && o.op === "update" && (o.payload as Record<string, unknown>).ais_witness === true));
});

/* ── the X39 bounty round: regressions pinned ── */

test("bounty #4: a NEGATIVE rival is a denial, not a dispute — never flagged", async () => {
  const db = fakeDb({
    ...GRAPH_TABLES,
    vessel_contacts: [
      { id: "vc-prior", tenant_id: "t-1", vessel_key: "9876543", contact_id: "ct-1", relation: "brokers", sign: 1, n_observations: 1, last_seen_at: "2026-07-15T09:00:00.000Z" },
      { id: "vc-denial", tenant_id: "t-1", vessel_key: "9876543", contact_id: "ct-2", relation: "commercial_operator", sign: -1, n_observations: 2, last_seen_at: "2026-07-10T09:00:00.000Z" },
    ],
    vessel_positions: [],
  });
  await runGraphUpdate("t-1", db.client as never);
  assert.ok(
    !db.ops.some((o) => o.table === "vessel_contacts" && o.op === "update" && (o.payload as Record<string, unknown>).disputed === true),
    "a denial on record is not a rival claim — flagging it disputed mislabels the denial and flag-noises the gate",
  );
  const link = db.ops.find((o) => o.table === "vessel_contacts" && o.op === "insert")!.payload as Record<string, unknown>;
  assert.equal(link.disputed, undefined, "the fresh claim lands clean when the only 'rival' is a denial");
});

test("bounty #9: the upgrade carries the earlier sightings forward (n_observations = prior + 1)", async () => {
  const db = fakeDb({
    ...GRAPH_TABLES,
    vessel_contacts: [
      { id: "vc-prior", tenant_id: "t-1", vessel_key: "9876543", contact_id: "ct-1", relation: "brokers", n_observations: 4, last_seen_at: "2026-07-15T09:00:00.000Z" },
    ],
    vessel_positions: [],
  });
  await runGraphUpdate("t-1", db.client as never);
  const link = db.ops.find((o) => o.table === "vessel_contacts" && o.op === "insert")!.payload as Record<string, unknown>;
  assert.equal(link.relation, "commercial_operator");
  assert.equal(link.n_observations, 5, "the graph's weight metric does not forget the four pre-upgrade sightings");
});

test("bounty: a denial is never refreshed back to life — the 23505 path reads sign > 0 only", async () => {
  const db = fakeDb(
    {
      ...GRAPH_TABLES,
      vessel_contacts: [
        { id: "vc-denial", tenant_id: "t-1", vessel_key: "9876543", contact_id: "ct-1", relation: "brokers", sign: -1, n_observations: 1, last_seen_at: "2026-07-01T09:00:00.000Z" },
      ],
      vessel_positions: [],
    },
    { insertErrors: { vessel_contacts: { message: "dup", code: "23505" } } },
  );
  const stats = await runGraphUpdate("t-1", db.client as never);
  assert.equal(stats.links_refreshed, 0, "the denied row is NOT refreshed — the tombstone stands");
  assert.ok(
    !db.ops.some((o) => o.table === "vessel_contacts" && o.op === "update"),
    "no write touches the denial — it stays exactly as the counterparty dated it",
  );
});

test("bounty: after a denial the ladder re-climbs from ZERO — a denied prior is not a sighting", async () => {
  const db = fakeDb({
    ...GRAPH_TABLES,
    vessel_contacts: [
      { id: "vc-denial", tenant_id: "t-1", vessel_key: "9876543", contact_id: "ct-1", relation: "brokers", sign: -1, n_observations: 5, last_seen_at: "2026-07-01T09:00:00.000Z" },
    ],
    vessel_positions: [],
  });
  await runGraphUpdate("t-1", db.client as never);
  const link = db.ops.find((o) => o.table === "vessel_contacts" && o.op === "insert")!.payload as Record<string, unknown>;
  assert.equal(link.relation, "brokers", "five sightings that ended in a denial do not count toward operatorship");
});

test("bounty #7: a later non-matching fix does not hide the corroborating one", async () => {
  const db = fakeDb({
    ...GRAPH_TABLES,
    vessel_contacts: [],
    vessel_positions: [
      { imo: 9876543, destination_text: "AT SEA", ts: "2026-07-29T00:00:00.000Z" },
      { imo: 9876543, destination_text: "CONSTANTZA", ts: "2026-07-27T12:00:00.000Z" },
    ],
  });
  await runGraphUpdate("t-1", db.client as never);
  assert.ok(
    db.ops.some((o) => o.table === "vessel_contacts" && o.op === "update" && (o.payload as Record<string, unknown>).ais_witness === true),
    "the witness scans the window, not just the latest fix",
  );
});

test("bounty #8: a fix outside the window stamps nothing, and a whitespace load_port is noise", async () => {
  const db = fakeDb({
    ...GRAPH_TABLES,
    vessel_contacts: [],
    vessel_positions: [{ imo: 9876543, destination_text: "CONSTANTZA", ts: "2026-08-20T00:00:00.000Z" }], // 23 days after the claim — outside the fortnight
  });
  await runGraphUpdate("t-1", db.client as never);
  assert.ok(!db.ops.some((o) => o.table === "vessel_contacts" && o.op === "update" && (o.payload as Record<string, unknown>).ais_witness === true));

  const db2 = fakeDb({
    ...GRAPH_TABLES,
    evidence: [{ ...GRAPH_TABLES.evidence[0], payload: { subject: "BMI EMPEROR", load_port: "  " } }],
    vessel_contacts: [],
    vessel_positions: [{ imo: 9876543, destination_text: "FOR ORDERS", ts: "2026-07-28T00:00:00.000Z" }],
  });
  await runGraphUpdate("t-1", db2.client as never);
  assert.ok(
    !db2.ops.some((o) => o.table === "vessel_contacts" && o.op === "update" && (o.payload as Record<string, unknown>).ais_witness === true),
    'a whitespace payload matched every destination containing a space — the witness was a tautology',
  );
});

test("bounty #5: an all-legal-form company string normalizes to EMPTY — the merge guard keys on it", () => {
  assert.equal(normalizeCompanyName("Shipping Co Ltd"), "");
  assert.equal(normalizeCompanyName("GmbH"), "");
  assert.equal(normalizeCompanyName("Limited Company"), "");
  // and the import route's guard: an empty normalized key is NO company —
  // pinned here so the empty-merge can never come back silently
  assert.notEqual(normalizeCompanyName("Kamer Marine"), "", "a real name never empties");
});
