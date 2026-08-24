/**
 * X42.11 — IMO-completeness: (a) alias upsert rides the extraction write,
 * (b) the vessel-find band hint reads all stated-dwt sources, (c) matching
 * candidates surface with IMO or an explicit resolution state.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { aliasForVesselSubject, upsertVesselAlias } from "../lib/pipeline/vessel-alias-upsert";
import { runExtractionBatch } from "../lib/pipeline/extract";
import { buildTonnagePool } from "../lib/engine/matching/pool";
import { runVesselFind } from "../lib/pipeline/vessel-find";

type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][]; matched?: { id: string }[] };
function fakeDb(tables: Record<string, Record<string, unknown>[]>) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const rec: Op = { op: "select", table, filters: [] };
      ops.push(rec);
      const rows = tables[table] ?? [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      let limitN: number | null = null;
      for (const m of ["eq", "neq", "is", "in", "not", "order", "select", "or", "gt", "gte", "lt", "lte", "like", "ilike", "contains"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (!["order", "select"].includes(m)) rec.filters.push([m, String(a), c]); return chain(); };
      }
      // .not(col, "is", null) is THREE args — the loop above would drop the value
      b.not = (a?: unknown, _op?: unknown, d?: unknown) => { rec.filters.push(["not", String(a), d]); return chain(); };
      b.limit = (n: number) => { limitN = n; return chain(); };
      b.range = () => chain(); // pagination is a no-op in the fake — the fake serves the whole table
      const filtered = () => {
        const out = rows.filter((r) => rec.filters.every(([m, col, v]) => {
          if (m === "eq") return String(r[col]) === String(v);
          if (m === "ilike") return String(r[col] ?? "").toLowerCase() === String(v).toLowerCase();
          if (m === "is") return v === null ? r[col] == null : r[col] != null;
          // X42.31: .not(col,"is",null) is the seen-set query — evaluate it
          // honestly or every sender reads as "known" and the screen-skip
          // tests lie
          if (m === "not") return v === null ? r[col] != null : String(r[col]) !== String(v);
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[col])) : true;
          if (m === "contains") {
            // jsonb containment, exact per key — {subject: alias} must not
            // match another vessel's payload (it lied the dwt hint across aliases)
            return Object.entries((v ?? {}) as Record<string, unknown>).every(
              ([k, val]) => String((r[col] as Record<string, unknown>)?.[k]) === String(val),
            );
          }
          return true; // gt/gte/or — fixtures are the right set
        }));
        return limitN != null ? out.slice(0, limitN) : out;
      };
      b.maybeSingle = () => Promise.resolve({ data: filtered()[0] ?? null, error: null });
      b.single = () => Promise.resolve(rec.op === "insert" && rec.payload
        ? { data: { ...(rec.payload as Record<string, unknown>), id: "new-1" }, error: null }
        : { data: filtered()[0] ?? null, error: null });
      b.insert = (p: unknown) => { rec.op = "insert"; rec.payload = p; rows.push(p as never); return chain(); };
      b.update = (p: unknown) => { rec.op = "update"; rec.payload = p; return chain(); };
      b.upsert = (p: unknown) => { rec.op = "upsert"; rec.payload = p; rows.push(p as never); return chain(); };
      b.then = (ok: (v: unknown) => unknown) => {
        if (rec.op === "insert" || rec.op === "upsert") return Promise.resolve({ data: null, error: null }).then(ok);
        if (rec.op === "update") {
          const matched = filtered();
          rec.matched = matched.map((r) => ({ ...r })) as { id: string }[];
          for (const r of matched) Object.assign(r, rec.payload as Record<string, unknown>);
          return Promise.resolve({ data: rec.matched, error: null }).then(ok);
        }
        return Promise.resolve({ data: filtered(), error: null }).then(ok);
      };
      return b;
    },
  };
  return { client, ops, tables };
}

const ENV_KEYS = ["OPENROUTER_API_KEY", "DATALASTIC_API_KEY", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"] as const;

function stubAll(handlers: Record<string, unknown>, rawMail?: unknown) {
  const REAL_FETCH = globalThis.fetch;
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) process.env[k] = "test";
  globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
    const u = String(url instanceof Request ? url.url : url);
    if (u.includes("openrouter")) {
      const body = JSON.parse(init?.body ?? "{}") as { response_format?: { json_schema?: { name?: string } } };
      const name = body.response_format?.json_schema?.name ?? "";
      return new Response(JSON.stringify({
        model: "test-model",
        choices: [{ message: { content: JSON.stringify(handlers[name] ?? {}) }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200 });
    }
    if (u.includes("datalastic") || u.includes("vessel_find")) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 }); // every vendor search misses — the journey note is what we assert
    }
    return new Response(JSON.stringify(rawMail ?? {}), { status: 200 }); // the R2 raw read
  }) as typeof fetch;
  return () => {
    globalThis.fetch = REAL_FETCH;
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  };
}

// ── (a) the extraction-contract alias upsert ──

test("X42.11(a): alias keys normalize like the facet's subject_key; extraction noise never enters the queue", () => {
  assert.equal(aliasForVesselSubject("MV HIZIR"), "mv hizir");
  assert.equal(aliasForVesselSubject("  Lady   Anna "), "lady anna");
  assert.equal(aliasForVesselSubject(""), null);
  assert.equal(aliasForVesselSubject("ab"), null, "too short — noise");
  assert.equal(aliasForVesselSubject("12345"), null, "no letter — noise");
  assert.equal(aliasForVesselSubject(null), null);
});

test("X42.11(a): upsertVesselAlias creates, backfills a NULL hint, never overwrites a stated one", async () => {
  const db = fakeDb({ vessel_aliases: [] });
  assert.equal(await upsertVesselAlias(db.client as never, "mv hizir", 63000), "created");
  const row = db.tables.vessel_aliases[0];
  assert.equal(row.alias, "mv hizir");
  assert.equal(row.source, "extraction");
  assert.equal(row.stated_dwt, 63000);
  assert.equal(row.imo, null);
  // second call, same alias: exists — no duplicate (unique(alias, imo) treats NULL as distinct, so this guard is the dedup)
  assert.equal(await upsertVesselAlias(db.client as never, "mv hizir", 99999), "exists");
  assert.equal(db.tables.vessel_aliases[0].stated_dwt, 63000, "a first stated hint stands");
  // a NULL hint gets backfilled by a later fact that states the dwt
  const db2 = fakeDb({ vessel_aliases: [{ id: "va-1", alias: "lady anna", imo: null, stated_dwt: null, confidence: 0.5, source: "registry" }] });
  assert.equal(await upsertVesselAlias(db2.client as never, "lady anna", 5269), "dwt_backfilled");
  assert.equal(db2.tables.vessel_aliases[0].stated_dwt, 5269);
});

test("X42.11(a): the extraction lane upserts the alias with the stated dwt — the X35 feed is part of the write", async () => {
  const rawMail = {
    type: "mail_received", account_id: "acc-m",
    message: { id: "m-1", from_attendee: { identifier: "desk@own.co" }, date: "2026-08-04T09:00:00Z", body_plain: "MV HIZIR 63,000 dwt open Spain Med 12-14 Aug" },
  };
  const restore = stubAll({
    injection_screen: { injection_score: 0.05, reasons: [] },
    triage: { labels: ["position_list"], confidence: 0.9 },
    shipping_facts: { facts: [{
      fact_type: "open_tonnage",
      subject: "MV HIZIR", value: null, unit: null, currency: null, dwt: 63000,
      laycan_from: "2026-08-12", laycan_to: "2026-08-14", load_port: "spain med", disch_port: null,
      indicated_rate: null, indicated_rate_unit: null, eta_port: null, eta_date: null,
      comm_adcom_pct: null, comm_broker_pct: null, comm_total_pct: null,
      qty_max: null, gear_required: null, ports: [],
      confidence: 0.85, null_reason: null,
    }] },
  }, rawMail);
  try {
    const db = fakeDb({
      messages: [{ id: "m-1", tenant_id: "t-1", channel: "email", thread_ref: "t-1", sender: "desk@own.co", raw_ref: "r2://raw-messages/raw/t-1/email/2026-08/m-1.json", received_at: "2026-08-04T09:00:00Z", created_at: "2026-08-05T10:00:00Z", direction: "inbound", is_own_origin: true, processed_at: null }],
      contacts: [], contact_suppression: [], extraction_runs: [], evidence: [], vessel_aliases: [], audit_log: [],
    });
    const stats = await runExtractionBatch(25, { dbOverride: db.client as never });
    assert.equal(stats.evidence_written, 1);
    assert.equal(stats.aliases_upserted, 1);
    const aliasRow = db.tables.vessel_aliases[0];
    assert.equal(aliasRow.alias, "mv hizir", "normalized exactly like the facet's name: subject_key");
    assert.equal(aliasRow.stated_dwt, 63000, "the stated dwt rides the alias (0087)");
    assert.equal(aliasRow.source, "extraction");
  } finally {
    restore();
  }
});

// ── (c) the matching-pool resolution state ──

test("X42.11(c): a name-keyed candidate surfaces with its name, its by-name payload, and an explicit resolution state", async () => {
  const db = fakeDb({
    open_tonnage_current: [
      { subject_key: "name:mv hizir", imo: null, vessel_name: null, dwt: null, vessel_class: null, current_score: 0.8, last_seen_at: "2026-08-04T10:00:00Z", tenant_id: "t-1" },
      { subject_key: "name:ghostship", imo: null, vessel_name: null, dwt: null, vessel_class: null, current_score: 0.7, last_seen_at: "2026-08-04T09:00:00Z", tenant_id: "t-1" },
      { subject_key: "imo:9000001", imo: 9000001, vessel_name: "MV RESOLVED", dwt: 56000, vessel_class: "supramax", current_score: 0.9, last_seen_at: "2026-08-04T11:00:00Z", tenant_id: "t-1" },
    ],
    market_tonnage: [],
    port_calls: [],
    vessel_positions: [],
    vessels: [],
    evidence: [
      { id: "ev-1", tenant_id: "t-1", fact_type: "open_tonnage", quarantined: false, imo: null, observed_at: "2026-08-04T09:00:00Z",
        payload: { subject: "MV HIZIR", load_port: "marmara", laycan_from: "2026-08-12" } },
    ],
    vessel_aliases: [{ id: "va-1", alias: "mv hizir", imo: null, confidence: 0.5, source: "extraction" }],
  });
  const { pool } = await buildTonnagePool(db.client as never, "t-1");
  const hizir = pool.find((c) => c.name === "mv hizir")!;
  assert.equal(hizir.resolution, "pending_alias", "named and in the X35 queue — not 'unknown'");
  assert.equal(hizir.open_date, "2026-08-12", "the by-name payload recovery reached its laycan");
  assert.equal(hizir.open_date_source, "sourced");
  const ghost = pool.find((c) => c.name === "ghostship")!;
  assert.equal(ghost.resolution, "unresolved", "no alias either — a defect, not a row (named, never silent)");
  const resolved = pool.find((c) => c.imo === 9000001)!;
  assert.equal(resolved.resolution, "imo");
});

// ── (b) the band hint's source order ──

test("X42.11(b): the band hint reads the alias row first, evidence payloads second, declared opens third", async () => {
  const restore = stubAll({
    vessel_query_rewrite: { name: null, fuzzy: "0", note: "no better spelling" },
    vessel_web_identity: { correctedName: null, claimedImo: null, reason: "nothing quotable" },
    vessel_names_agree: { agree: false, reason: "names differ" },
    vessel_merge_gate: { confirm: false, reason: "incoherent" },
  });
  try {
    const db = fakeDb({
      vessel_aliases: [
        { id: "va-1", alias: "lady anna", confidence: 0.5, find_attempted_at: null, find_attempts: 0, imo: null, stated_dwt: 5269 },
        { id: "va-2", alias: "mv beta", confidence: 0.5, find_attempted_at: null, find_attempts: 0, imo: null, stated_dwt: null },
        { id: "va-3", alias: "mv gamma", confidence: 0.5, find_attempted_at: null, find_attempts: 0, imo: null, stated_dwt: null },
      ],
      evidence: [
        { id: "ev-2", payload: { subject: "mv beta", dwt: 42000 } },
        { id: "ev-3", payload: { subject: "mv gamma" } }, // no dwt anywhere in evidence
      ],
      declared_opens: [{ vessel_name: "mv gamma", dwt: 38000, open_date_from: "2026-08-01", open_date_to: "2099-01-01" }], // X55.7: the hint read applies the validity window — the fixture's open is inside it
      vessels: [],
    });
    await runVesselFind(50, db.client as never);
    const noteFor = (id: string) => {
      const op = db.ops.find((o) => o.table === "vessel_aliases" && o.op === "update" &&
        String((o.payload as Record<string, unknown>).find_note ?? "").includes("band hint") &&
        o.filters.some(([, c, v]) => c === "id" && String(v) === id));
      return String((op?.payload as Record<string, unknown>)?.find_note ?? "");
    };
    assert.match(noteFor("va-1"), /band hint from the alias row \(stated_dwt, 0087\): 5269/);
    assert.match(noteFor("va-2"), /band hint from evidence payloads: 42000/);
    assert.match(noteFor("va-3"), /band hint from declared_opens \(X42.6 interim\): 38000/);
  } finally {
    restore();
  }
});
