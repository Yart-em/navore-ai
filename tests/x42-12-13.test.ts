/**
 * X42.12 (contact-channel harvesting + WhatsApp-primary doctrine) and the
 * X42.13 pieces not already pinned by tests/x28-5.test.ts (hold window) and
 * tests/x27-6.test.ts (the full cascade chain).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ExtractionResultSchema, runExtractionBatch } from "../lib/pipeline/extract";
import { mergeHarvestedChannels, type ContactChannelRow } from "../lib/pipeline/channel-harvest";
import { emailOnlyHarvestGap, waShadowTarget, waShadowText } from "../lib/outreach/send";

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
          if (m === "or") {
            const s = String(col);
            const mm = /id\.gt\.([^\s,)]+)/i.exec(s);
            if (mm) { const idx = rows.findIndex((x) => x.id === mm[1]); return rows.indexOf(r) > idx; }
            const hm = /gate_held_until\.lte\.([^\s,)]+)/.exec(s);
            if (hm) { const v2 = (r.triage_labels as { gate_held_until?: string } | null)?.gate_held_until; return v2 == null || v2 <= hm[1]; }
            return true;
          }
          return true;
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

const ENV_KEYS = ["OPENROUTER_API_KEY", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"] as const;
function stubAll(handlers: Record<string, unknown>, rawMail: unknown) {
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
    return new Response(JSON.stringify(rawMail), { status: 200 });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = REAL_FETCH;
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  };
}

// ── X42.13: tenant-scoped extraction (the cascade drains ONE mailbox) ──

test("X42.13: tenantId scopes the extract scan — the cascade drains one mailbox, never the plane", async () => {
  const db = fakeDb({
    messages: [
      { id: "m-1", tenant_id: "t-1", channel: "email", thread_ref: "a", sender: "broker@grain.co", raw_ref: null, received_at: "2026-08-04T09:00:00Z", created_at: "2026-08-05T09:00:00Z", direction: "inbound", is_own_origin: false, processed_at: null },
      { id: "m-2", tenant_id: "t-2", channel: "email", thread_ref: "b", sender: "broker@grain.co", raw_ref: null, received_at: "2026-08-04T09:05:00Z", created_at: "2026-08-05T09:05:00Z", direction: "inbound", is_own_origin: false, processed_at: null },
    ],
    contacts: [{ id: "c-1", tenant_id: "t-1", channel_ids: { email: [{ v: "broker@grain.co" }], wa: [] } },
               { id: "c-2", tenant_id: "t-2", channel_ids: { email: [{ v: "broker@grain.co" }], wa: [] } }],
    contact_suppression: [],
    extraction_runs: [], audit_log: [],
  });
  const processed: string[] = [];
  const stats = await runExtractionBatch(25, {
    tenantId: "t-1",
    dbOverride: db.client as never,
    processOne: ((_db: never, m: { id: string }) => { processed.push(m.id); return Promise.resolve(); }) as never,
  });
  assert.deepEqual(processed, ["m-1"], "only the connecting tenant's rows");
  assert.equal(stats.claimed, 1);
});

// ── X42.12(a): the contract + the harvest ──

test("X42.12(a): the extraction schema carries contact_channels; legacy payloads default to empty", () => {
  const parsed = ExtractionResultSchema.parse({ facts: [], contact_channels: [
    { kind: "wa", value: "+30 694 123 4567", label: "Yannis" },
    { kind: "tel", value: "+91 98200 12345", label: null },
    { kind: "email", value: "ops@jsi.com", label: "JSI Ops" },
  ] });
  assert.equal(parsed.contact_channels.length, 3);
  assert.equal(parsed.contact_channels[1].kind, "tel");
  const legacy = ExtractionResultSchema.parse({ facts: [] });
  assert.deepEqual(legacy.contact_channels, [], "pre-X42.12 payloads parse with an empty harvest");
});

test("X42.12(a): the lane harvests signature channels + the reply_to header onto the sender's contact, deduped by digits", async () => {
  const rawMail = {
    type: "mail_received", account_id: "acc-m",
    message: {
      id: "m-1", from_attendee: { identifier: "broker@jsi.com" }, reply_to: { identifier: "fix@vitamaris.co.uk" },
      date: "2026-08-04T09:00:00Z", body_plain: "MV HIZIR 63,000 dwt open Spain Med. Call Yannis on whatsapp +30 694 123 4567 or +91 98200 12345. desks: ops@jsi.com",
    },
  };
  const restore = stubAll({
    injection_screen: { injection_score: 0.05, reasons: [] },
    triage: { labels: ["position_list"], confidence: 0.9 }, // actionable — the harvest rides the extraction calls
    shipping_facts: { facts: [], contact_channels: [
      { kind: "wa", value: "+30 694 123 4567", label: "Yannis" },
      { kind: "tel", value: "+91 98200 12345", label: null },
      { kind: "email", value: "ops@jsi.com", label: "JSI Ops" },
      { kind: "email", value: "personal@gmail.com", label: "personal — dropped" },
      { kind: "wa", value: "123", label: "too short — dropped" },
    ] },
  }, rawMail);
  try {
    const db = fakeDb({
      messages: [{ id: "m-1", tenant_id: "t-1", channel: "email", thread_ref: "t-1", sender: "broker@jsi.com", raw_ref: "r2://raw-messages/raw/t-1/email/2026-08/m-1.json", received_at: "2026-08-04T09:00:00Z", created_at: "2026-08-05T10:00:00Z", direction: "inbound", is_own_origin: false, processed_at: null }],
      contacts: [{ id: "c-1", tenant_id: "t-1", channel_ids: { email: [{ v: "broker@jsi.com" }], wa: [] } }],
      contact_suppression: [], extraction_runs: [], evidence: [], vessel_aliases: [], audit_log: [],
    });
    const stats = await runExtractionBatch(25, { dbOverride: db.client as never });
    const wa = (db.tables.contacts[0].channel_ids as { wa: { v: string; label?: string; source?: string }[] }).wa;
    const email = (db.tables.contacts[0].channel_ids as { email: { v: string; source?: string }[] }).email;
    const waVals = wa.map((e) => e.v).sort();
    assert.deepEqual(waVals, ["+30 694 123 4567", "+91 98200 12345"], "both signature phones land (wa + tel labels)");
    assert.equal(wa.find((e) => e.v === "+30 694 123 4567")?.label, "wa");
    assert.equal(wa.find((e) => e.v === "+91 98200 12345")?.label, "tel");
    const emailVals = email.map((e) => e.v).sort();
    assert.deepEqual(emailVals, ["broker@jsi.com", "fix@vitamaris.co.uk", "ops@jsi.com"],
      "same-domain desk + the reply_to header land; the personal gmail and the short number are dropped");
    assert.equal(email.find((e) => e.v === "fix@vitamaris.co.uk")?.source, "reply_to_header");
    assert.equal(email.find((e) => e.v === "ops@jsi.com")?.source, "body_signature");
    assert.equal(stats.channels_harvested, 4);
  } finally {
    restore();
  }
});

test("X42.12(a): the merge writer dedups by digits on rerun — no channel double-writes", async () => {
  const db = fakeDb({
    contacts: [{ id: "c-1", tenant_id: "t-1", channel_ids: { wa: [{ v: "+30 694 123 4567", type: "mobile", source: "body_signature" }], email: [] } }],
  });
  const contactsMap = new Map<string, ContactChannelRow>();
  void contactsMap;
  const harvest = new Map([["c-1", new Map([
    ["wa:306941234567", { kind: "wa" as const, value: "+30 694 123 4567", label: null, source: "body_signature" }],
    ["tel:919820012345", { kind: "tel" as const, value: "+91 98200 12345", label: null, source: "body_signature" }],
  ])]]);
  const n1 = await mergeHarvestedChannels(db.client as never, harvest);
  assert.equal(n1, 1, "only the new number writes — the existing digits are the same channel (NEW-7)");
  const n2 = await mergeHarvestedChannels(db.client as never, harvest);
  assert.equal(n2, 0, "a rerun is a no-op");
});

// ── X42.12(b): the shadow decision ──

test("X42.12(b): the shadow target needs a WA account AND a wa channel; the harvest gap is named", () => {
  const contact = { channel_ids: { email: [{ v: "broker@jsi.com" }], wa: [{ v: "+30 694 123 4567", type: "mobile" }] } };
  const accounts = [{ provider_account_id: "acc-email", channel: "email" }, { provider_account_id: "acc-wa", channel: "whatsapp" }];
  const t = waShadowTarget(contact as never, accounts);
  assert.equal(t?.via, "whatsapp");
  assert.equal(t?.account_id, "acc-wa");
  assert.equal(waShadowTarget(contact as never, [{ provider_account_id: "acc-email", channel: "email" }]), null, "no WA account — no shadow");
  assert.equal(waShadowTarget({ channel_ids: { email: [{ v: "a@b.co" }], wa: [] } } as never, accounts), null, "no wa channel — no shadow");

  assert.equal(emailOnlyHarvestGap({ channel_ids: { email: [{ v: "a@b.co" }], wa: [] } }), true, "email-only is the gap");
  assert.equal(emailOnlyHarvestGap(contact as never), false);
  assert.equal(emailOnlyHarvestGap(null), false);

  const text = waShadowText("  Open tonnage   inquiry — MV HIZIR  ");
  assert.ok(text.startsWith("Re: Open tonnage inquiry — MV HIZIR"));
  assert.ok(text.includes("just emailed you the details"));
});

test("X42.12(b): the flag is env-driven (X55.3: default ON), and the defer is still counted under the override", () => {
  const src = readFileSync(new URL("../lib/outreach/send.ts", import.meta.url), "utf8");
  assert.match(src, /process\.env\.WHATSAPP_OUTBOUND_ENABLED !== "false"/, "X55.3 flipped the default ON; a pause is a Vercel var (WHATSAPP_OUTBOUND_ENABLED=false), not code");
  assert.match(src, /wa_shadow_sent/, "the shadow SENDS by default now (X55.3)");
  assert.match(src, /wa_shadow_deferred/, "the deferred shadow is counted while the override is off, never silent");
  assert.match(src, /waShadowTarget\(contact, account\)/, "the hook rides every email send");
  assert.match(src, /emailOnlyHarvestGap/, "the harvesting gap is counted");
});
