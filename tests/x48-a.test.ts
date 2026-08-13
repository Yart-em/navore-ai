/**
 * X48 species 4 — the contact half: ONE canonical channel shape, and the
 * book-wide dedup that the shape split blinded. chinabulker's "14 contacts"
 * were 7 people twice — one row with bare-string emails (`["x@y"]`), one
 * with `[{v, source}]` objects; dedup-by-email compared one shape and never
 * saw the other. The pins:
 *
 *  1. THE HELPER — canonicalChannelEntry mints {v, source, ...}; bare-string
 *     and object inputs union into canonical entries, deduped on the
 *     E.164/lowercase key, shapes never diverging again;
 *  2. THE PASS on a fake book — same email one-side-unnamed merges (channels
 *     unioned, best name/title kept, provenance unioned, references
 *     repointed, loser deleted, the audit row written BEFORE the delete);
 *     two-named collision keeps BOTH people and marks the address
 *     shared_desk (the Eriksen/van Bavel guard); cross-company dupes are
 *     reported and skipped; dry-run writes nothing; a re-run after apply
 *     finds zero groups;
 *  3. THE MIGRATIONS — 0115 folds bare strings to canonical objects,
 *     preserves existing objects, and is a guarded no-op on canonical rows;
 *     0116 is the contact_merges audit ledger (RLS, service-role writes);
 *  4. THE WIRING — the worker is a one-off secret-gated repair (the
 *     email-repair precedent): NO vercel cron, NOT in the WORKERS cron
 *     registry (ops-incidents.test.ts binds that registry to vercel.json
 *     exactly), heartbeat under its own name.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  canonicalChannelEntry,
  channelEntryKey,
  unionChannelEntries,
} from "../lib/contacts/channels";
import {
  dedupeContacts,
  markSharedDesk,
  isMarkedSharedDesk,
  chooseContactSurvivor,
  CONTACT_REPOINTS,
} from "../lib/contacts/dedup";

const routeSrc = readFileSync(new URL("../app/api/workers/contact-dedup/route.ts", import.meta.url), "utf8");
const mig115 = readFileSync(new URL("../supabase/migrations/0115_contact_channel_shape.sql", import.meta.url), "utf8");
const mig116 = readFileSync(new URL("../supabase/migrations/0116_contact_merges_audit.sql", import.meta.url), "utf8");

/* ── 1. the ONE canonical write path ── */

test("canonicalChannelEntry: {v, source} with extras, value trimmed — never another shape", () => {
  assert.deepEqual(canonicalChannelEntry("  A@B.co ", "crm_import"), { v: "A@B.co", source: "crm_import" });
  assert.deepEqual(
    canonicalChannelEntry("+90 532", "signature_mining", { status: "unknown", type: "mobile" }),
    { v: "+90 532", source: "signature_mining", status: "unknown", type: "mobile" },
  );
});

test("channelEntryKey: emails lowercase-trim, phones key on DIGITS (the NEW-7 lesson)", () => {
  assert.equal(channelEntryKey("email", "  Orhan@Deval.COM "), "orhan@deval.com");
  assert.equal(channelEntryKey("wa", "+90 532 292 09 30"), channelEntryKey("wa", "905322920930"));
  assert.notEqual(channelEntryKey("wa", "+90 111"), channelEntryKey("email", "+90 111"));
});

test("unionChannelEntries: bare-string and object inputs union into CANONICAL entries, deduped on the key — shapes never diverge", () => {
  // the chinabulker defect in miniature: one row legacy strings, the merge
  // brings objects — one shape out
  const raw = {
    email: ["bing.wu@chinabulker.com", { v: "ops@chinabulker.com", source: "crm_import", status: "deliverable" }] as never[],
    wa: ["+90 532 292 09 30"] as never[],
    tg: [] as never[],
  };
  const u = unionChannelEntries(raw as never, {
    email: [
      canonicalChannelEntry("Bing.Wu@Chinabulker.com", "import"), // SAME address, other shape+case — never a second entry
      canonicalChannelEntry("susan.li@chinabulker.com", "import", { status: "unknown" }),
    ],
    wa: [canonicalChannelEntry("905322920930", "contact_card")], // same digits, format differs — deduped
  });
  assert.equal(u.added, 1, "only the genuinely new address appends");
  const emails = u.ids.email as { v: string; source?: string; status?: string }[];
  assert.equal(emails.length, 3);
  assert.ok(emails.every((e) => typeof e === "object" && typeof e.v === "string"), "ONE shape out — no bare strings survive a write");
  assert.equal(emails[0].v, "bing.wu@chinabulker.com");
  assert.equal(emails[0].source, "unknown_legacy", "the legacy string upgrades with honest provenance, never an invented one");
  assert.deepEqual(emails[1], { v: "ops@chinabulker.com", source: "crm_import", status: "deliverable" }, "an existing object is untouched");
  assert.deepEqual(emails[2], { v: "susan.li@chinabulker.com", source: "import", status: "unknown" });
  const was = u.ids.wa as { v: string }[];
  assert.equal(was.length, 1, "the format-variant phone did not double-write");
  assert.equal(was[0].v, "+90 532 292 09 30", "the stored form is kept");
});

test("unionChannelEntries: skip-on-collision never mutates the stored entry; fill is the dedup-pass rule with the dead-address override", () => {
  const raw = { email: [{ v: "a@b.co", source: "crm_import", status: "undeliverable" }] as never[] };
  const skip = unionChannelEntries(raw as never, { email: [canonicalChannelEntry("A@B.co", "enrichment", { status: "unknown" })] });
  assert.equal(skip.added, 0);
  assert.deepEqual(skip.ids.email, [{ v: "a@b.co", source: "crm_import", status: "undeliverable" }], "X24.1: a dead address never resurrects because a fresh import arrived");

  const fill = unionChannelEntries(
    { email: [{ v: "a@b.co", source: "unknown_legacy" }], wa: [{ v: "+90532", reply_status: "wrong_channel" }] } as never,
    {
      email: [canonicalChannelEntry("a@b.co", "enrichment_lane", { status: "deliverable", verified_at: "2026-08-13" })],
      wa: [canonicalChannelEntry("+90532", "mining_survivor", { status: "unknown" })],
    },
    { onCollision: "fill" },
  );
  const fe = (fill.ids.email as unknown as Record<string, unknown>[])[0];
  assert.equal(fe.source, "unknown_legacy", "a set field is never overwritten");
  assert.equal(fe.status, "deliverable", "the MISSING quality fills from the duplicate");
  assert.equal(fe.verified_at, "2026-08-13");
  const fw = (fill.ids.wa as unknown as Record<string, unknown>[])[0];
  assert.equal(fw.reply_status, "wrong_channel", "the X37 unpickable verdict survives the merge");
  assert.equal(fw.source, "mining_survivor", "missing provenance fills");
});

test("unionChannelEntries: undeliverable always wins in fill mode — either direction", () => {
  const deadFirst = unionChannelEntries(
    { email: [{ v: "a@b.co", status: "undeliverable", source: "x25-receipt" }] } as never,
    { email: [canonicalChannelEntry("a@b.co", "enrichment", { status: "deliverable" })] },
    { onCollision: "fill" },
  );
  assert.equal((deadFirst.ids.email as { status: string }[])[0].status, "undeliverable");
  const deadSecond = unionChannelEntries(
    { email: [{ v: "a@b.co", status: "deliverable", source: "crm_import" }] } as never,
    { email: [canonicalChannelEntry("a@b.co", "x25-receipt", { status: "undeliverable" })] },
    { onCollision: "fill" },
  );
  assert.equal((deadSecond.ids.email as { status: string }[])[0].status, "undeliverable", "a bounce is a hard stop, never lost to a merge");
});

test("unionChannelEntries: untouched kinds pass through VERBATIM (the li anchor is not the pass's business)", () => {
  const raw = { email: ["a@b.co"] as never[], li: [{ url: "https://linkedin.example/x" }] as never[] };
  const u = unionChannelEntries(raw as never, { wa: [canonicalChannelEntry("+90532", "mining_survivor")] });
  assert.deepEqual((u.ids as Record<string, unknown>).li, [{ url: "https://linkedin.example/x" }], "an unknown key is preserved as stored");
  assert.deepEqual(u.ids.email, ["a@b.co"], "an untouched channel array keeps even its legacy shape");
});

test("the shared-desk marker: status flips, EXCEPT a dead address keeps undeliverable and the marker rides alongside", () => {
  const e = markSharedDesk({ v: "ops@x.co", source: "import" });
  assert.equal(e.status, "shared_desk");
  assert.ok(isMarkedSharedDesk(e));
  const dead = markSharedDesk({ v: "dead@x.co", source: "import", status: "undeliverable" });
  assert.equal(dead.status, "undeliverable", "X25.5: the dead signal outranks the marker");
  assert.equal((dead as unknown as Record<string, unknown>).shared_desk, true);
  assert.ok(isMarkedSharedDesk(dead));
  assert.ok(!isMarkedSharedDesk({ v: "free@x.co" }));
});

/* ── 2. the dedup pass on a fake book ── */

type Row = Record<string, unknown>;
type Op = { op: string; table: string; payload?: unknown; filters: unknown[][]; orderBy?: { col: string; ascending: boolean } | null };

function fakeDb(tables: Record<string, Row[]>) {
  const ops: Op[] = [];
  let generated = 0;
  const client = {
    from(table: string) {
      const rows = (tables[table] ??= []);
      const rec: Op = { op: "select", table, filters: [], orderBy: null };
      ops.push(rec);
      let write: "insert" | "update" | "delete" | null = null;
      let limitN: number | null = null;
      const filtered = () =>
        rows.filter((r) => rec.filters.every((f) => {
          const [m, col, x] = f as [string, string, unknown];
          if (m === "eq") return String(r[col]) === String(x);
          if (m === "gt") return String(r[col]) > String(x);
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
        let out = filtered();
        if (rec.orderBy) {
          const { col, ascending } = rec.orderBy;
          out = [...out].sort((a, b) => {
            const av = String(a[col] ?? ""), bv = String(b[col] ?? "");
            return (av < bv ? -1 : av > bv ? 1 : 0) * (ascending ? 1 : -1);
          });
        }
        if (limitN != null) out = out.slice(0, limitN);
        return out;
      };
      const b: Record<string, unknown> = {};
      for (const m of ["eq", "neq", "is", "in", "not", "or", "gt", "gte", "lt", "lte", "ilike"]) {
        b[m] = (...args: unknown[]) => { rec.filters.push([m, ...args]); return b; };
      }
      b.select = () => b;
      b.order = (col: string, o?: { ascending?: boolean }) => { rec.orderBy = { col, ascending: o?.ascending !== false }; return b; };
      b.limit = (n: number) => { limitN = n; return b; };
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

/** The fake book: the chinabulker shape-split pair, a named-beats-unnamed
 *  pair, a casing pair (one person), the Eriksen/van Bavel guard pair, and
 *  the cross-company cohort. */
function bookTables() {
  return {
    contacts: [
      // group 1 — THE DEFECT: same email, one side bare-string legacy, other side object; one side unnamed
      { id: "c-bing", tenant_id: "t-1", company_id: "co-1", name: "Bing Wu", title: "Chartering Manager", seniority: null,
        channel_ids: { email: [{ v: "bing.wu@chinabulker.com", source: "crm_import", status: "deliverable" }], wa: [], tg: [] },
        source: "crm_import", confirmation_tier: "user_supplied", confirmation_evidence: { origin: "csv" },
        reply_status: null, confirmed_by_user: false, sanctions_status: "unknown", sanctions_checked_at: null,
        localpart_kind: null, is_role_mailbox: false, candidate_name: null, created_at: "2026-01-01T00:00:00Z" },
      { id: "c-bing-dup", tenant_id: "t-1", company_id: "co-1", name: null, title: null, seniority: null,
        channel_ids: { email: ["bing.wu@chinabulker.com"], wa: ["+86 138 0013 8000"], tg: [] },
        source: "unipile", confirmation_tier: null, confirmation_evidence: null,
        reply_status: null, confirmed_by_user: false, sanctions_status: "unknown", sanctions_checked_at: null,
        localpart_kind: null, is_role_mailbox: false, candidate_name: null, created_at: "2026-02-01T00:00:00Z" },
      // group 2 — named beats unnamed: the named survivor gains the unnamed row's phone
      { id: "c-susan", tenant_id: "t-1", company_id: "co-1", name: "Susan Li", title: null, seniority: null,
        channel_ids: { email: [{ v: "susan.li@chinabulker.com", source: "enrichment_lane" }], wa: [], tg: [] },
        source: "enrichment_lane", confirmation_tier: null, confirmation_evidence: { linkedin_url: "https://li.example/susan" },
        reply_status: null, confirmed_by_user: false, sanctions_status: "unknown", sanctions_checked_at: null,
        localpart_kind: null, is_role_mailbox: false, candidate_name: null, created_at: "2026-03-01T00:00:00Z" },
      { id: "c-susan-dup", tenant_id: "t-1", company_id: "co-1", name: null, title: "Dry Cargo", seniority: null,
        channel_ids: { email: ["susan.li@chinabulker.com"], wa: ["+86 139 0013 9000"], tg: [] },
        source: "signature_mining", confirmation_tier: "mailbox_signature", confirmation_evidence: { source: "signature_mining", message_id: "m-9" },
        reply_status: null, confirmed_by_user: false, sanctions_status: "unknown", sanctions_checked_at: null,
        localpart_kind: null, is_role_mailbox: false, candidate_name: null, created_at: "2026-03-02T00:00:00Z" },
      // group 3 — the SAME name twice (casing): one person, merge
      { id: "c-je-1", tenant_id: "t-1", company_id: "co-2", name: "John Eriksen", title: null, seniority: null,
        channel_ids: { email: [{ v: "j.eriksen@coscoshippingspe.nl", source: "import" }], wa: [], tg: [] },
        source: "import", confirmation_tier: null, confirmation_evidence: null,
        reply_status: null, confirmed_by_user: false, sanctions_status: "unknown", sanctions_checked_at: null,
        localpart_kind: null, is_role_mailbox: false, candidate_name: null, created_at: "2026-01-05T00:00:00Z" },
      { id: "c-je-2", tenant_id: "t-1", company_id: "co-2", name: "john eriksen", title: null, seniority: null,
        channel_ids: { email: ["j.eriksen@coscoshippingspe.nl"], wa: [], tg: [] },
        source: "unipile", confirmation_tier: null, confirmation_evidence: null,
        reply_status: null, confirmed_by_user: false, sanctions_status: "unknown", sanctions_checked_at: null,
        localpart_kind: null, is_role_mailbox: false, candidate_name: null, created_at: "2026-01-06T00:00:00Z" },
      // group 4 — THE GUARD: two DIFFERENT people, one desk mailbox — never collapse
      { id: "c-eriksen", tenant_id: "t-1", company_id: "co-2", name: "John Eriksen", title: "Broker", seniority: null,
        channel_ids: { email: [{ v: "ops@coscoshippingspe.nl", source: "crm_import" }], wa: [], tg: [] },
        source: "crm_import", confirmation_tier: null, confirmation_evidence: null,
        reply_status: null, confirmed_by_user: false, sanctions_status: "unknown", sanctions_checked_at: null,
        localpart_kind: null, is_role_mailbox: false, candidate_name: null, created_at: "2026-01-07T00:00:00Z" },
      { id: "c-vanbavel", tenant_id: "t-1", company_id: "co-2", name: "Arnold van Bavel", title: "Broker", seniority: null,
        channel_ids: { email: [{ v: "ops@coscoshippingspe.nl", source: "import" }], wa: [], tg: [] },
        source: "import", confirmation_tier: null, confirmation_evidence: null,
        reply_status: null, confirmed_by_user: false, sanctions_status: "unknown", sanctions_checked_at: null,
        localpart_kind: null, is_role_mailbox: false, candidate_name: null, created_at: "2026-01-08T00:00:00Z" },
      // group 5 — cross-company: reported, SKIPPED, never merged
      { id: "c-x-1", tenant_id: "t-1", company_id: "co-1", name: null, title: null, seniority: null,
        channel_ids: { email: [{ v: "fix@shared-desk.example", source: "import" }], wa: [], tg: [] },
        source: "import", confirmation_tier: null, confirmation_evidence: null,
        reply_status: null, confirmed_by_user: false, sanctions_status: "unknown", sanctions_checked_at: null,
        localpart_kind: null, is_role_mailbox: false, candidate_name: null, created_at: "2026-01-09T00:00:00Z" },
      { id: "c-x-2", tenant_id: "t-1", company_id: "co-3", name: null, title: null, seniority: null,
        channel_ids: { email: [{ v: "fix@shared-desk.example", source: "mining_survivor" }], wa: [], tg: [] },
        source: "unipile", confirmation_tier: null, confirmation_evidence: null,
        reply_status: null, confirmed_by_user: false, sanctions_status: "unknown", sanctions_checked_at: null,
        localpart_kind: null, is_role_mailbox: false, candidate_name: null, created_at: "2026-01-10T00:00:00Z" },
      // a clean singleton — never touched
      { id: "c-solo", tenant_id: "t-1", company_id: "co-1", name: "Solo Person", title: null, seniority: null,
        channel_ids: { email: [{ v: "solo@chinabulker.com", source: "import" }], wa: [], tg: [] },
        source: "import", confirmation_tier: null, confirmation_evidence: null,
        reply_status: null, confirmed_by_user: false, sanctions_status: "unknown", sanctions_checked_at: null,
        localpart_kind: null, is_role_mailbox: false, candidate_name: null, created_at: "2026-01-11T00:00:00Z" },
    ] as Row[],
    // the references-contacts(id) plane: rows pointing at losers must MOVE
    vessel_contacts: [
      { id: "vc-1", tenant_id: "t-1", imo: 9990001, contact_id: "c-bing-dup", company_id: "co-1", relation: "brokers" },
      { id: "vc-2", tenant_id: "t-1", imo: 9990002, contact_id: "c-susan-dup", company_id: "co-1", relation: "brokers" },
    ] as Row[],
    company_contacts: [
      { id: "cc-1", tenant_id: "t-1", company_id: "co-1", contact_id: "c-bing-dup", relation: "brokers" },
    ] as Row[],
    messages: [
      { id: "m-1", tenant_id: "t-1", contact_id: "c-bing-dup", direction: "inbound" },
      { id: "m-2", tenant_id: "t-1", contact_id: "c-solo", direction: "inbound" },
    ] as Row[],
    outreach_log: [
      { id: "ol-1", tenant_id: "t-1", contact_id: "c-bing-dup", status: "sent" },
    ] as Row[],
    adjudication_records: [
      { id: "ar-1", tenant_id: "t-1", contact_id: "c-bing-dup", final: "ingested" },
    ] as Row[],
    contact_merges: [] as Row[],
  };
}

test("the pass: same-email one-side-unnamed merges cross-shape — channels unioned, name/title kept, provenance unioned, references repointed, audit BEFORE delete", async () => {
  const tables = bookTables();
  const db = fakeDb(tables);

  const dry = await dedupeContacts(db.client as never, "t-1", { dryRun: true });
  assert.equal(dry.scanned, 11);
  assert.equal(dry.dup_email_groups, 4, "mergeable + guardable groups; cross-company rides its own counter");
  assert.equal(dry.merged, 3);
  assert.equal(dry.named_collisions_guarded, 1);
  assert.equal(dry.cross_company_skipped, 1);
  assert.equal(dry.rows_repointed, 6, "5 references on c-bing-dup + 1 on c-susan-dup — reported even in dry run");
  const writesInDry = db.ops.filter((o) => o.op === "insert" || o.op === "update" || o.op === "delete");
  assert.equal(writesInDry.length, 0, "DRY RUN WRITES NOTHING");

  const s = await dedupeContacts(db.client as never, "t-1", { dryRun: false });
  assert.equal(s.errors.length, 0);
  assert.equal(s.merged, 3);
  assert.equal(s.named_collisions_guarded, 1);
  assert.equal(s.cross_company_skipped, 1);
  assert.equal(s.rows_repointed, 6);

  // ── group 1: the shape-split pair is ONE row now ──
  const bing = tables.contacts.find((c) => c.id === "c-bing")!;
  assert.ok(bing, "the named row survives");
  assert.ok(!tables.contacts.some((c) => c.id === "c-bing-dup"), "the unnamed duplicate is deleted");
  const bingIds = bing.channel_ids as { email: Record<string, unknown>[]; wa: Record<string, unknown>[] };
  assert.equal(bingIds.email.length, 1, "the shared address appears once");
  assert.equal(bingIds.email[0].source, "crm_import", "the rich entry kept its provenance");
  assert.equal(bingIds.email[0].status, "deliverable");
  assert.equal(bingIds.wa.length, 1, "the loser's phone UNIONED onto the survivor");
  assert.equal(bingIds.wa[0].v, "+86 138 0013 8000");
  assert.equal(bing.name, "Bing Wu", "the real name stands");
  assert.equal(bing.title, "Chartering Manager");
  const bingEvidence = (bing.confirmation_evidence ?? bing.channel_ids) as never;
  void bingEvidence;
  const mergedFrom = ((bing as Row).confirmation_evidence as { origin: string; merged_from: { id: string; source: string | null }[] });
  assert.equal(mergedFrom.origin, "csv", "the survivor's own evidence keys win");
  assert.deepEqual(
    mergedFrom.merged_from.map((m) => [m.id, m.source]),
    [["c-bing-dup", "unipile"]],
    "BOTH source trails survive — the loser is never a silent overwrite",
  );

  // ── group 2: named beats unnamed — the phone crosses, the title fills ──
  const susan = tables.contacts.find((c) => c.id === "c-susan")!;
  assert.ok(susan, "the NAMED row is the survivor even with fewer channels");
  assert.ok(!tables.contacts.some((c) => c.id === "c-susan-dup"));
  const susanIds = susan.channel_ids as { email: Record<string, unknown>[]; wa: Record<string, unknown>[] };
  assert.equal(susanIds.wa[0]?.v, "+86 139 0013 9000", "the unnamed row's phone unioned");
  assert.equal(susan.title, "Dry Cargo", "the loser's title fills the survivor's NULL");
  assert.equal(susan.name, "Susan Li");
  assert.equal(
    (susan.confirmation_evidence as { linkedin_url: string }).linkedin_url, "https://li.example/susan",
    "the survivor's anchor evidence is never clobbered",
  );

  // ── group 3: one person in two casings — merged, the survivor's name form stands ──
  const je = tables.contacts.filter((c) => ["c-je-1", "c-je-2"].includes(c.id as string));
  assert.equal(je.length, 1, "same name + same email IS one person");
  assert.equal(je[0].id, "c-je-1", "the older row survives the tie");

  // ── group 4: THE GUARD — two brokers, one mailbox, BOTH survive ──
  const eriksen = tables.contacts.find((c) => c.id === "c-eriksen")!;
  const vanBavel = tables.contacts.find((c) => c.id === "c-vanbavel")!;
  assert.ok(eriksen && vanBavel, "Eriksen and van Bavel survive as TWO people — naive merge-by-email would collapse them");
  const deskMark = (c: Row) => (c.channel_ids as { email: Record<string, unknown>[] }).email.find((e) => e.v === "ops@coscoshippingspe.nl");
  assert.equal(deskMark(eriksen)?.status, "shared_desk", "the ADDRESS is marked, not the people");
  assert.equal(deskMark(vanBavel)?.status, "shared_desk");
  assert.equal(eriksen.name, "John Eriksen");
  assert.equal(vanBavel.name, "Arnold van Bavel");

  // ── group 5: cross-company — untouched, reported ──
  assert.ok(tables.contacts.some((c) => c.id === "c-x-1") && tables.contacts.some((c) => c.id === "c-x-2"), "never merged across companies");
  assert.deepEqual(s.cross_company, [{
    email: "fix@shared-desk.example",
    company_ids: ["co-1", "co-3"],
    contact_ids: ["c-x-1", "c-x-2"],
  }]);
  const x1 = tables.contacts.find((c) => c.id === "c-x-1")!;
  assert.deepEqual(x1.channel_ids, { email: [{ v: "fix@shared-desk.example", source: "import" }], wa: [], tg: [] }, "not even marked");

  // ── the repoints landed on the survivors, by id list ──
  assert.equal(tables.vessel_contacts.find((v) => v.id === "vc-1")!.contact_id, "c-bing");
  assert.equal(tables.vessel_contacts.find((v) => v.id === "vc-2")!.contact_id, "c-susan");
  assert.equal(tables.company_contacts.find((v) => v.id === "cc-1")!.contact_id, "c-bing");
  assert.equal(tables.messages.find((v) => v.id === "m-1")!.contact_id, "c-bing");
  assert.equal(tables.messages.find((v) => v.id === "m-2")!.contact_id, "c-solo", "an unrelated row never moves");
  assert.equal(tables.outreach_log.find((v) => v.id === "ol-1")!.contact_id, "c-bing");
  assert.equal(tables.adjudication_records.find((v) => v.id === "ar-1")!.contact_id, "c-bing");

  // ── the audit: one row per merge, BEFORE the delete, with the reversal instrument ──
  const firstAudit = db.ops.findIndex((o) => o.table === "contact_merges" && o.op === "insert");
  const firstDelete = db.ops.findIndex((o) => o.table === "contacts" && o.op === "delete");
  assert.ok(firstAudit >= 0 && firstDelete > firstAudit, "the audit row lands BEFORE any loser delete — a merge without its ledger entry is not a merge");
  assert.equal(tables.contact_merges.length, 3);
  const bingAudit = tables.contact_merges.find((a) => a.survivor_id === "c-bing")!;
  assert.deepEqual(bingAudit.loser_ids, ["c-bing-dup"]);
  const bingSnapshot = (bingAudit.loser_snapshot as Row[])[0];
  assert.equal(bingSnapshot.id, "c-bing-dup", "the full loser row pre-merge — restoration data");
  assert.deepEqual(bingSnapshot.channel_ids, { email: ["bing.wu@chinabulker.com"], wa: ["+86 138 0013 8000"], tg: [] }, "the snapshot keeps even the legacy shape it died with");
  const repoint = bingAudit.repoint_map as Record<string, { count: number; ids: string[] }>;
  assert.equal(repoint.vessel_contacts.count, 1);
  assert.equal(repoint.company_contacts.count, 1);
  assert.equal(repoint.messages.count, 1);
  assert.equal(repoint.outreach_log.count, 1);
  assert.equal(repoint.adjudication_records.count, 1);

  // ── the singleton was never touched ──
  const solo = tables.contacts.find((c) => c.id === "c-solo")!;
  assert.deepEqual(solo.channel_ids, { email: [{ v: "solo@chinabulker.com", source: "import" }], wa: [], tg: [] });

  // ── IDEMPOTENT: a re-run after a successful apply finds ZERO groups ──
  const again = await dedupeContacts(db.client as never, "t-1", { dryRun: false });
  assert.equal(again.dup_email_groups, 0, "re-running after apply finds zero actionable groups");
  assert.equal(again.merged, 0);
  assert.equal(again.named_collisions_guarded, 0, "the settled guard never re-marks");
  assert.equal(again.settled_groups, 1, "the Eriksen/van Bavel guard is SETTLED — seen, never re-counted as a dup");
  assert.equal(again.cross_company_skipped, 1, "the standing cross-company report stays visible");
  assert.equal(tables.contact_merges.length, 3, "no phantom second merge");
  const markOps = db.ops.filter((o) => o.table === "contacts" && o.op === "update" && JSON.stringify(o.payload).includes("shared_desk"));
  assert.equal(markOps.length, 2, "the guard marked exactly the two rows, once");
});

test("chooseContactSurvivor: named beats unnamed, attached beats floating, richest beats bare — deterministic", () => {
  const base = { tenant_id: "t-1", company_id: null, name: null, title: null, seniority: null, channel_ids: null,
    source: null, confirmation_tier: null, confirmation_evidence: null, reply_status: null, confirmed_by_user: false,
    sanctions_status: "unknown", sanctions_checked_at: null, localpart_kind: null, is_role_mailbox: false,
    candidate_name: null, created_at: "2026-01-01T00:00:00Z" };
  const named = { ...base, id: "z", name: "A Person" };
  const unnamed = { ...base, id: "a", channel_ids: { wa: [{ v: "+1" }, { v: "+2" }] } };
  assert.equal(chooseContactSurvivor([unnamed, named] as never).id, "z", "the SOW's rule: absorb the unnamed into the NAMED one");
  const attached = { ...base, id: "y", company_id: "co-1" };
  assert.equal(chooseContactSurvivor([unnamed, attached] as never).id, "y", "the row the company already holds");
  assert.equal(chooseContactSurvivor([{ ...base, id: "b" }, { ...base, id: "a" }] as never).id, "a", "the deterministic tail");
});

/* ── 3. the migrations ── */

test("0115: bare strings fold to the canonical object, existing objects pass through, and the guard makes canonical rows a no-op", () => {
  assert.match(mig115, /X48 species 4/, "the header names its SOW item");
  assert.match(mig115, /jsonb_build_object\('v', elem, 'source', 'unknown_legacy'\)/, "a bare string becomes {v, source: 'unknown_legacy'} — honest provenance, never invented");
  assert.match(mig115, /else elem/, "an existing OBJECT passes through untouched (its status/type/verified_at are evidence)");
  assert.match(mig115, /jsonb_typeof\(e\.value\) = 'array'/, "non-array values are never fed to jsonb_array_elements");
  assert.match(mig115, /where jsonb_typeof\(elem\) = 'string'/, "the WHERE guard: only a row still holding a string element is touched — a re-run and a canonical row are no-ops");
  assert.doesNotMatch(mig115, /create table|drop table|alter table|create policy/i, "a data-only fold regenerates nothing it should not");
});

test("0116: the contact_merges audit ledger — the reversal instrument, RLS on, service-role writes only", () => {
  assert.match(mig116, /create table if not exists contact_merges \(/);
  for (const col of ["survivor_id", "loser_ids", "repoint_map", "loser_snapshot", "tenant_id", "created_at"]) {
    assert.match(mig116, new RegExp(`\\b${col}\\b`), `the ${col} column`);
  }
  assert.match(mig116, /alter table contact_merges enable row level security/);
  assert.match(mig116, /create policy \w+ on contact_merges for select/, "a read policy (the tenant-scoped 0110/0113 precedent)");
  assert.match(mig116, /revoke insert, update, delete on contact_merges from anon, authenticated/, "only the service role writes");
  assert.match(mig116, /notify pgrst, 'reload schema';/, "the schema cache reload lands last");
});

/* ── 4. the wiring: a one-off repair lane, the email-repair precedent ── */

test("the worker is secret-gated with dry-run-by-default, NO cron shape, heartbeat under its own name", () => {
  assert.match(routeSrc, /x-ingest-secret/, "the ingest-secret gate");
  assert.match(routeSrc, /dry_run: z\.boolean\(\)\.optional\(\)/);
  assert.match(routeSrc, /dryRun: parsed\.data\.dry_run \?\? true/, "DEFAULT DRY RUN — an apply is an explicit choice");
  assert.match(routeSrc, /withHeartbeat\("contact-dedup"/, "the heartbeat lands under the worker's own name (the orphan-heartbeats surface sees it, like email-repair)");
  assert.doesNotMatch(routeSrc, /export\s+async\s+function\s+GET/, "no cron-shaped GET — nothing for vercel.json to call");

  // the email-repair precedent, pinned: a one-off manual repair is in NEITHER
  // the cron list NOR the WORKERS registry — ops-incidents.test.ts binds that
  // registry to vercel.json EXACTLY, so a no-cron worker cannot be added there
  const crons = (JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as { crons: { path: string }[] }).crons;
  assert.ok(!crons.some((c) => c.path.includes("contact-dedup")), "one-off, no cron — fired by ops");
  const anomaliesSrc = readFileSync(new URL("../app/api/ops/anomalies/route.ts", import.meta.url), "utf8");
  const registered = [...anomaliesSrc.matchAll(/\{\s*worker:\s*"([^"]+)",\s*cron:/g)].map((m) => m[1]);
  assert.ok(!registered.includes("contact-dedup"), "not in WORKERS — the registry IS vercel.json's cron list (parity is enforced, and this worker has no cron)");
});

test("the repoint map enumerates every references-contacts(id) table", () => {
  assert.deepEqual(
    CONTACT_REPOINTS.map((r) => r.table),
    ["vessel_contacts", "company_contacts", "messages", "outreach_log", "adjudication_records"],
    "grep `references contacts(id)` across supabase/migrations — a table missed here is a delete that dies on a FK",
  );
});
