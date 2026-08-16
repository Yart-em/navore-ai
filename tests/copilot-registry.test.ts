import { test } from "node:test";
import assert from "node:assert/strict";
import { CAPABILITY_REGISTRY, getCapability, capabilityNames, catalogText } from "../lib/copilot/registry";
import { PLAN_TEMPLATES, ASK_TYPES, MAX_ENGINE_RUNS } from "../lib/copilot/plans";
import { argsHash } from "../lib/copilot/runner";

/**
 * X12.1 + acceptance 6: the catalog and the taxonomy must agree, every
 * capability is real, and the runner's caps line up with the registry's classes.
 */

test("every template capability exists in the registry, and engineRuns matches the registry class", () => {
  for (const [askType, t] of Object.entries(PLAN_TEMPLATES)) {
    for (const name of t.capabilities) {
      const cap = getCapability(name);
      assert.ok(cap, `${askType} references unknown capability "${name}"`);
    }
    const engineCount = t.capabilities.filter((n) => getCapability(n)!.class === "engine").length;
    assert.ok(engineCount <= MAX_ENGINE_RUNS, `${askType} defaults to ${engineCount} engine runs (cap ${MAX_ENGINE_RUNS})`);
  }
});

test("the SOW catalog is complete: 25 read + 16 engine + 2 draft, no send/write/config tool", () => {
  const names = capabilityNames().sort();
  const expected = [
    "tonnage_search", "cargo_search", "port_call_history", "vessel_lookup", "market_read", "timing_verdict",
    "fixture_search", "nego_reads", "voyage_status", "insurance_read", "thread_search", "inbox_read",
    "client_profile", "updates_read", "mailbox_xref", "regulatory_reachability", "port_situation", "vessel_ownership", "sieve_recheck", "outcome_search", "board_read",
    // X44.7: the persistent basin fleets, first-class for the seat
    "basin_fleet_read",
    "run_estimate", "run_matching", "run_cargo_matching", "run_laytime", "route_distance", "signals_impact",
    "propose_outreach", "draft_cp_clause",
    // X43.2.3 — the instruments the reasoning seat needs in order to WANT
    // them. Instrument granularity is plan granularity (X14.1c): if the seat
    // cannot name a call, it cannot ask for it, which is why the circle
    // machinery and the risk gate were unreachable from chat.
    "reachability_readout", "commission_sweep", "ais_repoll", "vessel_history_window", "run_risk_gate",
    // X14.1c — the BASIN named directly: an order's circle is not the only
    // geography worth buying
    "sweep_basin",
    // X44.9 — the market's own base rate, so a truncated board is loud
    "market_density",
    // X44.11 layer 2 — the seat NOMINATES risk areas; the desk confirms once
    "propose_risk_area",
    // X51.5(a) — the remaining lane stages, askable one at a time by the
    // resolution loop: the money (via the engine), the contact lanes (X48),
    // and the final board with its honest counters.
    "tce_rank", "contact_lanes", "compose_board",
    // X51.6 — the seat ACTS: it registers the order itself rather than handing
    // the desk a to-do, and buys contacts (the loop's only real-money call).
    "register_order", "enrich_contacts",
  ].sort();
  assert.deepEqual(names, expected);
  // X42.19(c): sieve_recheck moved read → engine (it drives model batches;
  // the chain gives engine calls their own 240 s hop) — 20+6 became 19+7.
  // X43.2.3: +1 read (reachability_readout) and +4 engine (commission_sweep,
  // ais_repoll, vessel_history_window, run_risk_gate).
  // X51.5(a): +2 read (contact_lanes, compose_board — the lane's contact
  // resolution and its final assembly, askable on their own)
  assert.equal(CAPABILITY_REGISTRY.filter((c) => c.class === "read").length, 25); // +board_read (2026-08-09) · +basin_fleet_read (2026-08-11, X44.7: the book of the usual suspects)
  // X44.11: +1 engine (propose_risk_area — the seat nominates risk areas)
  // X14.1c: +1 engine (sweep_basin — the basin named, per-circle cost math in the catalog)
  // X51.5(a): +1 engine (tce_rank — the money, through the voyage engine)
  // X51.6: +2 engine (register_order — act first, ask by exception; and
  // enrich_contacts — the only instrument in the loop that spends real money)
  assert.equal(CAPABILITY_REGISTRY.filter((c) => c.class === "engine").length, 16);
  assert.equal(CAPABILITY_REGISTRY.filter((c) => c.class === "draft").length, 2);
  // there is no send tool, no write tool, no config tool — structurally
  assert.ok(!names.some((n) => /\bsend\b|\bwrite\b|\bdelete\b|\bconfig\b/.test(n)), names.join(","));
});

test("names are unique and descriptions carry doctrine", () => {
  const seen = new Set<string>();
  for (const c of CAPABILITY_REGISTRY) {
    assert.ok(!seen.has(c.name), `duplicate: ${c.name}`);
    seen.add(c.name);
    assert.ok(c.description.length > 40, `${c.name} description is not doctrine`);
    assert.ok(Number.isFinite(c.freshnessHours) && c.freshnessHours >= 0, `${c.name} freshness`);
  }
});

test("catalogText covers every capability for the planner", () => {
  const text = catalogText();
  for (const c of CAPABILITY_REGISTRY) assert.ok(text.includes(c.name), c.name);
});

test("argsHash is deterministic and key-order-independent", () => {
  assert.equal(argsHash({ b: 1, a: { d: 2, c: 3 } }), argsHash({ a: { c: 3, d: 2 }, b: 1 }));
  assert.notEqual(argsHash({ a: 1 }), argsHash({ a: 2 }));
});

test("every ask type in the taxonomy is either memory-only or references only registered capabilities", () => {
  for (const askType of ASK_TYPES) {
    const t = PLAN_TEMPLATES[askType];
    assert.ok(t, askType);
    if (t.capabilities.length === 0) assert.ok(["thread_recall", "capability_question"].includes(askType), askType);
  }
});
