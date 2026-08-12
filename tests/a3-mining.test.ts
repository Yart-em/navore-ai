/**
 * Amendment A3 — inbox mining: the cascade, suppression, the X29 resolver,
 * the vessel⇄contact graph, the access ledger, and report dating.
 * The pure rules are probed directly; the workers are EXECUTED with an
 * injected client (the handleAccountStatus pattern).
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  freightScore, twoDayWindows, isBlacklistCandidate, spreadSample,
  domainKill, subjectKill, folderPrior, isReadableDocument, attributeBySender,
} from "../lib/mining/cascade";
import { runMining } from "../lib/mining/mine";
import { runCounterpartyResolve } from "../lib/mining/resolve";
import { runGraphUpdate, logicalSignature } from "../lib/mining/graph";
import { runAccessPublish, publisherTenant } from "../lib/access/publish";
import { landMarketReport } from "../lib/mining/reports";
import { textToHtml, ReconnectRequired, sendViaUnipile } from "../lib/outreach/send";
import { findRekeyCandidate } from "../lib/unipile-connect";

const REAL_FETCH = globalThis.fetch;
const ENV_KEYS = ["OPENROUTER_API_KEY", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "ANON_SALT", "UNIPILE_API_KEY", "UNIPILE_DSN"] as const;
let savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.OPENROUTER_API_KEY = "test";
});
afterEach(() => {
  globalThis.fetch = REAL_FETCH;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

/* ── the cascade, pure ── */

test("X27.1: two-day windows group fragments and split on silence; the blacklist candidate is vocabulary-empty across EVERY window", () => {
  const msgs = [
    { at: "2026-07-01T09:00:00Z", text: "hi" },
    { at: "2026-07-01T09:01:00Z", text: "how are you" },
    { at: "2026-07-02T10:00:00Z", text: "see you at the game" },
    { at: "2026-07-10T10:00:00Z", text: "mv alpha 5000 dwt open reni ppt" }, // a ≥2-day silence splits
  ];
  const w = twoDayWindows(msgs);
  assert.equal(w.length, 2, "a 8-day silence opens a new window");
  assert.ok(w[0].score === 0 && w[1].score > 0);
  assert.equal(isBlacklistCandidate(w), false, "one freight window resolves the chat");
  assert.equal(isBlacklistCandidate(w.slice(0, 1)), true, "nothing freight-related across every window = candidate");
});

test("X27.2: the sample spreads across the whole range, ranked by vocabulary — never the most recent N", () => {
  // The live-desk failure: the richest address sat below the fold of a
  // most-recent-N probe (486 emails, 480 never opened).
  const msgs = [
    ...Array.from({ length: 10 }, (_, i) => ({ at: `2026-01-${String(i + 1).padStart(2, "0")}T09:00:00Z`, text: "mv vessel 5000 dwt laycan ballast fixture" })),
    ...Array.from({ length: 40 }, (_, i) => ({ at: `2026-07-${String(i + 1).padStart(2, "0")}T09:00:00Z`, text: "lunch?" })),
  ];
  const sample = spreadSample(msgs, 6);
  assert.equal(sample.length, 6);
  assert.ok(sample.some((m) => m.text.includes("dwt")), "the freight-rich January survives — the most-recent-6 would be all July");
  assert.ok(freightScore("mv vessel 5000 dwt laycan") > freightScore("lunch?"));
});

test("X28.1: free-mail is never dropped; the organisational kill-list and its parents work", () => {
  assert.equal(domainKill("broker@hotmail.com").kill, false, "hotmail was the single largest maritime sender on the live desk");
  assert.equal(domainKill("ops@gmail.com").kill, false);
  assert.equal(domainKill("newsletter@linkedin.com").kill, true);
  assert.equal(domainKill("notify@mail.linkedin.com").kill, true, "subdomains of a killed org inherit");
  assert.equal(domainKill("chartering@navamarine.com.ua").kill, false);
});

test("X28 stage 2/3 helpers: subject kills are certain-only; folders rank never kill; stage 4 inherits documents", () => {
  assert.equal(subjectKill("Invoice 2211 — payment reminder").kill, true);
  assert.equal(subjectKill("Your parcel is out for delivery — tracking update").kill, true);
  assert.equal(subjectKill("Job alert: 12 new matches").kill, true);
  assert.equal(subjectKill("mv valentina i - oris - clean fixture").kill, false, "the exact subject the SOW warns a keyword filter would miss");
  assert.equal(folderPrior("friends"), 0, "the friends folder with 12 chartering emails is NEVER excluded");
  assert.equal(folderPrior("chartering-dry"), 2);
  assert.equal(folderPrior("spam"), -1);
  assert.ok(isReadableDocument("recap.pdf", "application/pdf"));
  assert.ok(!isReadableDocument("photo.png", "image/png"), "only document types");
  const items = attributeBySender(
    [{ sender: "good@x.co" }, { sender: "paysera@paysera.com" }],
    new Set(["good@x.co"]),
  );
  assert.equal(items.length, 1, "X28.4: an invoice ADDRESSED TO a good sender is not a chartering document");
});

/* ── the executed fake (per-table, filters applied on plain columns) ── */

type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][]; columns: string[] | null; upsertOpts?: unknown };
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
      for (const m of ["eq", "neq", "is", "in", "not", "order", "limit", "select", "or", "gt", "gte", "lt", "lte", "ilike", "contains"]) {
        b[m] = (a?: unknown, c?: unknown) => {
          if (m === "select") rec.columns = typeof a === "string" ? a.split(",").map((s) => s.trim()).filter(Boolean) : null;
          else if (!["order", "limit"].includes(m)) rec.filters.push([m, String(a), c]);
          return chain();
        };
      }
      const filtered = () =>
        rows.filter((r) => rec.filters.every(([m, c, v]) => {
          if (m === "eq") return String(r[c]) === String(v);
          if (m === "neq") return String(r[c]) !== String(v); // the rivals check (X39.9.5) leans on this — an unapplied neq disputes a contact with ITSELF
          if (m === "is") return r[c] === null || r[c] === undefined;
          if (m === "not") return true;
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[c])) : true;
          return true; // gt/lt/ilike/or recorded, not applied — fixtures are the right set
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
      b.insert = (payload: unknown) => { rec.op = "insert"; rec.payload = payload; return chain(); };
      b.update = (payload: unknown) => { rec.op = "update"; rec.payload = payload; return chain(); };
      b.upsert = (payload: unknown, upsertOpts?: unknown) => { rec.op = "upsert"; rec.payload = payload; rec.upsertOpts = upsertOpts ?? null; return chain(); };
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

const envelope = (content: unknown) => JSON.stringify({
  model: "deepseek/deepseek-v4-flash",
  choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }],
  usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
});
function stubModels(handlers: Record<string, unknown>) {
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? "{}") as { response_format?: { json_schema?: { name?: string } } };
    const name = body.response_format?.json_schema?.name ?? "";
    if (name in handlers) return new Response(envelope(handlers[name]), { status: 200 });
    return new Response("{}", { status: 200 }); // R2 GETs land here too
  }) as typeof fetch;
}

/* ── the mining pass, executed ── */

test("X34.1: the cascade kills with reasons, suppresses, counts the media gap, writes vCards, and advances the cursor", async () => {
  process.env.R2_ACCOUNT_ID = "acct";
  process.env.R2_ACCESS_KEY_ID = "key";
  process.env.R2_SECRET_ACCESS_KEY = "secret";
  const raws: Record<string, unknown> = {
    "raw-1": { type: "mail_received", account_id: "a1", message: { id: "e1", from_attendee: { identifier: "deals@linkedin.com" }, subject: "Job alert", body: "new jobs for you", timestamp: "2026-07-20T09:00:00Z" } },
    "raw-2": { type: "mail_received", account_id: "a1", message: { id: "e2", from_attendee: { identifier: "captain@hotmail.com" }, subject: "mv alpha 5000 dwt open reni ppt", body: "5000 dwt blt 2009 open reni ppt ideas usd 7k", timestamp: "2026-07-21T09:00:00Z", attachments: [{ filename: "recap.pdf", mimetype: "application/pdf" }] } },
    "raw-3": { type: "whatsapp_message_new", account_id: "a2", message: { id: "w1", chat_id: "chat-9", sender: "+40700111222", text: "happy birthday!!", timestamp: "2026-07-22T09:00:00Z", attachments: [{ id: "att-1", mimetype: "image/jpeg" }] } },
    "raw-4": { type: "whatsapp_message_new", account_id: "a2", message: { id: "w2", chat_id: "chat-9", sender: "+40700111222", type: "contact_card", display_name: "Orhan Dry", phones: ["+90 532 616 55 63"], timestamp: "2026-07-22T10:00:00Z" } },
  };
  globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
    const u = String(url instanceof Request ? url.url : url);
    if (init?.body) {
      const body = JSON.parse(init.body) as { response_format?: { json_schema?: { name?: string } }; messages?: { content?: string }[] };
      const name = body.response_format?.json_schema?.name ?? "";
      if (name === "counterparty_verdict") {
        // hotmail sender is freight; the birthday chat is not
        const user = String(body.messages?.[1]?.content ?? body.messages?.[0]?.content ?? "");
        return new Response(envelope(user.includes("dwt")
          ? { maritime: true, evidence: "5000 dwt open reni" }
          : { maritime: false, evidence: "birthday wishes only" }), { status: 200 });
      }
    }
    const key = u.split("/").pop()!;
    return new Response(JSON.stringify(raws[key.replace(".json", "")] ?? {}), { status: 200 });
  }) as typeof fetch;

  const tables = {
    messages: [
      { id: "m-1", tenant_id: "t-1", channel: "email", thread_ref: "t-1", sender: null, raw_ref: "r2://raw-messages/raw/x/raw-1.json", received_at: "2026-07-20T09:00:00Z", created_at: "2026-08-05T17:59:59Z", direction: "inbound", is_own_origin: false, processed_at: null },
      { id: "m-2", tenant_id: "t-1", channel: "email", thread_ref: "t-2", sender: null, raw_ref: "r2://raw-messages/raw/x/raw-2.json", received_at: "2026-07-21T09:00:00Z", created_at: "2026-08-05T18:00:00Z", direction: "inbound", is_own_origin: false, processed_at: null },
      { id: "m-3", tenant_id: "t-1", channel: "whatsapp", thread_ref: "chat-9", sender: null, raw_ref: "r2://raw-messages/raw/x/raw-3.json", received_at: "2026-07-22T09:00:00Z", created_at: "2026-08-05T18:00:01Z", direction: "inbound", is_own_origin: false, processed_at: null },
      { id: "m-4", tenant_id: "t-1", channel: "whatsapp", thread_ref: "chat-9", sender: null, raw_ref: "r2://raw-messages/raw/x/raw-4.json", received_at: "2026-07-22T10:00:00Z", created_at: "2026-08-05T18:00:02Z", direction: "inbound", is_own_origin: false, processed_at: null },
    ],
    mining_cursor: [],
    contacts: [],
    contact_suppression: [],
  };
  const db = fakeDb(tables);
  const stats = await runMining("t-1", db.client as never);

  assert.equal(stats.messages_scanned, 4);
  assert.equal(stats.stage_kills.domain, 1, "linkedin dies at stage 1");
  assert.equal(stats.stage_kills.blacklist_confirmed, 1, "the birthday chat is confirmed non-maritime");
  assert.equal(stats.survivors, 1, "the hotmail captain survives — X28.1");
  assert.equal(stats.unread_media, 1, "X27.4: the chat photo is the counted vendor gap");
  assert.equal(stats.stage4_documents, 1, "stage 4 inherits the survivor's recap.pdf");
  assert.equal(stats.vcards_written, 1, "X27.5: the contact card landed a wa channel");
  assert.equal(stats.cursor_advanced_to, "2026-08-05T18:00:02Z", "X42.10: the observability stamp is the newest ARRIVAL, not the message date — a backfilled corpus is covered by intake");

  const suppressions = db.ops.filter((o) => o.table === "contact_suppression" && o.op === "insert");
  assert.equal(suppressions.length, 2);
  const reasons = suppressions.map((s) => String((s.payload as { reason: string }).reason));
  assert.ok(reasons.some((r) => r.includes("stage 1")), reasons.join(" | "));
  assert.ok(reasons.some((r) => r.includes("two-day rule")), reasons.join(" | "));
  // the suppressed backlog is marked MINED — the X28.5 gate is what keeps
  // extraction's spend at zero for them, and the lanes no longer share a marker
  const marks = db.ops.filter((o) => o.table === "messages" && o.op === "update");
  assert.ok(marks.length >= 1, "the read rows are marked at the end of the run");
  const markedIds = marks.flatMap((o) => o.filters.filter(([m]) => m === "in").flatMap(([, , v]) => v as string[]));
  assert.deepEqual(markedIds.sort(), ["m-1", "m-2", "m-3", "m-4"], "every read row marked once — killed, judged, and surviving alike (X42.10)");
  assert.ok(marks.every((o) => "mined_at" in (o.payload as Record<string, unknown>)), "X42.10: mining marks its OWN column");
  assert.ok(!marks.some((o) => "processed_at" in (o.payload as Record<string, unknown>)), "mining never touches the extract lane's marker");
  // X42.10: no date watermark is written — mined_at per row is the intake marker
  assert.ok(!db.ops.some((o) => o.table === "mining_cursor" && o.op === "upsert"));
});

/* ── X29 resolution, executed ── */

test("X29: a cargo broker who names forty ships can supply NONE — the flag is the point; evidence is quotable", async () => {
  process.env.R2_ACCOUNT_ID = "acct";
  process.env.R2_ACCESS_KEY_ID = "key";
  process.env.R2_SECRET_ACCESS_KEY = "secret";
  stubModels({
    counterparty_role: {
      role: "cargo_broker", can_supply_tonnage: false,
      evidence: "offers 40k mt wheat Odessa/Djibouti, asks for tonnage — never offers a ship",
      artifact_note: "all cargo orders, zero tonnage circulars",
    },
  });
  const tables = {
    companies: [{ id: "co-1", tenant_id: "t-1", name: "Grain Broker Ltd", role: null, can_supply_tonnage: null }],
    contacts: [{ id: "ct-1", tenant_id: "t-1", company_id: "co-1", channel_ids: { email: [{ v: "broker@grain.co" }] } }],
    messages: [
      { id: "m-1", tenant_id: "t-1", received_at: "2026-07-20T09:00:00Z", raw_ref: "r2://raw-messages/raw/x/raw-x.json", direction: "inbound", is_own_origin: false, sender: "broker@grain.co" },
      { id: "m-2", tenant_id: "t-1", received_at: "2026-07-21T09:00:00Z", raw_ref: "r2://raw-messages/raw/x/raw-x.json", direction: "inbound", is_own_origin: false, sender: "broker@grain.co" },
      { id: "m-3", tenant_id: "t-1", received_at: "2026-07-22T09:00:00Z", raw_ref: "r2://raw-messages/raw/x/raw-x.json", direction: "inbound", is_own_origin: false, sender: "broker@grain.co" },
    ],
    relationship_notes: [],
  };
  const db = fakeDb(tables);
  const stats = await runCounterpartyResolve("t-1", 25, db.client as never);
  assert.equal(stats.resolved, 1);
  assert.equal(stats.suppliers, 0, "cargo side is never a source of ships (X29.1)");
  const write = db.ops.find((o) => o.table === "companies" && o.op === "update" && "role" in (o.payload as Record<string, unknown>));
  assert.deepEqual(
    { role: (write!.payload as { role: string }).role, can: (write!.payload as { can_supply_tonnage: boolean }).can_supply_tonnage },
    { role: "cargo_broker", can: false },
  );
  const notes = db.ops.find((o) => o.table === "relationship_notes" && o.op === "insert");
  const deriv = (notes!.payload as { derivation: { evidence: string; can_supply_tonnage: boolean } }).derivation;
  assert.ok(deriv.evidence.includes("asks for tonnage"), "the evidence is quotable — X29 acceptance #3");
  assert.equal(deriv.can_supply_tonnage, false);
});

/* ── the graph, executed ── */

test("X30.1/X30.3: evidence becomes vessel_contacts with X29.2 provenance; the refresh increments; logical_sources get used", async () => {
  const tables = {
    mining_cursor: [{ tenant_id: "t-1", mined_before: "2026-07-25T00:00:00Z", graphed_before: null }],
    evidence: [
      { id: "ev-1", tenant_id: "t-1", fact_type: "open_tonnage", payload: { subject: "MV ALPHA", dwt: 8247 }, imo: 9876543, source_message_id: "m-1", observed_at: "2026-07-27T09:00:00Z", extracted_at: "2026-07-27T10:00:00Z" },
      { id: "ev-2", tenant_id: "t-1", fact_type: "cargo_order", payload: { subject: "MV BETA", value: 40000 }, imo: null, source_message_id: "m-2", observed_at: "2026-07-27T11:00:00Z", extracted_at: "2026-07-27T12:00:00Z" },
      { id: "ev-3", tenant_id: "t-1", fact_type: "open_tonnage", payload: { subject: "MV OWN", dwt: 5000 }, imo: null, source_message_id: "m-1", observed_at: "2026-07-27T09:30:00Z", extracted_at: "2026-07-27T10:05:00Z" },
    ],
    messages: [
      { id: "m-1", sender: "broker@owner.co", channel: "whatsapp", is_own_origin: false, received_at: "2026-07-27T09:00:00Z" },
      { id: "m-2", sender: "charterer@cargo.co", channel: "email", is_own_origin: false, received_at: "2026-07-27T11:00:00Z" },
    ],
    contacts: [
      { id: "ct-1", tenant_id: "t-1", company_id: "co-1", channel_ids: { wa: [{ v: "broker@owner.co" }] } },
      { id: "ct-2", tenant_id: "t-1", company_id: "co-2", channel_ids: { email: [{ v: "charterer@cargo.co" }] } },
    ],
    companies: [
      { id: "co-1", tenant_id: "t-1", role: "shipowner" },
      { id: "co-2", tenant_id: "t-1", role: "cargo_broker" },
    ],
    vessel_contacts: [],
    logical_sources: [],
  };
  const db = fakeDb(tables);
  const stats = await runGraphUpdate("t-1", db.client as never);
  // X46.7: the imo-carrying sighting writes the hull graph; the two name-only
  // sightings write company_contacts (the honest company-grade table), counted
  // separately so hull coverage is never overstated
  assert.equal(stats.links_written, 1);
  assert.equal(stats.company_links_written, 2);
  assert.equal(stats.direct_owner, 2, "both ships in the shipowner's own circular are direct access");
  assert.equal(stats.registry_only, 1, "a ship named in a cargo order is a target, not inventory (X29.2)");

  const links = db.ops.filter((o) => o.table === "vessel_contacts" && o.op === "insert").map((o) => o.payload as Record<string, unknown>);
  const alpha = links.find((l) => l.imo === 9876543)!;
  assert.equal(alpha.relation, "operates", "role shipowner → operates → direct_owner");
  assert.equal(alpha.access_kind, "direct_owner");
  assert.equal(alpha.speaker, "broker@owner.co", "X29.2: attributed only from what the counterparty SENT");
  assert.equal(alpha.artifact_kind, "tonnage_circular");
  assert.equal(alpha.evidence_source, "desk_chat");
  assert.equal(alpha.last_seen_at, "2026-07-27T09:00:00Z", "the MESSAGE date (X31.1)");
  const companyLinks = db.ops.filter((o) => o.table === "company_contacts" && o.op === "insert").map((o) => o.payload as Record<string, unknown>);
  assert.equal(companyLinks.length, 2, "both name-only sightings land company-grade");
  assert.ok(companyLinks.every((l) => !("imo" in l)), "a company_contacts row never carries an imo");
  const beta = companyLinks.find((l) => l.vessel_name === "MV BETA")!;
  assert.equal(beta.relation, "seeks_cargo_for");
  assert.equal(beta.access_kind, "registry_only", "never published as a route (X32.4)");
  const own = companyLinks.find((l) => l.vessel_name === "MV OWN")!;
  assert.equal(own.relation, "operates", "the ladder still runs on the company table");

  // logical_sources: three facts, two signatures (same subject+day+value groups)
  assert.ok(stats.logical_sources_written >= 2);
  const backfill = db.ops.filter((o) => o.table === "evidence" && o.op === "update");
  assert.ok(backfill.length >= 2, "evidence.logical_source_id is backfilled — X31.2 'gets used'");

  // the cursor preserves the mining watermark
  const cursorWrite = db.ops.find((o) => o.table === "mining_cursor" && o.op === "upsert")!;
  assert.equal((cursorWrite.payload as { mined_before: string }).mined_before, "2026-07-25T00:00:00Z", "never rewinds mined_before");
  assert.equal((cursorWrite.payload as { graphed_before: string }).graphed_before, "2026-07-27T12:00:00Z");
});

test("X30.3: a re-seen vessel refreshes recency + weight via vessel_key (never a blind update)", async () => {
  const tables = {
    mining_cursor: [],
    evidence: [
      { id: "ev-1", tenant_id: "t-1", fact_type: "open_tonnage", payload: { subject: "MV ALPHA" }, imo: 9876543, source_message_id: "m-1", observed_at: "2026-07-28T09:00:00Z", extracted_at: "2026-07-28T10:00:00Z" },
    ],
    messages: [{ id: "m-1", sender: "broker@owner.co", channel: "whatsapp", is_own_origin: false, received_at: "2026-07-28T09:00:00Z" }],
    contacts: [{ id: "ct-1", tenant_id: "t-1", company_id: "co-1", channel_ids: { wa: [{ v: "broker@owner.co" }] } }],
    companies: [{ id: "co-1", tenant_id: "t-1", role: "owners_broker" }],
    // X39.9: the refresh path fires when the SAME rung is re-observed (the
    // unique key includes relation) — a brokers row would now UPGRADE to a
    // fresh commercial_operator row instead, which is the ladder, not a dupe
    vessel_contacts: [{ id: "vc-1", tenant_id: "t-1", vessel_key: "9876543", contact_id: "ct-1", relation: "commercial_operator", n_observations: 3, last_seen_at: "2026-07-20T09:00:00Z" }],
    logical_sources: [],
  };
  const db = fakeDb(tables, { insertErrors: { vessel_contacts: { message: "dup", code: "23505" } } });
  const stats = await runGraphUpdate("t-1", db.client as never);
  assert.equal(stats.links_written, 0);
  assert.equal(stats.links_refreshed, 1);
  const refresh = db.ops.find((o) => o.table === "vessel_contacts" && o.op === "update")!;
  const payload = refresh.payload as { n_observations: number; last_seen_at: string };
  assert.equal(payload.n_observations, 4, "the living graph gains weight");
  assert.equal(payload.last_seen_at, "2026-07-28T09:00:00Z", "recency moves forward");
  assert.equal(stats.via_broker, 1, "owners_broker → brokers → via_broker");
});

/* ── X32 the access ledger, executed ── */

test("X32: the strongest access publishes with embargo + age; registry_only never crosses", async () => {
  process.env.ANON_SALT = "test-salt";
  const tables = {
    vessel_contacts: [
      { tenant_id: "t-1", imo: 9876543, access_kind: "via_broker", first_seen_at: "2026-07-01T09:00:00Z", last_seen_at: "2026-07-20T09:00:00Z", n_observations: 2 },
      { tenant_id: "t-1", imo: 9876543, access_kind: "direct_owner", first_seen_at: "2026-07-10T09:00:00Z", last_seen_at: "2026-07-27T09:00:00Z", n_observations: 1 },
      { tenant_id: "t-1", imo: 1111111, access_kind: "registry_only", first_seen_at: "2026-07-01T09:00:00Z", last_seen_at: "2026-07-02T09:00:00Z", n_observations: 1 },
    ],
    access_routes: [],
  };
  const db = fakeDb(tables);
  const stats = await runAccessPublish("t-1", db.client as never);
  assert.equal(stats.published, 1);
  assert.equal(stats.skipped_registry_only, 1, "an owner NAME without a reachable contact is not access (X32.4)");
  const row = db.ops.find((o) => o.table === "access_routes" && o.op === "insert")!.payload as Record<string, unknown>;
  assert.equal(row.access_kind, "direct_owner", "the strongest access per vessel wins");
  assert.equal(row.last_seen_at, "2026-07-27T09:00:00Z");
  assert.equal(Date.parse(row.release_at as string) - Date.parse("2026-07-27T09:00:00Z"), 12 * 3600_000, "the 12h relationship embargo");
  assert.ok(String(row.contributor_hash).startsWith("\\\\x") || String(row.contributor_hash).length > 10, "the existing contributor-hash mechanism");
  assert.ok(!("contact_name" in row) && !("company" in row) && !("desk" in row), "no name crosses — X32.2");
});

/* ── X31.6 report dating, executed ── */

test("X31.1/X34.6: a received market report is a benchmark for ITS OWN date — never today's", async () => {
  stubModels({
    market_report_read: { indices: [{ name: "BHSI", level: 11800, basis: "$/day", note: "handy firming in the East" }] },
  });
  const db = fakeDb({ market_index_snapshots: [], signals_feeds: [] });
  const landing = await landMarketReport(db.client as never, { id: "m-1", tenant_id: "t-1", received_at: "2026-07-20T09:00:00Z" }, "weekly market report: BHSI 11800");
  assert.equal(landing.snapshots_written, 1);
  const snap = db.ops.find((o) => o.table === "market_index_snapshots" && o.op === "insert")!.payload as Record<string, unknown>;
  assert.equal(snap.computed_at, "2026-07-20T09:00:00Z", "dated to the MESSAGE, not the write (X31.1)");
  assert.equal(snap.is_published, false, "a received report is context, never a computed level");
  assert.equal(snap.method_version, "received_report.v1");
  const feed = db.ops.find((o) => o.table === "signals_feeds" && o.op === "upsert")!.payload as Record<string, unknown>;
  assert.equal(feed.as_of, "2026-07-20", "the benchmark's own date");
});

/* ── X33 hardening ── */

test("X33.3: outbound composes HTML — paragraphs, <br>, and full entity-escaping", () => {
  const html = textToHtml("Dear Orhan,\n\nMV ALPHA 5000 dwt open Reni.\nFirm: usd 7,000/day <subject to charter>\n\nBest, Artem");
  assert.ok(html.includes("<p>Dear Orhan,</p>"), "paragraphs on blank lines");
  assert.ok(html.includes("Reni.<br>"), "single newlines are <br>");
  assert.ok(html.includes("&lt;subject to charter&gt;"), "the draft is never interpreted as markup");
  assert.ok(!html.includes("<subject"), "no raw tags from the draft survive");
});

test("X33.2: an account-unknown send is ReconnectRequired, never a generic error", async () => {
  process.env.UNIPILE_API_KEY = "k";
  process.env.UNIPILE_DSN = "https://dsn.test/api/v1";
  globalThis.fetch = (async () => new Response("Account not found", { status: 404 })) as typeof fetch;
  await assert.rejects(
    () => sendViaUnipile({ account_id: "stale-id", to: "x@y.z", via: "email" }, "s", "t", null),
    (e: Error) => e instanceof ReconnectRequired && /reconnect required/.test(e.message),
  );
});

test("X33.2: the rekey needs a PROVEN identity overlap — revoked rows and strangers are out", () => {
  const accounts = [
    { id: "a-1", tenant_id: "t-1", channel: "email", provider_account_id: "old-id", status: "active", identity: { emails: ["desk@broker.co"] } },
    { id: "a-2", tenant_id: "t-1", channel: "email", provider_account_id: "revoked-id", status: "revoked", identity: { emails: ["old@broker.co"] } },
    { id: "a-3", tenant_id: "t-2", channel: "email", provider_account_id: "other-tenant", status: "active", identity: { emails: ["desk@broker.co"] } },
  ];
  const hit = findRekeyCandidate(accounts, "t-1", "email", { emails: ["desk@broker.co"] });
  assert.deepEqual(hit, { id: "a-1", provider_account_id: "old-id" }, "same tenant + channel + proven overlap");
  assert.equal(findRekeyCandidate(accounts, "t-1", "email", { emails: ["old@broker.co"] }), null, "a human's Disconnect is never undone by a rekey");
  assert.equal(findRekeyCandidate(accounts, "t-1", "email", { emails: ["stranger@x.co"] }), null, "no overlap = no rekey, never guessed");
  assert.equal(findRekeyCandidate(accounts, "t-1", "email", {}), null);
});

test("logicalSignature: five brokers forwarding one circular is ONE logical source", () => {
  const a = logicalSignature({ subject: "MV ALPHA", value: 14.5 }, "2026-07-27T09:00:00Z");
  const b = logicalSignature({ subject: "  mv   alpha ", value: 14.5 }, "2026-07-27T18:00:00Z");
  assert.equal(a, b, "subject + day + value — the common root (X31.2)");
  assert.notEqual(logicalSignature({ subject: "MV ALPHA", value: 14.5 }, "2026-07-28T09:00:00Z"), a, "another day, another root");
  assert.equal(logicalSignature({}, "2026-07-27T09:00:00Z"), null, "no subject, no signature");
});

/* ── bounty round 1 — the fixes, each executed ───────────────────────────── */

test("#1: a garbage channel value can no longer turn the resolver loose on the whole mailbox", async () => {
  const tables = {
    companies: [{ id: "co-1", tenant_id: "t-1", name: "Victim Co", role: null, can_supply_tonnage: null }],
    contacts: [{ id: "ct-1", tenant_id: "t-1", company_id: "co-1", channel_ids: { email: [{ v: "%@%,," }], wa: [{ v: " " }] } }],
    messages: [
      { id: "m-1", tenant_id: "t-1", received_at: "2026-07-20T09:00:00Z", raw_ref: "r2://b/raw/x.json", direction: "inbound", is_own_origin: false, sender: "someone@else.co" },
    ],
    relationship_notes: [],
  };
  const db = fakeDb(tables);
  const stats = await runCounterpartyResolve("t-1", 25, db.client as never);
  assert.equal(stats.resolved, 0, "nothing garbage → no verdict");
  assert.equal(stats.no_history, 1);
  assert.equal(db.ops.filter((o) => o.table === "companies" && o.op === "update" && "role" in (o.payload as Record<string, unknown>)).length, 0, "the victim company gets no VERDICT — the sticky poisoning is dead (the X42.10 attempt stamp is not a verdict)");

  // …and the exact-match filter: ilike with NO wildcards is case-insensitive
  // EQUALITY, so za@b.co can never inherit a@b.co's judgment
  const tables2 = {
    companies: [{ id: "co-1", tenant_id: "t-1", name: "Real Co", role: null, can_supply_tonnage: null }],
    contacts: [{ id: "ct-1", tenant_id: "t-1", company_id: "co-1", channel_ids: { email: [{ v: "a@b.co" }] } }],
    messages: [],
    relationship_notes: [],
  };
  const db2 = fakeDb(tables2);
  await runCounterpartyResolve("t-1", 25, db2.client as never);
  const orFilter = db2.ops.find((o) => o.table === "messages" && o.op === "select")!.filters.find(([m]) => m === "or");
  assert.equal(orFilter![1], "sender.ilike.a@b.co", "no wildcards — equality, not a substring net");
});

test("#2: the report upsert names its conflict target — the second same-day report REPLACES, never 23505s into silence", async () => {
  stubModels({ market_report_read: { indices: [{ name: "BHSI", level: 12100, basis: "$/day", note: "firmer" }] } });
  const db = fakeDb({ market_index_snapshots: [], signals_feeds: [] });
  await landMarketReport(db.client as never, { id: "m-1", tenant_id: "t-1", received_at: "2026-07-20T09:00:00Z" }, "BHSI 12100");
  const feed = db.ops.find((o) => o.table === "signals_feeds" && o.op === "upsert")!;
  assert.deepEqual(feed.upsertOpts, { onConflict: "feed,scope,as_of" }, "the unique secondary index is the target — merge-duplicates on the identity PK was the silent discard");
});

test("#3: a failed raw read at the newest row holds the cursor — the message is retried, never skipped forever", async () => {
  process.env.R2_ACCOUNT_ID = "acct";
  process.env.R2_ACCESS_KEY_ID = "key";
  process.env.R2_SECRET_ACCESS_KEY = "secret";
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url instanceof Request ? url.url : url);
    if (u.endsWith("newer.json")) return new Response("boom", { status: 500 });
    return new Response(JSON.stringify({ type: "whatsapp_message_new", account_id: "a2", message: { id: "w1", chat_id: "c-1", sender: "+40700111222", text: "5000 dwt open reni", timestamp: "2026-07-20T09:00:00Z" } }), { status: 200 });
  }) as typeof fetch;
  const tables = {
    messages: [
      { id: "m-0", tenant_id: "t-1", channel: "whatsapp", thread_ref: "c-0", sender: null, raw_ref: "r2://raw-messages/raw/x/done.json", received_at: "2026-07-19T09:00:00Z", created_at: "2026-08-05T17:00:00Z", mined_at: "2026-08-05T17:05:00Z", direction: "inbound", is_own_origin: false, processed_at: null },
      { id: "m-1", tenant_id: "t-1", channel: "whatsapp", thread_ref: "c-1", sender: null, raw_ref: "r2://raw-messages/raw/x/older.json", received_at: "2026-07-20T09:00:00Z", created_at: "2026-08-05T18:00:00Z", direction: "inbound", is_own_origin: false, processed_at: null },
      { id: "m-2", tenant_id: "t-1", channel: "whatsapp", thread_ref: "c-1", sender: null, raw_ref: "r2://raw-messages/raw/x/newer.json", received_at: "2026-07-22T09:00:00Z", created_at: "2026-08-05T18:00:01Z", direction: "inbound", is_own_origin: false, processed_at: null },
    ],
    mining_cursor: [],
    contacts: [],
    contact_suppression: [],
  };
  const db = fakeDb(tables);
  const stats = await runMining("t-1", db.client as never);
  assert.equal(stats.errors.length, 1);
  assert.equal(stats.messages_scanned, 2, "the already-mined row (m-0) is never rescanned — exactly once, X42.10");
  // X42.10: the marker is per-row now — the read row is marked mined; the
  // failed raw keeps mined_at NULL and is retried next run, never
  // watermark-skipped forever (the bounty #3 class, closed structurally).
  const markedIds = db.ops
    .filter((o) => o.table === "messages" && o.op === "update")
    .flatMap((o) => o.filters.filter(([m]) => m === "in").flatMap(([, , v]) => v as string[]));
  assert.ok(markedIds.includes("m-1"), "the read row is marked mined");
  assert.ok(!markedIds.includes("m-2"), "the failed raw is NOT marked — it is retried, not skipped");
});

test("#4: phone-format divergence can no longer darken the chat half of the graph", async () => {
  const tables = {
    mining_cursor: [],
    evidence: [
      { id: "ev-1", tenant_id: "t-1", fact_type: "open_tonnage", payload: { subject: "MV ALPHA" }, imo: 9876543, source_message_id: "m-1", observed_at: "2026-07-27T09:00:00Z", extracted_at: "2026-07-27T10:00:00Z" },
    ],
    messages: [{ id: "m-1", sender: "+905326165563", channel: "whatsapp", is_own_origin: false, received_at: "2026-07-27T09:00:00Z" }],
    contacts: [{ id: "ct-1", tenant_id: "t-1", company_id: "co-1", channel_ids: { wa: [{ v: "+90 532 616 55 63" }] } }],
    companies: [{ id: "co-1", tenant_id: "t-1", role: "owners_broker" }],
    vessel_contacts: [],
    logical_sources: [],
  };
  const db = fakeDb(tables);
  const stats = await runGraphUpdate("t-1", db.client as never);
  assert.equal(stats.links_written, 1, "CSV-spaced number meets the vendor's digit string");
  assert.equal(stats.unattributed, 0);
});

test("#5: the publisher is recovered exactly — freshest-row-wins is dead", () => {
  process.env.ANON_SALT = "test-salt";
  const { contributorHashHex } = require("../lib/pipeline/anonymize") as typeof import("../lib/pipeline/anonymize");
  const hash = contributorHashHex("tenant-A");
  assert.equal(publisherTenant([{ tenant_id: "tenant-B" }, { tenant_id: "tenant-A" }], hash), "tenant-A");
  assert.equal(publisherTenant([{ tenant_id: "tenant-B" }], hash), null, "no match, no intro — never the wrong desk");
});

test("#9: a two-year-old direct claim does not outrank yesterday's broker; nothing fresh publishes nothing", async () => {
  process.env.ANON_SALT = "test-salt";
  const tables = {
    vessel_contacts: [
      { tenant_id: "t-1", imo: 9876543, access_kind: "direct_owner", first_seen_at: "2024-01-01T09:00:00Z", last_seen_at: "2024-01-01T09:00:00Z", n_observations: 1 },
      { tenant_id: "t-1", imo: 9876543, access_kind: "via_broker", first_seen_at: "2026-07-20T09:00:00Z", last_seen_at: new Date(Date.now() - 86_400_000).toISOString(), n_observations: 3 },
    ],
    access_routes: [],
  };
  const db = fakeDb(tables);
  const stats = await runAccessPublish("t-1", db.client as never);
  const row = db.ops.find((o) => o.table === "access_routes" && o.op === "insert")!.payload as Record<string, unknown>;
  assert.equal(row.access_kind, "via_broker", "X32.5: reachability decays — kind competes only inside the fresh window");
  assert.equal(stats.candidates, 1, "the stale direct never entered the competition");

  const ancient = fakeDb({
    vessel_contacts: [
      { tenant_id: "t-1", imo: 9876543, access_kind: "direct_owner", first_seen_at: "2019-01-01T09:00:00Z", last_seen_at: "2019-06-01T09:00:00Z", n_observations: 1 },
    ],
    access_routes: [],
  });
  const s2 = await runAccessPublish("t-1", ancient.client as never);
  assert.equal(s2.candidates, 0);
  assert.equal(ancient.ops.filter((o) => o.table === "access_routes" && o.op === "insert").length, 0, "a 2019 thread is not a route in 2026 (X32.5)");
});

test("#10/#11: everyday words no longer feed the gate; the Black Sea phrases fire", () => {
  assert.equal(freightScore("are you open tomorrow?"), 0, "'open' was keeping social chats alive with no model call");
  assert.equal(freightScore("change the subject"), 0);
  assert.equal(freightScore("rate the hotel"), 0);
  assert.ok(freightScore("ice class 1A") > 0, "the multi-word phrases were dead entries");
  assert.ok(freightScore("black sea handy") > 0);
  assert.ok(freightScore("5000 dwt open port") > freightScore("5000 dwt"), "open port is a phrase now");
});

test("#12: the folder prior actually ranks (X28.2 was a claim, not a mechanism)", () => {
  const msgs = [
    { at: "2026-07-20T09:00:00Z", text: "ok", scoreBoost: 2 },   // chartering folder, thin text
    { at: "2026-07-20T10:00:00Z", text: "dwt", scoreBoost: -1 }, // spam folder, one token
  ];
  const sample = spreadSample(msgs, 1);
  assert.equal(sample[0].text, "ok", "the boost rides the ranking — folders RANK (never kill)");
});

/* ── verify round — the completion fixes, each executed ──────────────────── */

test("#14 completion: the stored vessel_name is trimmed at insert (the column btrims, 0071)", async () => {
  const tables = {
    mining_cursor: [],
    evidence: [
      { id: "ev-1", tenant_id: "t-1", fact_type: "open_tonnage", payload: { subject: "MV ALPHA  " }, imo: null, source_message_id: "m-1", observed_at: "2026-07-27T09:00:00Z", extracted_at: "2026-07-27T10:00:00Z" },
    ],
    messages: [{ id: "m-1", sender: "broker@owner.co", channel: "email", is_own_origin: false, received_at: "2026-07-27T09:00:00Z" }],
    contacts: [{ id: "ct-1", tenant_id: "t-1", company_id: "co-1", channel_ids: { email: [{ v: "broker@owner.co" }] } }],
    companies: [{ id: "co-1", tenant_id: "t-1", role: "shipowner" }],
    vessel_contacts: [],
    logical_sources: [],
  };
  const db = fakeDb(tables);
  await runGraphUpdate("t-1", db.client as never);
  // X46.7: a name-only sighting (imo null) inserts into company_contacts — the trim rule is unchanged
  const link = db.ops.find((o) => o.table === "company_contacts" && o.op === "insert")!.payload as Record<string, unknown>;
  assert.equal(link.vessel_name, "MV ALPHA", "an untrimmed LLM subject is trimmed at the door");
});

test("NEW-1/NEW-7: `*` can never alias to a wildcard, and wa phones filter as trailing digits", async () => {
  const tables = {
    companies: [{ id: "co-1", tenant_id: "t-1", name: "C", role: null, can_supply_tonnage: null }],
    contacts: [{
      id: "ct-1", tenant_id: "t-1", company_id: "co-1",
      channel_ids: { email: [{ v: "sales*@x.co" }], wa: [{ v: "+90 532 616 55 63" }] },
    }],
    messages: [],
    relationship_notes: [],
  };
  const db = fakeDb(tables);
  await runCounterpartyResolve("t-1", 25, db.client as never);
  const orFilter = String(db.ops.find((o) => o.table === "messages" && o.op === "select")!.filters.find(([m]) => m === "or")![1]);
  assert.ok(!orFilter.includes("*"), "a `*` in the value becomes PostgREST's `%` alias — a domain-wide net (the #1 class, partially alive)");
  assert.ok(orFilter.includes("sender.ilike.sales@x.co"), "the email clause is wildcard-free equality");
  assert.ok(orFilter.includes("sender.ilike.%905326165563"), "the wa clause is trailing digits — the vendor's '+' form meets it (the resolver's phone blindness, NEW-7, is dead)");
});

test("X42.10 doctrine pinned: intake is arrival-keyed with per-row markers; message date is for truth", () => {
  // The regression pin is the claim itself: the mining intake used to gate on
  // received_at > a watermark, which made every backfilled corpus invisible,
  // and it marked the EXTRACT lane's column. Static but load-bearing — the
  // next person to touch the intake reads this first.
  const src = require("node:fs").readFileSync(new URL("../lib/mining/mine.ts", import.meta.url), "utf8");
  assert.match(src, /\.is\("mined_at", null\)/, "intake filters the mining lane's own marker");
  assert.match(src, /\.order\("created_at"/, "arrival order for 'what have I not seen'");
  assert.doesNotMatch(src, /update\(\{\s*processed_at/, "mining never WRITES the extract lane's marker");
  assert.doesNotMatch(src, /mined_before:/, "no watermark write from this lane");
  assert.doesNotMatch(src, /\.gt\("received_at", minedBefore\)/, "no date-gated intake");
});
