/**
 * X46.7 — vessel_contacts.imo NOT NULL, and honesty until it lands.
 *
 *  1. the migration resolves-or-moves every null-imo row BEFORE the
 *     constraint (vessels unique-name, then the curated alias mirror, then
 *     company_contacts with the id preserved), and the alter is the DB's own
 *     proof that zero nulls remain;
 *  2. the resolver promotes honestly: a unique name links, an ambiguous or
 *     unknown name stays company-grade, NAMED — never a guess;
 *  3. the write lane (lib/mining/graph.ts) reroutes name-only sightings to
 *     company_contacts — behavior pinned in tests/a3-mining.test.ts;
 *  4. every read path that joins vessel_contacts states the null rate until
 *     the constraint lands: the lane attach (attachLanes), the ops
 *     graph_links panel, the MCP vessel_graph read.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeSupabase } from "./fake-supabase";
import { attachLanes, vesselGraphNullNote } from "../lib/engine/matching/lanes";
import { promoteCompanyContacts, resolveVesselNameImos } from "../lib/contacts/company-contacts";

const T = "t-1";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

/* ── the null-rate note ── */

test("X46.7: the lane read states the graph's null rate — and goes quiet at zero", async () => {
  const withNulls = fakeSupabase({
    vessel_contacts: [
      { id: "v1", tenant_id: T, imo: 9128154 },
      { id: "v2", tenant_id: T, imo: null },
      { id: "v3", tenant_id: T, imo: null },
      { id: "v4", tenant_id: T, imo: null },
      { id: "v5", tenant_id: T, imo: 8404460 },
    ],
  });
  const note = await vesselGraphNullNote(withNulls.db, T);
  assert.ok(note);
  assert.match(note!, /3\/5 rows \(60%\) carry no IMO/, "the rate is stated, not rounded away");
  assert.match(note!, /invisible to hull lookups until the X46.7 constraint lands/);

  const clean = fakeSupabase({ vessel_contacts: [{ id: "v1", tenant_id: T, imo: 9128154 }] });
  assert.equal(await vesselGraphNullNote(clean.db, T), null, "post-constraint there is nothing to say");

  const broken = fakeSupabase({ vessel_contacts: [] }, { errors: { vessel_contacts: { message: "connection reset" } } });
  const loud = await vesselGraphNullNote(broken.db, T);
  assert.match(loud!, /UNREADABLE \(connection reset\)/, "a failed count is loud, never a silent zero");
});

test("X46.7: attachLanes appends the null-rate note to every candidate's lane", async () => {
  const db = fakeSupabase({
    vessel_contacts: [
      { id: "v1", tenant_id: T, imo: 9128154, contact_id: "ct-1", company_id: "co-1", access_kind: "direct_owner", sign: 1 },
      { id: "v2", tenant_id: T, imo: null, contact_id: null, company_id: "co-2", sign: 1 },
    ],
    contacts: [{ id: "ct-1", tenant_id: T, company_id: "co-1", channel_ids: { email: [{ v: "desk@gmzhellas.com" }] } }],
    vessel_ownership: [],
  });
  const lanes = await attachLanes(db.db, T, [{ imo: 9128154, name: "NEW VICTORY" }]);
  assert.equal(lanes.length, 1);
  assert.equal(lanes[0].status, "direct");
  assert.match(lanes[0].note ?? "", /1\/2 rows \(50%\) carry no IMO/, "the lane read carries the graph's own caveat");
});

/* ── the resolver ── */

test("X46.7: the resolver links a unique name, and an ambiguous name stays company-grade — named", async () => {
  const db = fakeSupabase({
    vessels: [
      { imo: 9128154, name: "NEW VICTORY" },
      { imo: 7000001, name: "SEA STAR" },
      { imo: 7000002, name: "SEA STAR" }, // two hulls, one name — never a guess
    ],
    vessel_aliases: [{ id: 1, alias: "AGORA", imo: 9412345, confidence: 0.95 }],
  });
  const res = await resolveVesselNameImos(db.db, ["new victory", "Sea Star", "agora", "NO SUCH HULL"]);
  assert.deepEqual(res.get("new victory"), { imo: 9128154, via: "vessels.name" }, "unique exact name resolves (case-insensitive)");
  assert.equal(res.get("Sea Star"), null, "a name two hulls carry is not a resolution");
  assert.deepEqual(res.get("agora"), { imo: 9412345, via: "vessel_aliases" }, "the curated alias mirror is the second rung");
  assert.equal(res.get("NO SUCH HULL"), null, "unknown stays company-grade");
});

test("X46.7: promotion writes the hull link with provenance intact and removes the company row", async () => {
  const db = fakeSupabase({
    vessels: [{ imo: 9128154, name: "NEW VICTORY" }],
    vessel_aliases: [],
    vessel_contacts: [],
    company_contacts: [
      { id: "cc-1", tenant_id: T, vessel_name: "NEW VICTORY", contact_id: "ct-1", company_id: "co-1", relation: "operates", access_kind: "direct_owner", evidence_source: "desk_email", first_seen_at: "2026-07-01T00:00:00Z", last_seen_at: "2026-08-01T00:00:00Z", n_observations: 4, source_tier: "counterparty_said", as_of: "2026-08-01T00:00:00Z", sign: 1, disputed: false, ais_witness: false, speaker: "ops@gmzhellas.com", artifact_kind: "tonnage_circular", source_message_id: "m-1", desk_id: null },
      { id: "cc-2", tenant_id: T, vessel_name: "GHOST", contact_id: "ct-2", company_id: "co-1", relation: "brokers", sign: 1 },
    ],
  });
  const stats = await promoteCompanyContacts(db.db, T, { write: true });
  assert.equal(stats.scanned, 2);
  assert.equal(stats.promoted, 1);
  assert.deepEqual(stats.kept, ["GHOST"], "the unresolvable claim stays, named");

  const ins = db.to("vessel_contacts").find((w) => w.op === "insert");
  assert.ok(ins);
  const row = ins!.row as Record<string, unknown>;
  assert.equal(row.imo, 9128154);
  assert.equal(row.relation, "operates");
  assert.equal(row.n_observations, 4, "the sighting weight survives the move");
  assert.equal(row.first_seen_at, "2026-07-01T00:00:00Z", "the ORIGINAL dates — never re-stamped to promotion day");
  assert.equal(row.source_tier, "counterparty_said", "provenance intact");

  const del = db.to("company_contacts").find((w) => w.op === "delete");
  assert.ok(del, "the promoted row leaves the company table");

  // dry-run writes nothing
  const dry = fakeSupabase({
    vessels: [{ imo: 9128154, name: "NEW VICTORY" }],
    vessel_aliases: [],
    company_contacts: [{ id: "cc-1", tenant_id: T, vessel_name: "NEW VICTORY", relation: "operates", sign: 1 }],
  });
  const dryStats = await promoteCompanyContacts(dry.db, T, { write: false });
  assert.equal(dryStats.promoted, 1);
  assert.equal(dry.to("vessel_contacts").length + dry.to("company_contacts").length, 0, "dry-run touches nothing");
});

/* ── the write lane and the migration ── */

test("X46.7: the graph lane reroutes name-only sightings to company_contacts", () => {
  const src = read("lib/mining/graph.ts");
  assert.match(src, /const companyGrade = ev\.imo == null/, "the company-grade branch exists");
  assert.match(src, /\.from\("company_contacts"\)\.insert\(companyRow\)/, "name-only sightings land on the honest table");
  assert.match(src, /if \(!companyGrade && relation === "commercial_operator"\)/, "hull churn stays hull-only");
  assert.match(src, /stats\.company_links_written/, "the write is counted separately — hull coverage is never overstated");
});

test("X46.7 migration: resolve-or-move BEFORE the constraint, and the DB proves zero nulls", () => {
  const dir = join(ROOT, "supabase/migrations");
  const f = readdirSync(dir).find((x) => x.startsWith("0113"));
  assert.ok(f, "the 0113 migration exists");
  const sql = readFileSync(join(dir, f!), "utf8");
  const code = sql.replace(/\/\*[\s\S]*?\*\//g, " ").split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

  assert.match(code, /create table if not exists company_contacts/, "the honest company-grade home");
  assert.match(code, /revoke insert, update, delete on company_contacts from anon, authenticated/, "service-role writes only");
  // APPLIED FORM (c88e742, 2026-08-13): compute-then-elect — the whole candidate
  // map is computed once, ONE winner per claim key is elected, duplicates fold.
  // resolve rung 1: unique exact vessel name only — having count(*)=1 is the never-a-guess rule
  assert.match(code, /select lower\(btrim\(name\)\) as k, min\(imo\) as imo[\s\S]*?group by 1 having count\(\*\) = 1/, "vessels.name, unique matches only");
  // resolve rung 2: the curated alias mirror at merge confidence, unique aliases only
  assert.match(code, /select lower\(btrim\(alias\)\) as k, min\(imo\) as imo[\s\S]*?confidence >= 0\.9[\s\S]*?group by 1 having count\(\*\) = 1/, "the alias mirror, ≥0.9 and unique only");
  // the elect step: one winner per (tenant, imo, contact, relation) — never a blanket update
  assert.match(code, /create temp table _winners as[\s\S]*?select distinct on \(r\.tenant_id, r\.rimo, r\.contact_id, r\.relation\)/, "compute-then-elect, one winner per claim key");
  assert.match(code, /update vessel_contacts vc\s+set imo = w\.rimo\s+from _winners w/, "the elect update rides the winners map");
  // duplicate claims fold their observations into the survivor, never vanish silently
  assert.match(code, /n_observations = ex\.n_observations \+ f\.obs[\s\S]*?delete from vessel_contacts where id in \(select dup_id from _folds\)/, "duplicates fold, then delete");
  // the move preserves identity and is re-runnable
  assert.match(code, /insert into company_contacts[\s\S]*?from vessel_contacts\s+where imo is null\s+on conflict \(id\) do nothing/, "the move, id preserved, idempotent");
  assert.match(code, /delete from vessel_contacts where imo is null/, "no null row survives the move");
  assert.match(code, /alter table vessel_contacts alter column imo set not null/, "the constraint — Postgres itself re-checks zero nulls");

  // ordering: the constraint is the LAST vessel_contacts statement — resolve and move run first
  const alterAt = code.indexOf("alter table vessel_contacts alter column imo set not null");
  const resolveAt = code.indexOf("from _winners w");
  const moveAt = code.indexOf("insert into company_contacts");
  assert.ok(resolveAt > 0 && moveAt > resolveAt && alterAt > moveAt, "resolve → move → constrain, in that order");
});

test("X46.7: the read paths that join vessel_contacts state the null rate", () => {
  assert.match(read("lib/engine/matching/lanes.ts"), /vesselGraphNullNote/, "the lane attach");
  const pipeline = read("app/api/ops/pipeline/route.ts");
  assert.match(pipeline, /imo_null/, "the ops graph panel counts the imo-less share");
  assert.match(pipeline, /base\(\)\.is\("imo", null\)/, "the count is real, not a constant");
  assert.match(read("lib/mcp/dispatch.ts"), /graph_note/, "the MCP vessel_graph read carries the note");
});
