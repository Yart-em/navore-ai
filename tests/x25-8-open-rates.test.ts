/**
 * X25.8 — what counts as an OPEN. The two-IP rule, the desk-IP exclusion,
 * machine prefetch classification, and the desk-only floor, all probed on
 * the pure rollup; the learner runs against a fake db.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyOpens, openRateRollup, isMachineOpen, learnDeskIps } from "../lib/outreach/open-rates";

test("machine prefetchers classify by user_agent, reported separately", () => {
  assert.equal(isMachineOpen("Mozilla/5.0 (compatible; GoogleImageProxy)"), true);
  assert.equal(isMachineOpen("Apple Mail (MailPrivacyProtection)"), true);
  assert.equal(isMachineOpen("Mozilla/5.0 (iPhone; iOS 17) AppleMail"), false);
  assert.equal(isMachineOpen(null), false, "absent UA is unknown, never silently counted as either");
});

test("the two-IP rule + desk exclusion + the desk-only floor", () => {
  const desk = new Set(["1.1.1.1"]);
  const c = classifyOpens([
    { ip: "1.1.1.1", user_agent: "AppleMail" },           // the desk's self-open (CC copy)
    { ip: "5.6.7.8", user_agent: "AppleMail" },           // the counterparty
  ], desk);
  assert.equal(c.any, 2);
  assert.equal(c.realDeskExcluded, true, "one open from a non-desk IP — the sharper read");
  assert.equal(c.realTwoIp, false, "one non-desk IP does not clear the conservative floor");
  assert.equal(c.deskOnly, false);

  const deskOnly = classifyOpens([{ ip: "1.1.1.1", user_agent: "AppleMail" }], desk);
  assert.equal(deskOnly.deskOnly, true, "a desk self-open alone is never engagement");
  assert.equal(deskOnly.realDeskExcluded, false);

  const two = classifyOpens([
    { ip: "5.6.7.8", user_agent: "AppleMail" },
    { ip: "9.9.9.9", user_agent: "Outlook" },
  ], desk);
  assert.equal(two.realTwoIp, true);
});

test("the rollup: sent → delivered → any_open → real_open ×2 → replied, machine and desk-only separate", () => {
  const sends = [
    { id: "s-1", campaign: "tuapse", sent_at: "2026-08-04T10:00:00Z" },
    { id: "s-2", campaign: "tuapse", sent_at: "2026-08-04T10:05:00Z" },
    { id: "s-3", campaign: "tuapse", sent_at: "2026-08-04T10:10:00Z" },
  ];
  const receipts = [
    { outreach_id: "s-1", kind: "opened", occurred_at: "2026-08-04T10:02:00Z", ip: "1.1.1.1", user_agent: "AppleMail" }, // desk CC
    { outreach_id: "s-1", kind: "opened", occurred_at: "2026-08-04T11:00:00Z", ip: "8.8.8.8", user_agent: "AppleMail" }, // the counterparty
    { outreach_id: "s-2", kind: "opened", occurred_at: "2026-08-04T10:07:00Z", ip: "1.1.1.1", user_agent: "AppleMail" }, // desk only
    { outreach_id: "s-3", kind: "opened", occurred_at: "2026-08-04T12:00:00Z", ip: null, user_agent: "GoogleImageProxy" }, // machine
  ];
  const r = openRateRollup(sends, receipts, new Set(["1.1.1.1"]))[0];
  assert.equal(r.sent, 3);
  assert.equal(r.any_open, 3);
  assert.equal(r.real_open_desk_excluded, 1, "only s-1 has a non-desk human");
  assert.equal(r.machine_open, 1, "s-3's prefetch is not a read");
  assert.equal(r.desk_only_opens, 1, "s-2's only open is the desk's own — never engagement");
});

test("the desk-IP learner: prompt opens across ≥2 distinct sends earn the desk label", async () => {
  const ops: { op: string; table: string; payload?: unknown }[] = [];
  const client = {
    from(table: string) {
      const rec: { op: string; table: string; payload?: unknown; filters: [string, string, unknown][] } = { op: "select", table, filters: [] };
      ops.push(rec);
      const rows: Record<string, unknown>[] = table === "outreach_log"
        ? [
            { id: "s-1", sent_at: "2026-08-04T10:00:00Z" },
            { id: "s-2", sent_at: "2026-08-04T11:00:00Z" },
            { id: "s-3", sent_at: "2026-08-04T12:00:00Z" },
          ]
        : table === "message_receipts"
          ? [
              { outreach_id: "s-1", ip: "1.1.1.1", kind: "opened", occurred_at: "2026-08-04T10:05:00Z" },
              { outreach_id: "s-2", ip: "1.1.1.1", kind: "opened", occurred_at: "2026-08-04T11:03:00Z" },
              { outreach_id: "s-3", ip: "8.8.8.8", kind: "opened", occurred_at: "2026-08-05T09:00:00Z" }, // late, not a CC copy
            ]
          : [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      for (const m of ["eq", "neq", "is", "in", "not", "order", "limit", "select", "gt", "gte", "lt", "lte"]) {
        b[m] = () => chain();
      }
      b.upsert = (p: unknown) => { rec.op = "upsert"; rec.payload = p; return chain(); };
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(ok);
      return b;
    },
  };
  const out = await learnDeskIps(client as never, "t-1");
  assert.equal(out.learned, 1);
  const learned = ops.find((o) => o.table === "desk_ips" && o.op === "upsert")!.payload as { ip: string };
  assert.equal(learned.ip, "1.1.1.1", "the same-IP-minutes-after-send pattern is the CC copy");
});
