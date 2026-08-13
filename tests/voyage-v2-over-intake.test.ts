/**
 * The ELIAS over-intake regression (2026-08-11, session copilot).
 *
 * PriceResult's per-mt lines divided by c.qty — the REQUESTED commercial
 * quantity — instead of the effective loaded cargo. Live case: MV ELIAS
 * Tuapse→Alexandria, requested 30,000 mt against a stowage-bound intake of
 * 25,346 mt: server beFreight $26.52/mt vs the true $31.39/mt (validated
 * against the tct.html v2.1 prototype seeded with the loaded figure);
 * fixing at the understated number books a −$120k voyage. The proof of the
 * divisor was arithmetic: 775,829 / 0.975 / 30,000 = 26.52 exactly.
 *
 * Doctrine: gross, all-in and breakeven are earned on what she LIFTS —
 * min(requested, intake max) — never on what was asked.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { alicia } from "../lib/engine/voyage-v2/fixtures";
import { modes, intake } from "../lib/engine/voyage-v2/engine";
import type { EstimateInput } from "../lib/engine/voyage-v2/types";

const overIntake = (): EstimateInput => {
  const st = alicia();
  st.c.qty = st.c.qty + 100_000; // far above ALICIA's ~55.6k stowage-bound max
  return st;
};

test("over-intake: beFreight divides by the LOADED cargo, and the P&L closes on it", () => {
  const st = overIntake();
  const ik = intake(st);
  assert.ok(ik.over_intake, "the fixture must actually exceed intake");
  const loaded = ik.max;
  for (const mode of [modes(st).F, modes(st).E]) {
    assert.ok(Math.abs(mode.loadedQty - loaded) < 1, "loadedQty is the intake max, not the ask");
    // the repro from the live case: at freight = beFreight the voyage closes
    // to ~zero ONLY when the divisor is the loaded cargo
    const closes = mode.beFreight * loaded * (1 - mode.commPct) - (mode.voyage + mode.hire);
    assert.ok(Math.abs(closes) < 1, `beFreight × loaded × (1−comm) must equal voyage+hire (off by ${closes.toFixed(2)})`);
    // and the OLD arithmetic (divide by requested) must NOT hold
    const oldBe = (mode.voyage + mode.hire) / (st.c.qty * (1 - mode.commPct));
    assert.ok(mode.beFreight > oldBe * 1.5, "the requested-qty divisor understates the breakeven — the bug's signature");
    // gross is earned on loaded cargo too
    assert.ok(Math.abs(mode.gross - loaded * st.c.freight) < 1, "gross = loaded × freight, never requested × freight");
    // all-in per mt rides the same divisor
    assert.ok(Math.abs(mode.allIn - (mode.voyage + mode.hire) / loaded) < 0.01, "allIn divides by loaded");
  }
});

test("under-intake orders are untouched: loaded == requested and the golden math stands", () => {
  const st = alicia(); // ALICIA's qty is below her intake max
  const ik = intake(st);
  assert.ok(!ik.over_intake);
  const m = modes(st).F;
  assert.equal(m.loadedQty, st.c.qty);
  assert.ok(Math.abs(m.gross - st.c.qty * st.c.freight) < 1);
});

test("degenerate particulars (intake max 0) keep the commercial qty — a missing vessel never zeroes the P&L", () => {
  const st = alicia();
  st.v.dwt = 0; st.v.grain = 0; // no particulars → intake max 0
  const m = modes(st).F;
  assert.equal(m.loadedQty, st.c.qty, "no-intake inputs fall back to the stated qty, loudly wrong is worse than priced");
});
