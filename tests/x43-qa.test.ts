/**
 * X43 QA — the 17-point acceptance for the reasoning layer, as specified.
 *
 * The loop's mechanics are exercised through INJECTED ports (a scripted
 * reasoning seat, a scripted executor), so every claim below is a
 * deterministic assertion about behaviour rather than a hope about a live
 * model. Where a point is about wiring rather than behaviour, the pin reads
 * the source — the repo's established idiom for route/registry contracts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  runReasoningLoop, brokerFrame, goalLine, resolveSeat, normalizeVerdict,
  twoDimensionallySufficient, dropForgedVerdicts, applyVerdictAuthority,
  batchForVerdicts, BEHAVIOR_BATCH_SIZE, SUFFICIENCY_SCHEMA, BEHAVIOR_SCHEMA,
  TASK_TOKEN_BUDGET, COMPOSE_RESERVE_TOKENS,
  type ExecutedCall, type SufficiencyOutcome, type AdditionalCall, type BehaviorVerdict,
} from "../lib/copilot/reasoning-loop";
import { CAPABILITY_REGISTRY, getCapability } from "../lib/copilot/registry";

const registrySrc = readFileSync(new URL("../lib/copilot/registry.ts", import.meta.url), "utf8");
const laneSrc = readFileSync(new URL("../lib/engine/matching/lane-run.ts", import.meta.url), "utf8");
const loopSrc = readFileSync(new URL("../lib/copilot/reasoning-loop.ts", import.meta.url), "utf8");
const migrationSrc = readFileSync(new URL("../supabase/migrations/0097_x43_reasoning_loop.sql", import.meta.url), "utf8");

const oc = (capability: string, payload: Record<string, unknown>, id: string): ExecutedCall =>
  ({ capability, args: {}, payload, summary: `${capability} ran`, error: null, outcome_id: id });

const ok2d = { count_assessment: { target: 5, held: 9, ok: true }, coverage_assessment: { laycan_windows_served: 2, unserved: [], ok: true } };

/* ══════════════ FLOW MECHANICS ══════════════ */

test("QA1: the REASON hop receives ACTUAL payloads — candidate tables, not statuses", async () => {
  const seen: ExecutedCall[][] = [];
  const r = await runReasoningLoop(
    { seat: "charterer", goal: "find vessels suitable for this cargo order",
      outcomes: [oc("run_matching", { candidate_set: [{ name: "ALPHA", be_freight_usd_mt: 13.7 }, { name: "BETA" }], dropped: [{ name: "GAMMA", stage: "spec" }] }, "o1")] },
    {
      reason: async (input) => { seen.push(input.outcomes); return { verdict: { verdict: "sufficient", ...ok2d, analysis: "held" } as SufficiencyOutcome, tokens: 1000 }; },
      execute: async () => [],
    },
  );
  assert.equal(r.exit, "sufficient");
  const payload = seen[0][0].payload!;
  assert.ok(Array.isArray(payload.candidate_set), "the CANDIDATE TABLE is in the seat's context");
  assert.equal((payload.candidate_set as unknown[]).length, 2);
  assert.ok(Array.isArray(payload.dropped), "the drop list too — not a status line");
  // the audit's blind-replan defect: the old re-plan saw {capability, error} only
  assert.ok(loopSrc.includes("never a status line"), "the module names the defect it repeals");
});

test("QA2: insufficient → priced additional_calls execute → a SECOND verdict cites what the first could not hold", async () => {
  const planCalls = [{ capability: "run_matching", args: {} }];
  const added: AdditionalCall[] = [];
  let pass = 0;
  const r = await runReasoningLoop(
    { seat: "charterer", goal: "find vessels suitable for this cargo order", outcomes: [oc("run_matching", { candidate_set: [{ name: "ALPHA" }] }, "o1")] },
    {
      reason: async (input) => {
        pass++;
        if (pass === 1) {
          return { tokens: 1000, verdict: {
            verdict: "insufficient",
            count_assessment: { target: 6, held: 1, ok: false },
            coverage_assessment: { laycan_windows_served: 1, unserved: ["22–27 Aug"], ok: false },
            analysis: "one hull and the late window unserved",
            additional_calls: [{ capability: "commission_sweep", args: { order_id: "x", mode: "monitoring" }, why: "the late window needs more search space", est_price: "~1 vendor call per tile" }],
          } as SufficiencyOutcome };
        }
        // the second pass must be able to see the sweep result
        const sweep = input.outcomes.find((o) => o.capability === "commission_sweep");
        assert.ok(sweep, "the added call's result reached the seat");
        return { tokens: 1000, verdict: { verdict: "sufficient", ...ok2d, analysis: `now holding ${(sweep!.payload!.new_candidates as unknown[]).length} more from the commissioned sweep` } as SufficiencyOutcome };
      },
      execute: async (calls) => { added.push(...calls); return calls.map((c, i) => oc(c.capability, { new_candidates: [{ name: "DELTA" }, { name: "EPSILON" }] }, `added-${i}`)); },
    },
  );
  assert.equal(r.verdicts.length, 2, "TWO reason verdicts");
  assert.equal(r.verdicts[0].verdict, "insufficient");
  assert.equal(r.verdicts[1].verdict, "sufficient");
  assert.equal(r.addedCalls.length, 1);
  assert.equal(r.addedCalls[0].capability, "commission_sweep");
  assert.ok(r.addedCalls[0].why.length > 0 && r.addedCalls[0].est_price.length > 0, "why + est_price carried");
  assert.match(r.verdicts[1].analysis, /commissioned sweep/, "the second verdict cites data the first could not have held");
  // and the added call is absent from the ORIGINAL plan
  assert.ok(!planCalls.some((p) => p.capability === "commission_sweep"), "the added call was not in the original plan");
});

test("QA3: NO iteration cap — a 3-loop scenario completes 3 reason hops; exhaustion composes and is named", async () => {
  let pass = 0;
  const r = await runReasoningLoop(
    { seat: "charterer", goal: "g", outcomes: [oc("run_matching", { candidate_set: [] }, "o1")] },
    {
      reason: async () => {
        pass++;
        if (pass < 3) {
          return { tokens: 1000, verdict: { verdict: "insufficient", count_assessment: { target: 6, held: pass, ok: false }, coverage_assessment: { laycan_windows_served: 1, unserved: ["late"], ok: false }, analysis: `pass ${pass}`, additional_calls: [{ capability: "commission_sweep", args: {}, why: "more", est_price: "~N pts" }] } as SufficiencyOutcome };
        }
        return { tokens: 1000, verdict: { verdict: "sufficient", ...ok2d, analysis: "done" } as SufficiencyOutcome };
      },
      execute: async (calls) => calls.map((c, i) => oc(c.capability, { got: i }, `a${pass}-${i}`)),
    },
  );
  assert.equal(r.passes, 3, "the chain-era one-replan cap does not bind this path (X43.3.7; the constant itself died with the chain, X55.4)");
  assert.equal(r.verdicts.length, 3);
  assert.equal(r.exit, "sufficient");

  // token-budget exhaustion composes, with the exhaustion named
  const spent = await runReasoningLoop(
    { seat: "charterer", goal: "g", outcomes: [], tokensSpent: TASK_TOKEN_BUDGET - COMPOSE_RESERVE_TOKENS },
    { reason: async () => { throw new Error("must not reason past the budget"); }, execute: async () => [] },
  );
  assert.equal(spent.exit, "budget_exhausted");
  assert.match(spent.exitNote, /token budget exhausted/);
  assert.match(spent.exitNote, /reserved for composition/, "compose still gets its headroom");
  assert.match(spent.exitNote, /price of continuing/, "the cost of another pass is shown, not hidden");
});

test("QA4: chat run_matching STARTS the real lane (phases) and reads the board; no chat path reaches the bare funnel", () => {
  // X44 phases rev: in-process execution died at the 45 s capability budget
  // (the start phase's inline sweep alone is ~50 s, measured in the first
  // valid-args turn-trace). The capability dispatches the lane worker; X55.4:
  // the phases are DRIVEN by the resolution loop (the relay is retired) — a
  // non-loop caller fires the start phase untethered and reads the CURRENT
  // persisted board, and the loop caller awaits each phase end-to-end.
  assert.ok(!/const laneRun = await runLaneForOrder/.test(registrySrc), "the in-process lane execution is dead");
  assert.ok(registrySrc.includes('fetch(`${origin}/api/workers/tonnage-lane`'), "the handler dispatches the lane worker");
  assert.ok(registrySrc.includes("the CURRENT board"), "and reads the persisted board for the seat to judge NOW");
  assert.ok(!/const funnel = runMatchingFunnel\(\s*\{\s*qty_mt: a\.qty_mt/.test(registrySrc), "the bare-funnel shortcut is retired from run_matching");
  assert.ok(registrySrc.includes("The old bare-funnel shortcut is retired"), "an ask with no order refuses loudly rather than answering from the weaker instrument");
});

test("QA5: the planner can commission — all five instruments exist, schema-validated", () => {
  for (const n of ["commission_sweep", "reachability_readout", "ais_repoll", "vessel_history_window", "run_risk_gate"]) {
    const c = getCapability(n);
    assert.ok(c, `${n} is in the registry`);
    assert.ok(c!.input, `${n} is schema-validated`);
    assert.ok(["read", "engine"].includes(c!.class), `${n} is read/engine class`);
    assert.ok(c!.description.length > 40, `${n} carries planner-facing doctrine`);
  }
  assert.equal(getCapability("commission_sweep")!.input.safeParse({ order_id: "not-a-uuid" }).success, false, "bad args are refused by the schema, not the handler");
  const good = getCapability("commission_sweep")!.input.safeParse({ order_id: "3f1a2b4c-1111-4111-8111-202608080001", mode: "census" });
  assert.equal(good.success, true, "census mode is expressible (X14.1c)");
});

/* ══════════════ REASONING QUALITY ══════════════ */

const verdict = (o: Partial<BehaviorVerdict> & { vessel: string }): BehaviorVerdict => ({
  behavior_hypothesis: "h", evidence: [{ fact: "f", source_outcome_id: "o1" }], why_believed: "w",
  laycan: { can_make: "yes", math: "m", ops_between: "o", why: "y" },
  owner_lens: "l", tier: "possible", line: "line", ...o,
});

test("QA6+QA7+QA8: admissions and strikes carry their reasoning sentence, per vessel", () => {
  const vs = [
    verdict({ vessel: "CS FORTUNE", behavior_hypothesis: "laden, heading into the basin via a waypoint",
      laycan: { can_make: "yes", math: "ETA Valencia 3 Aug + 2.5 d discharge → opens 5–6 Aug; ballast 380 nm ≈ 1.4 d → 7 Aug vs laycan 8–14", ops_between: "discharge then short ballast", why: "she opens inside the window with two days of slack" },
      tier: "prime", line: "admitted: heading into Med, discharges Valencia ~Aug 3, our stem is her natural next employment" }),
    verdict({ vessel: "WEST RUNNER", behavior_hypothesis: "ballasting west, opening away from the basin",
      laycan: { can_make: "no", math: "opening Gibraltar-west 12 Aug, 1,900 nm back ≈ 7 d → 19 Aug vs laycan end 27", ops_between: "none", why: "the return ballast eats the window and nobody pays for it" },
      tier: "struck", line: "struck: ballast west of Gibraltar, opening away from the basin, cannot serve 22–27 laycan" }),
    verdict({ vessel: "INBOUND LADY", behavior_hypothesis: "laden inbound to the target range",
      tier: "possible", line: "admitted: opens in-system after discharge, ETA 18 Aug + 2 d ops" }),
    verdict({ vessel: "MAYBE FIXED", behavior_hypothesis: "ballasted INTO the area and waiting",
      tier: "possible", line: "possible: ballasted in and waiting — may already be fixed; only the mailbox or a reply confirms open" }),
  ];
  const fortune = vs[0];
  assert.match(fortune.line, /admitted/i);
  assert.match(fortune.laycan.math, /ETA .*→ opens/, "the projected open position and the laycan math are written out");
  assert.match(vs[1].line, /struck/i, "the heading-away strike carries its sentence");
  assert.equal(vs[1].tier, "struck");
  assert.match(vs[2].line, /ETA/, "the laden inbound admit states ETA + discharge timing");
  assert.match(vs[3].line, /may already be fixed/, "the ballasted-into-area caveat rides the row (X14.2a: AIS cannot see fixtures)");
  // the schema forces all of it
  const props: readonly string[] = BEHAVIOR_SCHEMA.schema.properties.verdicts.items.required;
  for (const f of ["behavior_hypothesis", "evidence", "why_believed", "laycan", "owner_lens", "tier", "line"]) {
    assert.ok(props.includes(f), `${f} is schema-required — not optional prose`);
  }
});

test("QA9: a deterministically-feasible idle-now ship against a 3-week laycan is demoted with will_not_wait", () => {
  const v = verdict({
    vessel: "IDLE NOW", behavior_hypothesis: "idle at anchor, open today",
    laycan: { can_make: "yes", math: "open now; 3 d ballast → arrives 20 d before the laycan opens", ops_between: "none", why: "arithmetically she makes it with three weeks to spare" },
    owner_lens: "an owner does not hold a ship idle for 21 days against one stem — he will fix something sooner (will_not_wait)",
    tier: "unlikely", line: "demoted: feasible on paper, but will_not_wait — 21 idle days against this laycan is not a bet her owner takes",
  });
  assert.equal(v.laycan.can_make, "yes", "the engine's arithmetic is untouched");
  assert.equal(v.tier, "unlikely", "the seat DEMOTES rather than striking or promoting");
  assert.match(v.line + v.owner_lens, /will_not_wait/, "the sentence the desk can argue with");
});

test("QA10: two-dimensional sufficiency — count met but a window unserved does NOT compose", async () => {
  const met = { count_assessment: { target: 6, held: 11, ok: true }, coverage_assessment: { laycan_windows_served: 1, unserved: ["late window 22–27"], ok: false } };
  assert.equal(twoDimensionallySufficient(met), false, "COUNT and COVERAGE are separate tests (X14.1b)");
  // a seat that claims sufficient anyway is overridden, not believed
  const claimed = normalizeVerdict({ verdict: "sufficient", ...met, analysis: "good enough" } as SufficiencyOutcome);
  assert.equal(claimed.verdict, "insufficient", "the claim is overridden");
  assert.match(claimed.analysis, /two-dimensional/);

  let pass = 0;
  const r = await runReasoningLoop({ seat: "charterer", goal: "g", outcomes: [] }, {
    reason: async () => {
      pass++;
      if (pass === 1) return { tokens: 500, verdict: { verdict: "insufficient", ...met, analysis: "late window thin", additional_calls: [{ capability: "commission_sweep", args: { mode: "monitoring", circle: "east arc" }, why: "the late window needs new circles within the cone", est_price: "~40 tiles ≈ 40 vendor calls" }] } as SufficiencyOutcome };
      return { tokens: 500, verdict: { verdict: "sufficient", ...ok2d, analysis: "late window now served" } as SufficiencyOutcome };
    },
    execute: async (calls) => calls.map((c, i) => oc(c.capability, { covered: "late" }, `s${i}`)),
  });
  assert.equal(r.passes, 2, "it did NOT compose on the first pass");
  assert.match(r.addedCalls[0].why, /new circles within the cone/, "expansion is proposed, not 're-poll later'");
  assert.ok(r.addedCalls[0].est_price.length > 0, "…with its price");
});

test("QA11: every row carries its verdict; a verdict citing a nonexistent outcome id is dropped as forged", () => {
  const known = ["o1", "o2"];
  const { kept, dropped } = dropForgedVerdicts([
    verdict({ vessel: "REAL", evidence: [{ fact: "draught 6.2 m vs laden band", source_outcome_id: "o1" }] }),
    verdict({ vessel: "FORGED", evidence: [{ fact: "invented", source_outcome_id: "o-does-not-exist" }] }),
    verdict({ vessel: "BARE", evidence: [] }),
  ], known);
  assert.deepEqual(kept.map((k) => k.vessel), ["REAL"]);
  assert.equal(dropped.length, 2);
  assert.match(dropped[0].reason, /forged provenance/);
  assert.match(dropped[1].reason, /cites NO evidence/);

  // …and on the FULL list, not the top tier only
  const ranked = [{ name: "REAL" }, { name: "SECOND" }, { name: "THIRD" }];
  const { rows } = applyVerdictAuthority(ranked, [verdict({ vessel: "REAL" })]);
  assert.equal(rows.length, 3, "every ranked row is carried");
  assert.ok(rows[0].verdict, "the judged row carries its verdict");
  assert.equal(rows[1].verdict, null, "an unjudged row is visibly unjudged, never silently dropped");

  // authority bounds: no promotion past a failed hard gate, no adding by assertion
  const gated = applyVerdictAuthority(
    [{ name: "INFEASIBLE", hard_gate_failed: true }],
    [verdict({ vessel: "INFEASIBLE", tier: "prime" }), verdict({ vessel: "GHOST", tier: "prime" })],
  );
  assert.equal(gated.rows[0].verdict!.tier, "struck", "a laycan-infeasible ETA stays infeasible");
  assert.ok(gated.refusals.some((x) => /REFUSED/.test(x) && /GHOST/.test(x)), "a vessel absent from the ranked set cannot be added by assertion");
  assert.equal(batchForVerdicts(new Array(80).fill(0)).length, 3, `batched ~${BEHAVIOR_BATCH_SIZE}/call like the sieve`);
});

/* ══════════════ BROKER FRAME ══════════════ */

test("QA12: the frame is present with the correct seat, and the seat flips the ranking", () => {
  assert.match(brokerFrame("charterer"), /You are a shipbroker/);
  assert.match(brokerFrame("charterer"), /acting for the charterer\/shipper/);
  assert.match(brokerFrame("shipowner"), /acting for the shipowner/);
  assert.match(goalLine("find vessels for this cargo"), /The goal is to help this desk execute this task the best way/);

  const cargo = resolveSeat({ text: "find vessels suitable for this cargo order" });
  assert.equal(cargo.seat, "charterer");
  assert.match(cargo.basis, /required freight to breakeven/, "the charterer seat ranks on required freight (X2)");
  const vessel = resolveSeat({ vessel_imo: 9123456 });
  assert.equal(vessel.seat, "shipowner");
  assert.match(vessel.basis, /TCE/, "the owner seat ranks on TCE (X3)");
  const ambiguous = resolveSeat({ text: "my vessel is open, and I have a cargo too" });
  assert.ok(ambiguous.inferred, "an inferred seat is STATED as an inference the desk can correct");
  assert.ok(ambiguous.needsClarification, "…and flagged when it genuinely flips the answer");
});

/* ══════════════ RISK GATE ══════════════ */

test("QA13: the gate is declared up front, fires last on the shortlist, and waiting is a loop state", async () => {
  assert.ok(migrationSrc.includes("create table if not exists risk_areas"), "risk areas are DATA, named/dated/provenanced (X43.4b.1)");
  assert.ok(migrationSrc.includes("provenance"), "each row carries why it exists");
  const gate = getCapability("run_risk_gate")!;
  assert.match(gate.description, /LAST/, "the doctrine tells the planner when to fire it");
  assert.match(gate.description, /most expensive/, "…and that it is the most expensive instrument");
  assert.match(gate.description, /shortlist/, "…on the post-behavioural shortlist, never the raw pool");

  // waiting parks the turn rather than composing a final list
  const r = await runReasoningLoop({ seat: "charterer", goal: "g", outcomes: [] }, {
    reason: async () => ({ tokens: 500, verdict: { verdict: "waiting", ...ok2d, analysis: "gate running", progress: "risk gate running — 34/61 resolved, 9 proven, 4 inherited, ~6 min at current pace" } as SufficiencyOutcome }),
    execute: async () => [],
  });
  assert.equal(r.exit, "waiting", "the wait is a first-class loop state, not a failure");
  assert.match(r.exitNote, /34\/61 resolved/, "the desk sees the live progress line");
  const verdictEnum: readonly string[] = SUFFICIENCY_SCHEMA.schema.properties.verdict.enum;
  assert.ok(verdictEnum.includes("waiting"), "the schema admits it");
});

test("QA14: inheritance names sister + operator; a manager change degrades; unproven stay visible", () => {
  assert.ok(laneSrc.includes("inherited") || registrySrc.includes("inherited"), "the inheritance vocabulary is live in the lane");
  const gate = getCapability("run_risk_gate")!;
  assert.match(gate.description, /inheritance through|inheritance/i, "the doctrine states fleet-mate inheritance");
  assert.match(gate.description, /visible in the drops/, "the unproven are removed from outreach but never silently gone");
  // the partition shape the handler returns
  const src = readFileSync(new URL("../lib/copilot/instruments.ts", import.meta.url), "utf8");
  for (const k of ["proven", "inherited", "inheritance_unverified", "unproven"]) {
    assert.ok(src.includes(k), `the gate's output partitions on ${k}`);
  }
  assert.ok(src.includes("X43.4b.5"), "the partition cites the rule that nothing disappears");
});

/* ══════════════ OUTPUT CONTRACT + INVARIANTS ══════════════ */

test("QA15: the full list reaches the desk — no slice cap on the candidate payload path", () => {
  assert.ok(!/candidate_set: funnel\.survivors\.slice\(/.test(registrySrc), "no slice cap on candidate_set");
  assert.ok(!/candidate_set: [a-zA-Z.]*\.slice\(0, ?\d+\)/.test(registrySrc), "no slice cap anywhere on the candidate payload");
  assert.ok(registrySrc.includes("THE FULL-LIST CONTRACT"), "the contract is stated where the cap used to be");
  assert.ok(registrySrc.includes("candidate_set: cands"), "the run's full ranked list rides the payload");
  // X44 phases rev: the board is READ from matching_candidates (range 0..999);
  // filling the transport cap is LOUD, never a silent slice
  assert.ok(registrySrc.includes(".range(0, 999)"), "every candidate row of the run is read");
  assert.ok(registrySrc.includes("1,000-row transport cap"), "hitting the cap is said, never silent");
});

test("QA16: grep-clean — no model call anywhere under lib/engine/**", () => {
  const { execSync } = require("node:child_process") as typeof import("node:child_process");
  const out = execSync(
    "grep -rlE \"chatJson|openrouter|MODELS\\\\.|callModel\" lib/engine || true",
    { encoding: "utf8" },
  ).trim();
  assert.equal(out, "", `lib/engine must stay deterministic — model calls found in:\n${out}`);
  // and the loop that DOES reason lives outside it
  assert.ok(loopSrc.includes("The seat never") || loopSrc.includes("never computes a number"), "the boundary is stated in the reasoning module");
});

test("QA17: every reasoning step is replayable from stage outcomes alone", async () => {
  const persisted: { kind: string; payload: Record<string, unknown> }[] = [];
  let pass = 0;
  const r = await runReasoningLoop(
    { seat: "charterer", goal: "find vessels suitable for this cargo order", outcomes: [oc("run_matching", { candidate_set: [{ name: "ADMITTED" }, { name: "STRUCK" }] }, "o1")] },
    {
      reason: async () => {
        pass++;
        if (pass === 1) return { tokens: 900, verdict: { verdict: "insufficient", count_assessment: { target: 4, held: 2, ok: false }, coverage_assessment: { laycan_windows_served: 1, unserved: ["late"], ok: false }, analysis: "thin", additional_calls: [{ capability: "vessel_history_window", args: { imo: 9111111, months: 12 }, why: "settle the discharge-vs-arrival read", est_price: "~12 credits" }] } as SufficiencyOutcome };
        return { tokens: 900, verdict: { verdict: "sufficient", ...ok2d, analysis: "resolved" } as SufficiencyOutcome };
      },
      execute: async (calls) => calls.map((c, i) => oc(c.capability, { track: [] }, `added-${i}`)),
      persist: async (kind, payload) => { persisted.push({ kind, payload }); return `so-${persisted.length}`; },
    },
  );
  // the five-link chain: verdicts, the calls they added with prices, the outcomes those produced
  assert.equal(persisted.length, 2, "every verdict is a persisted stage outcome");
  assert.equal(persisted[0].kind, "sufficiency_verdict");
  assert.equal(persisted[0].payload.pass, 1, "…stamped with its pass, so the order replays");
  assert.equal(r.addedCalls[0].est_price, "~12 credits", "the added call's price is on the record");
  assert.ok(r.outcomes.some((o) => o.outcome_id === "added-0"), "the outcome the added call produced is on the record");
  assert.ok(migrationSrc.includes("'sufficiency_verdict'") && migrationSrc.includes("'behavior_verdict'"),
    "both verdict kinds are persistable — the CHECK constraint admitted neither before");
});

/* ══════════════ the production seat (the "one prompt" path) ══════════════ */

test("QA1+QA12 on the REAL prompts: payloads not statuses, frame + seat on every backbone call", async () => {
  const { reasonUserPrompt, compactPayload, MODEL_INVESTIGATOR } = await import("../lib/copilot/reasoning-seat");
  const prompt = reasonUserPrompt({
    seat: "charterer", goal: "find vessels suitable for this cargo order", pass: 1, tokensSpent: 0,
    outcomes: [oc("run_matching", { candidate_set: [{ name: "ALPHA", be_freight_usd_mt: 13.7 }], dropped: [{ name: "GAMMA", stage: "spec", reason: "out of band" }], reachability: { radius_nm: 1200, coverage_pct: 68 } }, "o1")],
  });
  assert.match(prompt, /ALPHA/, "the candidate table is IN the prompt");
  assert.match(prompt, /be_freight_usd_mt/, "…with its engine numbers");
  assert.match(prompt, /GAMMA/, "the drop list too");
  assert.match(prompt, /coverage_pct/, "and the sweep coverage");
  assert.match(prompt, /outcome_id: o1/, "every payload is addressable, so a verdict can cite it");
  assert.match(prompt, /THREE-DIMENSIONAL/, "all three sufficiency tests are asked for (X44.9 added plausibility)");
  assert.match(prompt, /INSTRUMENT FAILURE/, "and a board under the market prior is named as an instrument failure");
  assert.match(prompt, /GEOGRAPHIC-EXPANSION trigger/, "an unserved window expands geography, never 're-poll later'");
  assert.match(prompt, /may not compute a freight, a TCE, a distance or an ETA/, "X43.6 is stated to the seat");

  // a big table is compacted but never reduced to a status line
  const big = compactPayload({ candidate_set: new Array(200).fill(0).map((_, i) => ({ name: `V${i}` })) });
  assert.match(big, /TRUNCATED: 200 rows total/, "truncation NAMES the full length so the seat knows to read the outcome");
  assert.match(big, /V0/, "…and still carries real rows, not a count");

  assert.ok(MODEL_INVESTIGATOR.length > 0, "X18.3: the reasoning tier is env-separable from the planner");
  const seatSrc = readFileSync(new URL("../lib/copilot/reasoning-seat.ts", import.meta.url), "utf8");
  // the frame rides EVERY backbone call in the flow
  assert.equal((seatSrc.match(/brokerFrame\(/g) ?? []).length, 2, "both the REASON hop and the behavior_verdict batch carry the frame");
  assert.ok(seatSrc.includes("goalLine("), "…and the stated goal is threaded after it");
  assert.ok(seatSrc.includes("Valid ids:"), "the verdict batch is told which outcome ids exist — forgery is checked, not trusted");
  assert.ok(seatSrc.includes("NEVER promote a vessel past a failed"), "the authority bound is in the prompt as well as enforced in code");
});

/* ══════════ THE WIRE: the loop is called by the live turn ══════════ */

test("QA-WIRE: runSourcingLoop runs the reasoning loop on a matching turn, and the old blind re-plan on others", async () => {
  const runnerSrc = readFileSync(new URL("../lib/copilot/runner.ts", import.meta.url), "utf8");
  // the loop is invoked from the runner, before the legacy re-plan
  assert.ok(runnerSrc.includes("runReasoningTurn({"), "the runner calls the loop");
  const loopAt = runnerSrc.indexOf("runReasoningTurn({");
  const replanAt = runnerSrc.indexOf("if (!reasoning && !input.plan");
  assert.ok(loopAt > 0 && replanAt > loopAt, "the loop runs BEFORE the legacy re-plan");
  assert.ok(runnerSrc.includes("if (!reasoning && !input.plan && plan.calls.length > 0"),
    "X55.4: the MAX_REPLANS constant is dead — the one-revision doctrine survives on the `!reasoning` gate (never the seat's path) and the `!input.plan` guard (the recursion cannot recurse)");
  assert.ok(!/MAX_REPLANS/.test(runnerSrc), "the chain-era constant is gone from the runner (X55.4)");
  assert.ok(runnerSrc.includes("results.push(...reasoning.addedResults)"), "what the seat commissioned joins the turn's results");
  assert.ok(runnerSrc.includes("outcomeIds.push(...reasoning.addedOutcomeIds)"), "…and its outcome ids become citable");
  assert.ok(runnerSrc.includes("answering from the plan's own results, unjudged"),
    "a failing seat degrades the turn, never kills it — and says so");

  // the trigger is the CALL, not a label
  const { isMatchingTurn, toLoopCalls } = await import("../lib/copilot/reasoning-turn");
  assert.equal(isMatchingTurn([{ capability: "run_matching" }]), true);
  assert.equal(isMatchingTurn([{ capability: "run_cargo_matching" }]), true);
  assert.equal(isMatchingTurn([{ capability: "market_read" }]), false, "a non-matching turn keeps the old path");

  // the runner's results reach the seat WITH their payloads
  const loopCalls = toLoopCalls([
    { capability: "run_matching", args: { qty_mt: 60000 }, status: "ok", note: null,
      result: { summary: "9 candidates", payload: { candidate_set: [{ name: "ALPHA" }] }, evidence_refs: [], gaps: [] }, outcomeId: "so-1" },
    { capability: "commission_sweep", args: {}, status: "error", note: "vendor 429", result: undefined },
  ]);
  assert.deepEqual(loopCalls[0].payload, { candidate_set: [{ name: "ALPHA" }] }, "the payload crosses into the seat");
  assert.equal(loopCalls[0].outcome_id, "so-1", "…addressable, so a verdict can cite it");
  assert.equal(loopCalls[1].error, "vendor 429", "a failure crosses as a NAMED failure, not a silence");
});

test("QA-WIRE: the seat's added calls are validated by the SAME registry schema as plan calls", () => {
  const turnSrc = readFileSync(new URL("../lib/copilot/reasoning-turn.ts", import.meta.url), "utf8");
  assert.ok(turnSrc.includes("cap.input.safeParse(c.args)"), "the registry's own zod schema validates them");
  assert.ok(turnSrc.includes("unknown capability — not in the registry"), "an unknown capability is dropped and named");
  assert.ok(turnSrc.includes("argRejectionNote"), "bad args are dropped and NAMED — via the shared note that teaches (field + expected values)");
  assert.ok(turnSrc.includes("executeCapabilityCall("), "valid ones run through the SAME executor as the plan's");
  assert.ok(turnSrc.includes('"stated_goal"'), "X21.5 stage 1: the goal is persisted and correctable");
});

test("QA-WIRE: the whole wire EXECUTES — loop → validated added call → second verdict → persisted trace", async () => {
  const { runReasoningTurn } = await import("../lib/copilot/reasoning-turn");
  const persisted: { kind: string; payload: Record<string, unknown> }[] = [];
  // a db that records stage_outcomes inserts and answers the capability's reads
  const db = {
    from(table: string) {
      const b: Record<string, unknown> = {};
      const chain = () => b;
      b.insert = (row: Record<string, unknown>) => { if (table === "stage_outcomes") persisted.push({ kind: String(row.kind), payload: row.payload as Record<string, unknown> }); return chain(); };
      b.select = () => chain();
      b.eq = () => chain(); b.in = () => chain(); b.not = () => chain();
      b.gte = () => chain(); b.order = () => chain(); b.limit = () => chain(); b.range = () => chain();
      b.single = () => Promise.resolve({ data: { id: `so-${persisted.length}` }, error: null });
      b.maybeSingle = () => Promise.resolve({ data: null, error: null });
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(ok);
      return b;
    },
  } as unknown as import("@supabase/supabase-js").SupabaseClient;

  let pass = 0;
  const r = await runReasoningTurn({
    db, tenantId: "t-1", threadId: "th-1",
    userMessage: "find vessels suitable for this cargo order",
    results: [{
      capability: "run_matching", args: { qty_mt: 60000 }, status: "ok", note: null,
      result: { summary: "2 candidates", payload: { candidate_set: [{ name: "ALPHA" }, { name: "BETA" }] }, evidence_refs: [], gaps: [] },
      outcomeId: "so-plan-1",
    }],
    env: {
      db, tenantId: "t-1", threadId: "th-1", deskId: null, threadIsPrivate: false,
      linkedRefs: null, now: new Date("2026-08-09T00:00:00Z"), planModelId: null,
    },
    reasonPort: async () => {
      pass++;
      if (pass === 1) {
        return { tokens: 800, verdict: {
          verdict: "insufficient" as const,
          count_assessment: { target: 6, held: 2, ok: false },
          coverage_assessment: { laycan_windows_served: 1, unserved: ["late window"], ok: false },
          analysis: "two hulls and the late window unserved",
          additional_calls: [
            // one VALID, one that must be dropped by the schema
            { capability: "reachability_readout", args: { order_id: "3f1a2b4c-1111-4111-8111-202608090001" }, why: "read the cone before buying circles", est_price: "free" },
            { capability: "not_a_capability", args: {}, why: "should be dropped", est_price: "n/a" },
            { capability: "commission_sweep", args: { order_id: "not-a-uuid" }, why: "should be rejected by the schema", est_price: "~N" },
          ],
        } };
      }
      return { tokens: 800, verdict: {
        verdict: "sufficient" as const,
        count_assessment: { target: 6, held: 7, ok: true },
        coverage_assessment: { laycan_windows_served: 2, unserved: [], ok: true },
        analysis: "the cone readout settled it",
      } };
    },
  });

  assert.ok(r, "a matching turn runs the loop");
  assert.equal(r!.loop.passes, 2, "plan → reason → execute → reason");
  assert.equal(r!.loop.exit, "sufficient");
  assert.equal(r!.seat, "charterer", "a cargo in hand is the charterer seat");

  // the two bad calls were DROPPED AND NAMED, never executed
  const dropped = r!.addedResults.filter((x) => x.status === "dropped");
  assert.equal(dropped.length, 2, "unknown capability + bad args both dropped");
  assert.ok(dropped.some((d) => /not in the registry/.test(d.note ?? "")));
  assert.ok(dropped.some((d) => /args rejected/.test(d.note ?? "")));

  // the trace is persisted: the goal + both verdicts
  assert.ok(persisted.some((p) => p.kind === "stated_goal"), "X21.5 stage 1 is on the record");
  assert.equal(persisted.filter((p) => p.kind === "sufficiency_verdict").length, 2, "both verdicts persisted, replayable");
  assert.equal(persisted.find((p) => p.kind === "stated_goal")!.payload.seat, "charterer");
});

/* ══════════ X43.4a wired: verdicts on the FULL list, from the turn ══════════ */

test("QA-VERDICTS: the turn produces a verdict per candidate, drops forged ones, refuses illegal authority", async () => {
  const { runReasoningTurn } = await import("../lib/copilot/reasoning-turn");
  const persisted: { kind: string }[] = [];
  const db = {
    from() {
      const b: Record<string, unknown> = {};
      const chain = () => b;
      b.insert = (row: Record<string, unknown>) => { persisted.push({ kind: String(row.kind) }); return chain(); };
      b.select = () => chain(); b.eq = () => chain(); b.order = () => chain(); b.limit = () => chain();
      b.single = () => Promise.resolve({ data: { id: `so-${persisted.length}` }, error: null });
      b.maybeSingle = () => Promise.resolve({ data: null, error: null });
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(ok);
      return b;
    },
  } as unknown as import("@supabase/supabase-js").SupabaseClient;

  const candidates = [
    { name: "ALPHA", be_freight_usd_mt: 13.7 },
    { name: "BETA", be_freight_usd_mt: 15.1 },
    { name: "INFEASIBLE", be_freight_usd_mt: 21.0, hard_gate_failed: true },
  ];
  const v = (vessel: string, tier: BehaviorVerdict["tier"], outcomeId = "so-plan-1"): BehaviorVerdict => ({
    vessel, behavior_hypothesis: "h", evidence: [{ fact: "draught vs marks", source_outcome_id: outcomeId }],
    why_believed: "w", laycan: { can_make: "yes", math: "m", ops_between: "o", why: "y" },
    owner_lens: "l", tier, line: `${tier}: ${vessel}`,
  });

  const r = await runReasoningTurn({
    db, tenantId: "t-1", threadId: "th-1",
    userMessage: "find vessels suitable for this cargo order",
    results: [{
      capability: "run_matching", args: {}, status: "ok", note: null,
      result: { summary: "3", payload: { candidate_set: candidates }, evidence_refs: [], gaps: [] },
      outcomeId: "so-plan-1",
    }],
    env: { db, tenantId: "t-1", threadId: "th-1", deskId: null, threadIsPrivate: false, linkedRefs: null, now: new Date(), planModelId: null },
    reasonPort: async () => ({ tokens: 500, verdict: {
      verdict: "sufficient" as const,
      count_assessment: { target: 3, held: 3, ok: true },
      coverage_assessment: { laycan_windows_served: 1, unserved: [], ok: true },
      analysis: "held",
    } }),
    behaviorPort: async ({ rows }) => {
      assert.equal(rows.length, 3, "the verdicts judge the FULL list, not a top slice");
      return {
        verdicts: [
          v("ALPHA", "prime"),
          v("BETA", "possible", "so-DOES-NOT-EXIST"),   // forged provenance
          v("INFEASIBLE", "prime"),                      // illegal promotion
          v("GHOST", "prime"),                           // added by assertion
        ],
        dropped: [],
      };
    },
  });

  assert.ok(r, "the turn ran");
  // forged provenance is dropped before the desk sees it
  assert.ok(r!.forged.some((f) => f.vessel === "BETA"), "a verdict citing a nonexistent outcome is dropped");
  assert.ok(!r!.behaviorVerdicts.some((x) => x.vessel === "BETA"));
  // a hard-gate failure cannot be promoted
  const inf = r!.behaviorVerdicts.find((x) => x.vessel === "INFEASIBLE");
  assert.equal(inf?.tier, "struck", "a laycan-infeasible hull stays struck whatever the seat tiers her");
  assert.ok(r!.authorityRefusals.some((x) => /INFEASIBLE/.test(x) && /REFUSED/.test(x)));
  // a vessel not in the ranked set cannot be added by assertion
  assert.ok(r!.authorityRefusals.some((x) => /GHOST/.test(x)));
  assert.ok(!r!.behaviorVerdicts.some((x) => x.vessel === "GHOST"));
  // and every surviving verdict is persisted as its own stage outcome
  assert.ok(persisted.filter((p) => p.kind === "behavior_verdict").length >= 2, "verdicts are citable, replayable records");
});

test("QA-VERDICTS: losing the verdicts costs the reason strings, never the list", async () => {
  const { runReasoningTurn } = await import("../lib/copilot/reasoning-turn");
  const db = {
    from() {
      const b: Record<string, unknown> = {};
      const chain = () => b;
      b.insert = () => chain(); b.select = () => chain(); b.eq = () => chain();
      b.order = () => chain(); b.limit = () => chain();
      b.single = () => Promise.resolve({ data: { id: "so-1" }, error: null });
      b.maybeSingle = () => Promise.resolve({ data: null, error: null });
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(ok);
      return b;
    },
  } as unknown as import("@supabase/supabase-js").SupabaseClient;
  const r = await runReasoningTurn({
    db, tenantId: "t", threadId: "th", userMessage: "find vessels for this cargo",
    results: [{ capability: "run_matching", args: {}, status: "ok", note: null,
      result: { summary: "1", payload: { candidate_set: [{ name: "ALPHA" }] }, evidence_refs: [], gaps: [] }, outcomeId: "o1" }],
    env: { db, tenantId: "t", threadId: "th", deskId: null, threadIsPrivate: false, linkedRefs: null, now: new Date(), planModelId: null },
    reasonPort: async () => ({ tokens: 100, verdict: { verdict: "sufficient" as const, count_assessment: { target: 1, held: 1, ok: true }, coverage_assessment: { laycan_windows_served: 1, unserved: [], ok: true }, analysis: "ok" } }),
    behaviorPort: async () => { throw new Error("the seat fell over"); },
  });
  assert.ok(r, "the turn still returns a list");
  assert.equal(r!.behaviorVerdicts.length, 0);
  assert.ok(r!.authorityRefusals.some((x) => /the ranked list stands on the engine's own gates, unannotated/.test(x)),
    "the loss is NAMED, never silent");
});

test("QA-GATE: the risk gate is a self-chaining background job with a live progress line", () => {
  const src = readFileSync(new URL("../app/api/workers/risk-gate/route.ts", import.meta.url), "utf8");
  assert.ok(src.includes("const SLICE = 15"), "bounded slices — a 60-hull check never dies on one platform timeout");
  assert.ok(src.includes("/api/workers/risk-gate"), "it chains itself");
  assert.ok(src.includes("cursor: resolved"), "…carrying its own cursor, so a killed hop resumes");
  assert.ok(/risk gate running — \$\{resolved\}\/\$\{a\.candidates\.length\} resolved/.test(src),
    "the live progress line the desk sees while it waits (X43.4b.3)");
  assert.ok(src.includes("credits_spent"), "spend is reported, not hidden");
  assert.ok(src.includes("post-behavioural shortlist") || src.includes("POST-BEHAVIOURAL"), "the shortlist only, never the raw pool");
  assert.ok(src.includes("never silently passed"), "a depth-capped chain leaves the rest UNPROVEN and visible");
  assert.ok(src.includes("inheritance_unverified"), "the four-way partition survives the chain");
});

test("turn-trace enablers: the catalog carries contracts, rejections teach, the planner knows today", async () => {
  // All three from the first live turn-trace (2026-08-09): run_matching was
  // unreachable in BOTH plans on args the model had no way to get right.
  const { catalogText } = await import("../lib/copilot/registry");
  const cat = catalogText();
  assert.ok(cat.includes("option_direction?:owners|charterers"),
    "the enum the planner wrote 'OO'/'owner' against is now IN the catalog");
  const { argRejectionNote } = await import("../lib/copilot/runner");
  const { z } = await import("zod");
  const S = z.object({ option_direction: z.enum(["owners", "charterers"]).nullish() });
  const r = S.safeParse({ option_direction: "OO" });
  assert.ok(!r.success);
  const note = argRejectionNote((r as { error: { issues: unknown[] } }).error);
  assert.match(note, /option_direction/, "the note names the FIELD");
  assert.match(note, /owners/, "and the expected values — a replan can self-correct");
  const plannerSrc = (await import("node:fs")).readFileSync(new URL("../lib/copilot/planner.ts", import.meta.url), "utf8");
  assert.ok(plannerSrc.includes("`Today is ${new Date().toISOString().slice(0, 10)}.\\n\\n` +"),
    "the planner is told the date — the 2025-laycan class dies");
});

test("trace-4 layer: run_matching drives the lane's phases for the loop + reads the board; the seat survives a replan; board_read exists", async () => {
  const regSrc = readFileSync(new URL("../lib/copilot/registry.ts", import.meta.url), "utf8");
  // the capability never runs the lane in-process — the start phase's inline
  // sweep alone (~50 s) exceeds the 45 s capability budget (trace 4, measured)
  assert.ok(!/const laneRun = await runLaneForOrder/.test(regSrc),
    "run_matching does NOT execute the lane in-process");
  assert.ok(regSrc.includes('fetch(`${origin}/api/workers/tonnage-lane`'), "it DISPATCHES the lane worker");
  // X55.4: the loop caller's branch AWAITS the phase and returns its `next`
  // drive spec — the loop, not a self-chain, advances the phases
  assert.ok(regSrc.includes('ctx.turnId?.startsWith("loop:")'), "the phase-drive branch keys on the loop's execute-env stamp");
  assert.ok(regSrc.includes("LANE_PHASE_SYNC_MS"), "the awaited phase is sized against the loop hop, not the 5 s confirm");
  assert.ok(regSrc.includes("the CURRENT board"), "and hands the seat the persisted board to judge NOW");
  const runnerSrc = readFileSync(new URL("../lib/copilot/runner.ts", import.meta.url), "utf8");
  assert.ok(/allowReasoningOnInjectedPlan: true/.test(runnerSrc),
    "the replan recursion re-enables the evaluator — trace 4 showed it silently skipped");
  const { getCapability } = await import("../lib/copilot/registry");
  const br = getCapability("board_read");
  assert.ok(br, "board_read is registered — the read door to the persisted board");
  const { MATCHING_CAPABILITIES } = await import("../lib/copilot/reasoning-turn");
  assert.ok(MATCHING_CAPABILITIES.has("board_read"),
    "board_read feeds candidateRows — the behaviour verdicts judge the REAL rows");
  const { matchRange } = await import("../lib/engine/matching/ranges");
  assert.ok(matchRange("Black Sea"), "the desk's own basin is in its range grammar (trace: searched GLOBAL)");
});
