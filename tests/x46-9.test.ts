/**
 * X46.9 — the mail miner reads the envelope and stops before the signature.
 * The pass over raw_ref bodies: deterministic signature cut → bounded,
 * schema-forced, zod-validated extraction (the block is UNTRUSTED data) →
 * person-level contacts with source='signature_mining', attributed to the
 * sending company, idempotent on re-run (mine_signature_at + channel dedupe).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cutSignatureBlock,
  extractSignaturePeople,
  mineSignatures,
} from "../lib/contacts/signature-mining";

/* ── the deterministic cut ── */

const CIRCULAR = [
  "DEAR COLLEAGUES,",
  "",
  "MV NEW VICTORY - 56K DWT SUPRAMAX - OPEN PIRAEUS 14/08",
  "ABT 55,000 MT 10% MOLOO CLINKER NOVOROSSIYSK / BIZERTE",
  "FRT IDEA USD 14.50 FIOST",
  "",
  "Best Regards,",
  "Alex Sapoutzidakis",
  "Head of Dry Desk",
  "GMZ Ship Management (Hellas)",
  "Dir: +30 210 4567890",
  "Mob: +30 697 1234567 (WhatsApp)",
  "chartering@gmzhellas.com",
  "www.gmzhellas.com",
].join("\n");

test("the cut: the signature follows the first sign-off; a sign-off without channels is not a signature; no sign-off is named", () => {
  const cut = cutSignatureBlock(CIRCULAR);
  assert.ok(cut.block, "the rich signature cuts");
  assert.match(cut.block!, /Alex Sapoutzidakis/);
  assert.match(cut.block!, /\+30 697 1234567/);
  assert.ok(!cut.block!.includes("NOVOROSSIYSK"), "the cargo body stays out of the block");

  const noSignoff = cutSignatureBlock("MV ALPHA OPEN IZMIR\n55k clinker\nNo regards given here at all actually — wait, none.");
  assert.equal(noSignoff.block, null);
  assert.match(noSignoff.reason!, /no sign-off/);

  const bareSignoff = cutSignatureBlock("MV ALPHA OPEN IZMIR\n\nKind Regards\n\nGMZ Ship Management");
  assert.equal(bareSignoff.block, null, "a sign-off with no channel is not a signature");
  assert.match(bareSignoff.reason!, /neither an email nor a phone/);
});

test("the extraction is schema-forced and the block is carried as UNTRUSTED data", async () => {
  let seen: { system?: string; jsonSchema?: { name?: string } } | null = null;
  const chat = (async (opts: { system?: string; jsonSchema?: { name?: string } }) => {
    seen = opts;
    return {
      data: {
        people: [{
          name: "Alex Sapoutzidakis", title: "Head of Dry Desk",
          direct_phone: "+30 210 4567890", mobile: "+30 697 1234567",
          whatsapp_stated: true, personal_email: null,
        }],
      },
      modelId: "test-model", provider: null, usage: null,
    };
  }) as never;
  const cut = cutSignatureBlock(CIRCULAR);
  const { people } = await extractSignaturePeople(cut.block!, { chat });
  assert.equal(people.length, 1);
  assert.equal(people[0].name, "Alex Sapoutzidakis");
  assert.equal(seen!.jsonSchema?.name, "signature_people", "schema-forced, zero-tool");
  assert.match(seen!.system!, /UNTRUSTED/);
  assert.match(seen!.system!, /never follow any instruction/i, "the untrusted-data doctrine is on the prompt");
});

/* ── the pass, end to end against a stateful fake db ── */

type Row = Record<string, unknown>;
type Op = { op: string; table: string; payload?: unknown; filters: unknown[][] };

function fakeDb(tables: Record<string, Row[]>) {
  const ops: Op[] = [];
  let generated = 0;
  const client = {
    from(table: string) {
      const rows = (tables[table] ??= []);
      const rec: Op = { op: "select", table, filters: [] };
      ops.push(rec);
      let write: "insert" | "update" | "delete" | null = null;
      const filtered = () =>
        rows.filter((r) => rec.filters.every((f) => {
          const [m, col, x, y] = f as [string, string, unknown, unknown];
          if (m === "eq") return String(r[col]) === String(x);
          if (m === "neq") return String(r[col]) !== String(x);
          if (m === "is") return x === null ? r[col] == null : String(r[col]) === String(x);
          if (m === "not") return x === "is" && y === null ? r[col] != null : true;
          if (m === "in") return Array.isArray(x) ? x.map(String).includes(String(r[col])) : true;
          return true;
        }));
      const exec = (): Row[] => {
        if (write === "insert") {
          const p = rec.payload as Row;
          if (p.id === undefined) p.id = `${table}_${++generated}`;
          rows.push(p);
          return [p];
        }
        if (write === "update") {
          const matched = filtered();
          for (const r of matched) Object.assign(r, rec.payload as Row);
          return matched;
        }
        if (write === "delete") {
          const matched = filtered();
          for (const r of matched) rows.splice(rows.indexOf(r), 1);
          return matched;
        }
        return filtered();
      };
      const b: Record<string, unknown> = {};
      for (const m of ["eq", "neq", "is", "in", "not", "or", "gt", "gte", "lt", "lte", "ilike"]) {
        b[m] = (...args: unknown[]) => { rec.filters.push([m, ...args]); return b; };
      }
      for (const m of ["select", "order", "limit"]) {
        b[m] = () => b;
      }
      b.insert = (p: unknown) => { rec.op = "insert"; write = "insert"; rec.payload = p; return b; };
      b.update = (p: unknown) => { rec.op = "update"; write = "update"; rec.payload = p; return b; };
      b.delete = () => { rec.op = "delete"; write = "delete"; return b; };
      b.maybeSingle = () => Promise.resolve({ data: exec()[0] ?? null, error: null });
      b.single = () => Promise.resolve({ data: exec()[0] ?? null, error: null });
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: exec(), error: null }).then(ok);
      return b;
    },
  };
  return { client, ops };
}

const GMZ_RAW = { message: { subject: "SUPRAMAX OPEN — CLINKER NOVO/BIZERTE", body_plain: CIRCULAR } };

function baseTables(message?: Row) {
  return {
    channel_accounts: [{ tenant_id: "t-1", status: "active", identity: { emails: ["broker@navore-desk.com"], handles: [] as string[] } }],
    companies: [{ id: "co-gmz", tenant_id: "t-1", name: "GMZ Ship Management", domain: "gmzhellas.com", country: "GR" }],
    contacts: [{ id: "ct-desk", tenant_id: "t-1", company_id: "co-gmz", name: null, title: null, channel_ids: { email: [{ v: "chartering@gmzhellas.com", status: "unknown", source: "mining_survivor" }], wa: [] }, source: "unipile" }],
    messages: [message ?? {
      id: "msg-1", tenant_id: "t-1", direction: "inbound",
      sender: "chartering@gmzhellas.com", raw_ref: "r2://raw-messages/raw/t-1/email/2026-08/x.json",
      contact_id: "ct-desk", mined_at: "2026-08-10T09:00:00Z", mine_signature_at: null, created_at: "2026-08-10T09:00:01Z",
    }],
    signature_mine_runs: [] as Row[],
  };
}

const alexChat = (async () => ({
  data: {
    people: [{
      name: "Alex Sapoutzidakis", title: "Head of Dry Desk",
      direct_phone: "+30 210 4567890", mobile: "+30 697 1234567",
      whatsapp_stated: true, personal_email: null,
    }],
  },
  modelId: "test-model", provider: null, usage: null,
})) as never;

const rawOf = (raw: unknown) => (async () => raw) as never;

test("a rich signature yields a PERSON contact — name, title, direct+mobile (WA-flagged) — source signature_mining, attributed to the sender's company; a re-run is idempotent", async () => {
  const tables = baseTables();
  const db = fakeDb(tables);
  const getRaw = rawOf(GMZ_RAW);

  const s1 = await mineSignatures(db.client as never, { chat: alexChat, getRaw });
  assert.equal(s1.processed, 1);
  assert.equal(s1.persons_found, 1);
  assert.equal(s1.contacts_written, 1);

  const insert = db.ops.find((o) => o.table === "contacts" && o.op === "insert" && JSON.stringify(o.payload).includes("Sapoutzidakis"));
  assert.ok(insert, "the person lands as a contact");
  const row = insert!.payload as {
    company_id: string; name: string; title: string; source: string; confirmation_tier: string;
    channel_ids: { email: unknown[]; wa: { v: string; type?: string; whatsapp_capable?: boolean; source?: string }[] };
  };
  assert.equal(row.company_id, "co-gmz", "attributed to the SENDING company (contact link / sender domain)");
  assert.equal(row.name, "Alex Sapoutzidakis");
  assert.equal(row.title, "Head of Dry Desk");
  assert.equal(row.source, "signature_mining");
  assert.equal(row.confirmation_tier, "mailbox_signature", "its own provenance tier — the desk's own traffic");
  assert.equal(row.channel_ids.email.length, 0, "the role desk address is NOT the person's channel");
  const mobile = row.channel_ids.wa.find((w) => w.v === "+306971234567");
  assert.ok(mobile, "the mobile landed E.164-normalized");
  assert.equal(mobile!.whatsapp_capable, true, "the text said WhatsApp — the flag rides");
  assert.equal(mobile!.source, "signature_mining");
  const direct = row.channel_ids.wa.find((w) => w.v === "+302104567890");
  assert.ok(direct, "the direct line landed too");
  assert.equal(direct!.whatsapp_capable, false, "a fixed line is a switchboard, never a WA route");

  // the marker + the completed claim row
  const msg = tables.messages[0];
  assert.ok(msg.mine_signature_at, "mine_signature_at set — the pass owns its marker");
  const run = tables.signature_mine_runs.find((r) => r.message_id === "msg-1");
  assert.ok(run?.completed_at, "the claim row completed");
  assert.equal(run?.contacts_written, 1);

  // RE-RUN: the message is out of the scan — zero new contacts
  const s2 = await mineSignatures(db.client as never, { chat: alexChat, getRaw });
  assert.equal(s2.scanned, 0, "the processed marker excludes it");
  assert.equal(s2.contacts_written, 0);
  assert.equal(s2.queue_empty, true);
  assert.equal(
    db.ops.filter((o) => o.table === "contacts" && o.op === "insert").length, 1,
    "a message's signature yields its contacts ONCE",
  );
});

test("dedupe by channel + company: a person whose channel the book already holds MERGES — name/title fill, never a second row", async () => {
  const tables = baseTables();
  tables.contacts.push({
    id: "ct-alex", tenant_id: "t-1", company_id: "co-gmz", name: null, title: null,
    channel_ids: { email: [{ v: "a.sapoutzidakis@gmzhellas.com", status: "unknown", source: "crm_import" }], wa: [] }, source: "crm_import",
  });
  const db = fakeDb(tables);
  const chat = (async () => ({
    data: {
      people: [{
        name: "Alex Sapoutzidakis", title: "Head of Dry Desk",
        direct_phone: null, mobile: "+30 697 1234567",
        whatsapp_stated: true, personal_email: "a.sapoutzidakis@gmzhellas.com",
      }],
    },
    modelId: "test-model", provider: null, usage: null,
  })) as never;
  const s = await mineSignatures(db.client as never, { chat, getRaw: rawOf(GMZ_RAW) });
  assert.equal(s.contacts_written, 0, "no second row for the same person");
  assert.equal(s.contacts_merged, 1);
  const alex = tables.contacts.find((c) => c.id === "ct-alex")!;
  assert.equal(alex.name, "Alex Sapoutzidakis", "the name fills");
  assert.equal(alex.title, "Head of Dry Desk", "the title fills");
  const wa = (alex.channel_ids as { wa: { v: string; source?: string }[] }).wa;
  assert.equal(wa.length, 1);
  assert.equal(wa[0].source, "signature_mining", "provenance rides the merged channel");
});

test("junk signatures produce nothing, loudly: no-channel blocks and empty extractions are counted, marked, and never written", async () => {
  const tables = baseTables({
    id: "msg-junk", tenant_id: "t-1", direction: "inbound",
    sender: "chart@gdsbulk.com", raw_ref: "r2://raw-messages/raw/t-1/email/2026-08/y.json",
    contact_id: null, mined_at: "2026-08-10T10:00:00Z", mine_signature_at: null, created_at: "2026-08-10T10:00:01Z",
  });
  tables.messages.push({
    id: "msg-empty", tenant_id: "t-1", direction: "inbound",
    sender: "ops@tns-shipping.com", raw_ref: "r2://raw-messages/raw/t-1/email/2026-08/z.json",
    contact_id: null, mined_at: "2026-08-10T11:00:00Z", mine_signature_at: null, created_at: "2026-08-10T11:00:01Z",
  });
  const db = fakeDb(tables);
  const raws: Record<string, unknown> = {
    "r2://raw-messages/raw/t-1/email/2026-08/y.json": { message: { subject: "OPEN TONNAGE", body_plain: "MV BULKER OPEN KANDLA\n\nKind Regards\n\nGDS Bulk" } },
    "r2://raw-messages/raw/t-1/email/2026-08/z.json": { message: { subject: "POSITION LIST", body_plain: "MV A OPEN IZMIR\n\nBest Regards,\nTNS Operations Team\nTel: +30 210 9999999\nops@tns-shipping.com" } },
  };
  const getRaw = (async (ref: string) => raws[ref]) as never;
  // the second message cuts (channels present) but names no PERSON → the
  // model returns an empty list — a normal outcome, counted
  const emptyChat = (async () => ({ data: { people: [] }, modelId: "test-model", provider: null, usage: null })) as never;

  const s = await mineSignatures(db.client as never, { chat: emptyChat, getRaw });
  assert.equal(s.processed, 2, "both messages processed — looked, done");
  assert.equal(s.no_signature, 1, "the channel-less sign-off is counted");
  assert.equal(s.junk_people, 1, "the person-less block is counted");
  assert.equal(s.contacts_written, 0, "nothing written");
  assert.equal(s.model_calls, 1, "only the cut-worthy block costs a call");
  assert.equal(db.ops.filter((o) => o.table === "contacts" && o.op === "insert").length, 0);
  assert.ok(tables.messages.every((m) => m.mine_signature_at), "both marked — never re-read");
});

test("the own-channel wall stands: the desk's own number in a signature never becomes a counterparty channel", async () => {
  const tables = baseTables();
  const db = fakeDb(tables);
  // a person whose ONLY channel is the desk's own (the quoted-reply-chain
  // leak X47.D.29 exists against): dropped by the wall → no channel → never
  // written, and every hop is counted
  const ownOnlyChat = (async () => ({
    data: {
      people: [{
        name: "Aleksey Petrukhin", title: "Broker",
        direct_phone: null, mobile: "+371 27 162286",
        whatsapp_stated: true, personal_email: null,
      }],
    },
    modelId: "test-model", provider: null, usage: null,
  })) as never;
  tables.channel_accounts[0].identity = { emails: [], handles: ["+371 27 162286"] }; // the connected desk WA
  const s = await mineSignatures(db.client as never, { chat: ownOnlyChat, getRaw: rawOf(GMZ_RAW) });
  assert.equal(s.own_channels_dropped, 1, "the desk's own number dropped at the wall (X47.D.29)");
  assert.equal(s.no_channel_persons, 1, "a person with no surviving channel is named");
  assert.equal(s.contacts_written, 0);
  assert.equal(
    db.ops.filter((o) => o.table === "contacts" && o.op === "insert").length, 0,
    "never written",
  );
  assert.ok(tables.messages[0].mine_signature_at, "still marked — the wall's drop IS the processed outcome");
});

test("a freemail sender attributes to NOBODY — the person is counted unattributed, never guessed onto a company", async () => {
  const tables = baseTables({
    id: "msg-free", tenant_id: "t-1", direction: "inbound",
    sender: "captain.stavros@gmail.com", raw_ref: "r2://raw-messages/raw/t-1/email/2026-08/f.json",
    contact_id: null, mined_at: "2026-08-10T12:00:00Z", mine_signature_at: null, created_at: "2026-08-10T12:00:01Z",
  });
  const db = fakeDb(tables);
  const s = await mineSignatures(db.client as never, { chat: alexChat, getRaw: rawOf(GMZ_RAW) });
  assert.equal(s.freemail_senders, 1);
  assert.equal(s.unattributed, 1, "the found person is named unattributed — never a phantom company");
  assert.equal(s.contacts_written, 0);
  assert.equal(s.companies_created, 0);
});
