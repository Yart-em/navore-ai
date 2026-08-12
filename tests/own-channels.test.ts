/**
 * X47.D.29 — the own-channel wall: anything connected via /connect is
 * ignored everywhere as a counterparty channel. The TNS/Aleksey incident
 * (+371 27 162286 harvested as a TNS contact) is the pin.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadOwnChannelWall, isOwnChannel } from "../lib/contacts/own-channels";
import { mergeHarvestedChannels } from "../lib/pipeline/channel-harvest";

function fakeDb(tables: Record<string, Record<string, unknown>[]>) {
  return {
    from(table: string) {
      const rows = tables[table] ?? [];
      const filters: [string, unknown][] = [];
      let payload: Record<string, unknown> | null = null;
      let op = "select";
      const b: Record<string, unknown> = {};
      const chain = () => b;
      b.select = () => chain();
      b.eq = (c: string, v: unknown) => { filters.push([c, v]); return chain(); };
      b.maybeSingle = () => Promise.resolve({ data: rows.find((r) => filters.every(([c, v]) => String(r[c]) === String(v))) ?? null, error: null });
      b.update = (p: Record<string, unknown>) => { op = "update"; payload = p; return chain(); };
      b.then = (ok: (v: unknown) => unknown) => {
        if (op === "update") {
          for (const r of rows.filter((r) => filters.every(([c, v]) => String(r[c]) === String(v)))) Object.assign(r, payload!);
          return Promise.resolve({ data: null, error: null }).then(ok);
        }
        return Promise.resolve({ data: rows, error: null }).then(ok);
      };
      return b;
    },
  };
}

test("the wall derives from channel_accounts.identity + extras; matching is digits/lowercase", async () => {
  process.env.OWN_CHANNEL_EXTRAS = "+41 76 593 5703";
  const db = fakeDb({
    channel_accounts: [
      { tenant_id: "t-1", identity: { emails: ["Chartering@MAP-Chartering.com"], handles: ["+371 27 162286"] } },
      { tenant_id: "t-1", identity: { handles: ["16812774591@s.whatsapp.net"] } }, // revoked account still walls
    ],
  });
  const wall = await loadOwnChannelWall(db as never, "t-1");
  assert.ok(isOwnChannel(wall, "chartering@map-chartering.com"), "email, case-insensitive");
  assert.ok(isOwnChannel(wall, "+371 27162286"), "the Aleksey number, format-divergent");
  assert.ok(isOwnChannel(wall, "0041765935703".replace("00", "+")), "the extras rung (Artem's +41)");
  assert.ok(isOwnChannel(wall, "16812774591"), "handle digits");
  assert.ok(!isOwnChannel(wall, "+359 878 280671"), "Sylvia is NOT the desk");
  delete process.env.OWN_CHANNEL_EXTRAS;
});

test("the harvest merge drops desk-own channels with a counter — the TNS incident cannot recur", async () => {
  const db = fakeDb({
    channel_accounts: [{ tenant_id: "t-1", identity: { handles: ["+371 27 162286"] } }],
    contacts: [{ id: "ct-tns", tenant_id: "t-1", channel_ids: { wa: [], email: [] } }],
  });
  const harvest = new Map([["ct-tns", new Map([
    ["37127162286", { kind: "wa", value: "+371 27 162286", source: "body_signature", label: "Aleksey Petrukhin" }],
    ["359878280671", { kind: "wa", value: "+359 878 280671", source: "body_signature", label: "Sylvia" }],
  ])]]);
  const counters = { own_dropped: 0 };
  const written = await mergeHarvestedChannels(db as never, harvest as never, counters);
  assert.equal(written, 1, "Sylvia lands");
  assert.equal(counters.own_dropped, 1, "the desk's own number is dropped AND counted");
  const wa = (fake => fake)((db as never as { from: (t: string) => unknown }));
  void wa;
});
