/**
 * X48.1 — the loose-parse front end on the strict phone core. Signature
 * blocks are dirty by nature: trailing "??" killed a real Indian mobile,
 * "/"-joined pairs lost BOTH numbers, no-plus country-code-first forms died,
 * and the null-country "US" fallback minted confident wrong E.164s (a Greek
 * local line parsed as a VALID San Antonio number). The front end splits,
 * strips edge junk, inherits a sibling's region, and never guesses US; the
 * strict core's "never store unparseable" wall stands, and the unparseable
 * raws persist VERBATIM on signature_mine_runs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePhone, parsePhoneCandidates, dedupePhones } from "../lib/contacts/phones";
import { mineSignatures } from "../lib/contacts/signature-mining";

/* ── the front end on the SOW's live acceptance strings ── */

test("edge junk: a trailing \"??\" no longer kills the signer's own mobile", () => {
  const r = parsePhoneCandidates("+91-9711006906??", null);
  assert.equal(r.candidates.length, 1);
  assert.equal(r.candidates[0].e164, "+919711006906");
  assert.equal(r.candidates[0].type, "MOBILE");
  assert.equal(r.unparsed.length, 0, "nothing left unparseable");
  assert.equal(parsePhone("+91-9711006906??", null), null, "the strict core still refuses dirty input — the front end is the rescue");
});

test("one line, two numbers: BOTH survive — the bare sibling inherits the first token's region", () => {
  const r = parsePhoneCandidates("+30 210 4122211 / 210 4137479", null);
  assert.deepEqual(r.candidates.map((p) => p.e164), ["+302104122211", "+302104137479"]);
  assert.equal(r.candidates[1].country, "GR", "210 4137479 inherited GR from the +30 sibling — numbers sharing a line share a desk");
  assert.equal(r.region_unknown, 0, "inheritance beats a NULL company country");
});

test("no-plus country-code-first form reads as international when the national parse fails", () => {
  const r = parsePhoneCandidates("90 216 446 71 05", null);
  assert.equal(r.candidates.length, 1);
  assert.equal(r.candidates[0].e164, "+902164467105");
  assert.equal(r.candidates[0].country, "TR");
});

test("the US guess is dead: a Greek national form with null country drops as region_unknown — never a Texas E.164", () => {
  const r = parsePhoneCandidates("210 4137479", null);
  assert.equal(r.candidates.length, 0, "NO stored number");
  assert.equal(r.region_unknown, 1, "counted, loudly");
  assert.deepEqual(r.unparsed, ["210 4137479"], "the verbatim raw survives for a later re-pull");
  assert.ok(!r.candidates.some((p) => p.e164.startsWith("+1")), "no US E.164 was minted");
  assert.equal(parsePhone("210 4137479", null), null, "the strict core itself no longer falls back to US");
  // an explicit, KNOWN country behaves exactly as before
  assert.equal(parsePhone("210 4137479", "GR")!.e164, "+302104137479");
});

test("both-valid ambiguity: the national reading is kept, the ambiguity counted — never silently overridden", () => {
  // "3212345678" is a valid US national number AND, +-prefixed, a valid
  // Belgian number (+32 1 234 56 78) — the national reading wins
  const r = parsePhoneCandidates("3212345678", "US");
  assert.deepEqual(r.candidates.map((p) => p.e164), ["+13212345678"]);
  assert.equal(r.ambiguous, 1);
  assert.equal(r.region_unknown, 0);
});

test("re-running the same raw set adds zero duplicates — E.164 is the only key", () => {
  const raws = ["+30 210 4122211 / 210 4137479", "+91-9711006906??"];
  const d1 = dedupePhones(raws, null);
  assert.equal(d1.unique.length, 3);
  const d2 = dedupePhones([...raws, ...raws], null);
  assert.equal(d2.unique.length, 3, "the same set heard twice is the same set");
  assert.deepEqual(new Set(d2.unique.map((p) => p.e164)), new Set(d1.unique.map((p) => p.e164)));
  assert.equal(d2.unparseable, 0);
});

/* ── the signature-mining pass on the loose-parse front end ── */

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

const rawOf = (raw: unknown) => (async () => raw) as never;

test("a two-number line lands BOTH numbers on the person; the unsalvageable token persists VERBATIM on the run row", async () => {
  const body = [
    "MV ALPHA OPEN PIRAEUS",
    "",
    "Best Regards,",
    "Costas Demo",
    "Dir/Mob: +30 210 4122211 / 210 4137479",
    "costas@gmzhellas.com",
  ].join("\n");
  const tables = {
    channel_accounts: [{ tenant_id: "t-1", status: "active", identity: { emails: ["broker@navore-desk.com"], handles: [] as string[] } }],
    companies: [{ id: "co-gmz", tenant_id: "t-1", name: "GMZ Ship Management", domain: "gmzhellas.com", country: "GR" }],
    contacts: [] as Row[],
    messages: [{
      id: "msg-1", tenant_id: "t-1", direction: "inbound",
      sender: "chartering@gmzhellas.com", raw_ref: "r2://raw/x.json",
      contact_id: null, mined_at: "2026-08-10T09:00:00Z", mine_signature_at: null, created_at: "2026-08-10T09:00:01Z",
    }],
    signature_mine_runs: [] as Row[],
  };
  const db = fakeDb(tables);
  const chat = (async () => ({
    data: {
      people: [{
        name: "Costas Demo", title: "Chartering",
        direct_phone: "mob (dir)??", mobile: "+30 210 4122211 / 210 4137479",
        whatsapp_stated: false, personal_email: "costas@gmzhellas.com",
      }],
    },
    modelId: "test-model", provider: null, usage: null,
  })) as never;

  const s = await mineSignatures(db.client as never, { chat, getRaw: rawOf({ message: { body_plain: body } }) });
  assert.equal(s.processed, 1);
  assert.equal(s.contacts_written, 1);
  assert.equal(s.region_unknown, 0);

  const insert = db.ops.find((o) => o.table === "contacts" && o.op === "insert")!;
  const wa = (insert.payload as { channel_ids: { wa: { v: string }[] } }).channel_ids.wa;
  assert.deepEqual(wa.map((w) => w.v), ["+302104122211", "+302104137479"], "both numbers on one line — neither lost");

  const run = tables.signature_mine_runs.find((r) => r.message_id === "msg-1");
  assert.ok(run?.completed_at);
  assert.deepEqual(run?.unparsed_phones, ["mob (dir)??"], "the unsalvageable token persists VERBATIM — not only a truncated error rail");

  // re-run: the marker excludes the message — zero new contacts, zero new numbers
  const s2 = await mineSignatures(db.client as never, { chat, getRaw: rawOf({ message: { body_plain: body } }) });
  assert.equal(s2.contacts_written, 0);
  assert.equal(db.ops.filter((o) => o.table === "contacts" && o.op === "insert").length, 1);
});

test("null company country: a bare national form drops as region_unknown, never as a US number — and the raw persists", async () => {
  const body = [
    "MV BETA OPEN NOVOROSSIYSK",
    "",
    "Kind Regards",
    "Nikos Papas",
    "Tel: 210 4137479",
    "nikos@aegeanbulk.gr",
  ].join("\n");
  const tables = {
    channel_accounts: [{ tenant_id: "t-1", status: "active", identity: { emails: ["broker@navore-desk.com"], handles: [] as string[] } }],
    companies: [] as Row[], // unknown sender domain → the find-or-create yields a company with country NULL
    contacts: [] as Row[],
    messages: [{
      id: "msg-2", tenant_id: "t-1", direction: "inbound",
      sender: "nikos@aegeanbulk.gr", raw_ref: "r2://raw/y.json",
      contact_id: null, mined_at: "2026-08-10T10:00:00Z", mine_signature_at: null, created_at: "2026-08-10T10:00:01Z",
    }],
    signature_mine_runs: [] as Row[],
  };
  const db = fakeDb(tables);
  const chat = (async () => ({
    data: {
      people: [{
        name: "Nikos Papas", title: null,
        direct_phone: null, mobile: "210 4137479",
        whatsapp_stated: null, personal_email: "nikos@aegeanbulk.gr",
      }],
    },
    modelId: "test-model", provider: null, usage: null,
  })) as never;

  const s = await mineSignatures(db.client as never, { chat, getRaw: rawOf({ message: { body_plain: body } }) });
  assert.equal(s.processed, 1);
  assert.equal(s.region_unknown, 1, "the region-less national form is counted — never guessed as US");
  assert.equal(s.contacts_written, 1, "the email still earns the person his row");

  const insert = db.ops.find((o) => o.table === "contacts" && o.op === "insert")!;
  const ids = (insert.payload as { channel_ids: { email: { v: string }[]; wa: unknown[] } }).channel_ids;
  assert.equal(ids.wa.length, 0, "NO stored number");
  assert.ok(!JSON.stringify(insert.payload).includes("12104137479"), "no Texas E.164 in channel_ids");

  const run = tables.signature_mine_runs.find((r) => r.message_id === "msg-2");
  assert.deepEqual(run?.unparsed_phones, ["210 4137479"], "the Greek line persists verbatim — a country backfill re-parses it later");
});
