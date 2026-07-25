/**
 * Outreach guardrails tests (SOW F5): every gate fires with a readable reason.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateGuardrails, type GuardrailContext } from "../lib/outreach/guardrails";

const NOW = new Date("2026-07-25T12:00:00Z");
const P = { counterparty_id: "co-1", contact_id: "ct-1", imo: 9123456, cargo_order_id: "stem-1" };

const clean: GuardrailContext = {
  company: { sanctions_status: "clear" },
  contact: { sanctions_status: "clear", confirmed_by_user: true },
  vessel: { sanctions_status: "clear" },
  recentOutreach: [],
  activeNegotiations: [],
  now: NOW,
};

test("clean proposal passes with screening flags only when state is not clear", () => {
  const v = evaluateGuardrails(P, clean);
  assert.equal(v.verdict, "allow");
  assert.equal(v.reasons.length, 0);
});

test("flagged company, contact or vessel hard-blocks", () => {
  for (const key of ["company", "contact", "vessel"] as const) {
    const ctx = { ...clean, [key]: { sanctions_status: "flagged", confirmed_by_user: true } };
    const v = evaluateGuardrails(P, ctx);
    assert.equal(v.verdict, "block", key);
    assert.match(v.reasons.join(" "), /sanctions-flagged/);
  }
  const unk = evaluateGuardrails(P, { ...clean, company: { sanctions_status: "unknown" } });
  assert.equal(unk.verdict, "allow");
  assert.ok(unk.flags.some((f) => f.includes("unknown")), "unknown screens with a flag, never a silent clear");
});

test("unconfirmed contact blocks until a human confirms", () => {
  const v = evaluateGuardrails(P, { ...clean, contact: { sanctions_status: "clear", confirmed_by_user: false } });
  assert.equal(v.verdict, "block");
  assert.match(v.reasons.join(" "), /not user-confirmed/);
});

test("org-wide cooldown blocks regardless of who contacted", () => {
  const v = evaluateGuardrails(P, {
    ...clean,
    recentOutreach: [{ status: "sent", sent_at: "2026-07-24T12:00:00Z", imo: null, cargo_order_id: null }],
  });
  assert.equal(v.verdict, "block");
  assert.match(v.reasons.join(" "), /cooldown/);
  assert.ok(v.cooldown_until != null);
  const old = evaluateGuardrails(P, {
    ...clean,
    recentOutreach: [{ status: "sent", sent_at: "2026-07-20T12:00:00Z", imo: null, cargo_order_id: null }],
  });
  assert.equal(old.verdict, "allow");
});

test("duplicate-contact blocking on same counterparty + vessel + stem", () => {
  const v = evaluateGuardrails(P, {
    ...clean,
    recentOutreach: [{ status: "proposed", sent_at: "2026-07-24T12:00:00Z", imo: P.imo, cargo_order_id: P.cargo_order_id }],
  });
  assert.equal(v.verdict, "block");
  assert.match(v.reasons.join(" "), /already covers/);
});

test("active-thread detection: never double-lane an owner", () => {
  const v = evaluateGuardrails(P, {
    ...clean,
    activeNegotiations: [{ id: "neg-9", imo: P.imo, cargo_order_id: null, state: "countered" }],
  });
  assert.equal(v.verdict, "block");
  assert.match(v.reasons.join(" "), /active negotiation/);
  const closed = evaluateGuardrails(P, {
    ...clean,
    activeNegotiations: [{ id: "neg-9", imo: P.imo, cargo_order_id: null, state: "fixed" }],
  });
  assert.equal(closed.verdict, "allow");
});
