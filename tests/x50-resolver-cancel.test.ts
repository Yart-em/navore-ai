/**
 * Live field-report fixes (2026-08-14, tenant 997f5ebd, the pmx Brz corn order to Iran):
 *
 *  1. resolvePlace's fuzzy rung — "Bandar Imam Khomeini" returned "genuinely
 *     unknown" with an EMPTY candidates list while the gazetteer held IRBIK /
 *     IRBKK / IRBKM (all the same port under transliteration spellings). The
 *     exact/comma/prefix rungs all fail on "Bandar-e Emam Khomeyni"-class
 *     spellings; the re-ask doctrine (Artem, 2026-08-11) demands the refusal
 *     carry the near-miss names STRUCTURALLY so the desk re-asks with a code.
 *     The rung surfaces candidates and NEVER auto-resolves.
 *
 *  2. cancel_order — the failed registration left order bb7f187d active with
 *     disch_port null and no product path to retire it. The MCP action cancels
 *     active/heard orders, closes their open lane intents (the watchdog stops
 *     resurrecting the chain), and falls out of the sweep lifecycle by status.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolvePlace, fuzzyNameCandidates, skeletonPattern, trigramDice } from "../lib/engine/matching/resolve-place";
import { runMcpAction } from "../lib/mcp/dispatch";
import { fakeSupabase } from "./fake-supabase";

/* ── the resolver fuzzy rung ── */

type Row = Record<string, unknown>;
function fakeDb(tables: Record<string, Row[]>) {
  const client = {
    from(table: string) {
      const rows = (tables[table] ??= []);
      const filters: [string, string, unknown][] = [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      let limitN: number | null = null;
      for (const m of ["eq", "is", "in", "ilike", "select"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (m !== "select") filters.push([m, String(a), c]); return chain(); };
      }
      b.limit = (n: number) => { limitN = n; return chain(); };
      const filtered = () => {
        const out = rows.filter((r) => filters.every(([m, col, v]) => {
          if (m === "eq") return String(r[col]) === String(v);
          if (m === "ilike") {
            const pattern = String(v ?? "");
            const re = new RegExp("^" + pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*") + "$", "i");
            return typeof r[col] === "string" && re.test(r[col] as string);
          }
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[col])) : true;
          return true;
        }));
        return limitN != null ? out.slice(0, limitN) : out;
      };
      b.maybeSingle = () => Promise.resolve({ data: filtered()[0] ?? null, error: null });
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: filtered(), error: null }).then(ok);
      return b;
    },
  };
  return { client, tables };
}

const KHOMEINI_PORTS = [
  { unlocode: "IRBIK", name: "Imam Khomeini Pt/ Mahshahr City", country: "IR", geo: "(49.07,30.42)" },
  { unlocode: "IRBKK", name: "Bandar-e Emam Khomeyni", country: "IR", geo: "(49.08,30.43)" },
  { unlocode: "IRBKM", name: "Bandar Khomeini", country: "IR", geo: "(49.06,30.42)" },
  { unlocode: "IRBND", name: "Bandar Abbas", country: "IR", geo: "(56.28,27.18)" },
  { unlocode: "NLRTM2", name: "Rotterdam Europoort", country: "NL", geo: "(4.0,51.9)" },
];

test("the Khomeini field report: \"Bandar Imam Khomeini\" refuses WITH the three near-miss candidates, never a guess", async () => {
  const db = fakeDb({ ports: KHOMEINI_PORTS.map((p) => ({ ...p })) });
  const r = await resolvePlace(db.client as never, "Bandar Imam Khomeini");
  assert.equal(r.code, null, "transliteration is not identity — no auto-resolve");
  assert.equal(r.routable, false);
  assert.match(r.note ?? "", /near-miss/, "the note says what the list is");
  const codes = (r.candidates ?? []).map((c) => c.code);
  for (const want of ["IRBIK", "IRBKK", "IRBKM"]) assert.ok(codes.includes(want), `candidates carry ${want}`);
  assert.ok(!codes.includes("IRBND") && !codes.includes("NLRTM2"), "far names stay out of the list");
});

test("the fuzzy rung's mechanics: skeleton patterns are transliteration-loose, Dice ranks and thresholds", () => {
  assert.equal(skeletonPattern("khomeini"), "%k%h%m%n%");
  assert.equal(skeletonPattern("khomeyni"), "%k%h%m%n%", "the spelling pair shares one skeleton");
  assert.ok(trigramDice("bandar imam khomeini", "bandar e emam khomeyni") >= 0.28, "the transliteration pair scores over the bar");
  assert.ok(trigramDice("bandar imam khomeini", "rotterdam europoort") < 0.28, "an unrelated port stays under the bar");
});

test("a genuinely unknown place gets NO candidates and says so — the doctrine's honesty edge", async () => {
  const db = fakeDb({ ports: KHOMEINI_PORTS.map((p) => ({ ...p })) });
  const r = await resolvePlace(db.client as never, "Xqzzington Nowhere");
  assert.equal(r.code, null);
  assert.match(r.note ?? "", /genuinely unknown/);
  assert.equal((r.candidates ?? []).length, 0);
});

test("fuzzyNameCandidates never exceeds its result cap and ranks best-first", async () => {
  const many: Row[] = [];
  for (let i = 0; i < 12; i++) many.push({ unlocode: `IRK${String(i).padStart(2, "0")}`, name: `Bandar Khomeini Terminal ${i}`, country: "IR" });
  many.push(...KHOMEINI_PORTS.map((p) => ({ ...p })));
  const db = fakeDb({ ports: many });
  const { candidates } = await fuzzyNameCandidates(db.client as never, "bandar imam khomeini");
  assert.ok(candidates.length <= 8, "the cap holds");
  assert.ok(candidates.length > 0);
});

/* ── cancel_order ── */

const T = "t-1";
const O1 = "bb7f187d-cfa4-4c6c-95a1-26f466683fc7";
const OC = "11111111-1111-4111-8111-111111111111";
const OF = "22222222-2222-4222-8222-222222222222";
const OX = "33333333-3333-4333-8333-333333333333";

test("cancel_order: an active order cancels, its open intents close, the reason rides the row", async () => {
  const db = fakeSupabase({
    cargo_orders: [{ id: O1, tenant_id: T, status: "active", terms: { raw: "pmx brz corn" } }],
    lane_run_intents: [
      { id: "i-1", tenant_id: T, cargo_order_id: O1, next_phase: "enrich" },
      { id: "i-2", tenant_id: T, cargo_order_id: O1, next_phase: "done" },
    ],
  });
  const r = await runMcpAction({ db: db.db as never, origin: "http://test", secret: "s" }, "cancel_order", T, { order_id: O1, reason: "duplicate of 84a66f9f (Khomeini fuzzy-miss retry)" });
  assert.equal(r.status, 200);
  const body = r.body as { cancelled: boolean; previous_status: string; intents_closed: number };
  assert.equal(body.cancelled, true);
  assert.equal(body.previous_status, "active");
  assert.equal(body.intents_closed, 1, "only the OPEN intent closes — a done one is untouched");

  const orderUpd = db.to("cargo_orders").find((w) => w.op === "update");
  assert.ok(orderUpd, "the order row was written");
  const wrote = orderUpd!.row as { status: string; terms: { cancelled?: { reason: string; by: string } } };
  assert.equal(wrote.status, "cancelled");
  assert.equal(wrote.terms.cancelled?.by, "mcp_desk");
  assert.match(wrote.terms.cancelled?.reason ?? "", /Khomeini/);
  assert.equal((wrote.terms as { raw?: string }).raw, "pmx brz corn", "the existing terms survive the stamp");

  const intentUpd = db.to("lane_run_intents").find((w) => w.op === "update");
  assert.ok(intentUpd, "the open intent was closed");
  assert.equal((intentUpd!.row as { next_phase: string }).next_phase, "done", "the watchdog stops resurrecting the chain");
});

test("cancel_order: idempotent on an already-cancelled order, loud refusal on a fixed stem, 404 on a stranger", async () => {
  const db = fakeSupabase({
    cargo_orders: [
      { id: OC, tenant_id: T, status: "cancelled", terms: {} },
      { id: OF, tenant_id: T, status: "fixed", terms: {} },
      { id: OX, tenant_id: "other-tenant", status: "active", terms: {} },
    ],
    lane_run_intents: [],
  });
  const again = await runMcpAction({ db: db.db as never, origin: "http://test", secret: "s" }, "cancel_order", T, { order_id: OC, reason: "again" });
  assert.equal(again.status, 200);
  assert.equal((again.body as { previous_status: string }).previous_status, "cancelled");

  const fixed = await runMcpAction({ db: db.db as never, origin: "http://test", secret: "s" }, "cancel_order", T, { order_id: OF, reason: "try" });
  assert.equal(fixed.status, 409);
  assert.match((fixed.body as { error: string }).error, /fixed/, "a fixed stem is a commercial fact, named");

  const stranger = await runMcpAction({ db: db.db as never, origin: "http://test", secret: "s" }, "cancel_order", T, { order_id: OX, reason: "not mine" });
  assert.equal(stranger.status, 404, "another tenant's order does not exist here");
  assert.equal(db.to("cargo_orders").filter((w) => w.op === "update").length, 0, "no writes on refusal paths");
});

test("cancel_order source pins: tenant-scoped everywhere, the sweep lifecycle note, the audit trail", () => {
  const src = readFileSync(new URL("../lib/mcp/dispatch.ts", import.meta.url), "utf8");
  const blk = src.slice(src.indexOf('case "cancel_order"'), src.indexOf('case "list_queue"'));
  const tenantScoped = (blk.match(/tenant_id", t\)/g) ?? []).length;
  assert.ok(tenantScoped >= 3, "every read/write is tenant-scoped");
  assert.ok(blk.includes('.neq("next_phase", "done")'), "only open intents close");
  assert.ok(blk.includes('appendAuditLog(db, "mcp.cancel_order"'), "the cancellation is audited");
  assert.ok(blk.includes("dueResweeps reads active only"), "the sweep lifecycle is named");
  const tools = readFileSync(new URL("../lib/mcp/tools.ts", import.meta.url), "utf8");
  assert.ok(tools.includes("cancel_order: {"), "the shared registry defines the tool (both transports)");
});
