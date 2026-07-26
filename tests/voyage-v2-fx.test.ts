/**
 * FX tests (SOW F6): dated conversion math, fail-loud on missing rate.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { convert, fetchFxRate, FxError } from "../lib/engine/voyage-v2/fx";
import { estimate } from "../lib/engine/voyage-v2/compose";
import { alicia } from "../lib/engine/voyage-v2/fixtures";
import type { FxRate } from "../lib/engine/voyage-v2/fx";

const EUR: FxRate = { from_ccy: "EUR", to_ccy: "USD", rate: 1.08, date: "2026-07-25", source: "test" };

test("conversion is exact multiplication with the dated rate", () => {
  assert.equal(convert(100, EUR), 108);
  assert.equal(convert(1, EUR), 1.08);
});

test("non-USD estimates carry USD equivalents with the rate stamped", () => {
  const st = alicia();
  st.fx_ccy = "EUR";
  const out = estimate(st, { fx: EUR });
  assert.ok(out.fx);
  assert.equal(out.fx!.currency, "EUR");
  assert.equal(out.fx!.rate.date, "2026-07-25");
  const best = out.modes[out.modes.best];
  assert.ok(Math.abs(out.fx!.usd.tce - best.tce * 1.08) < 1e-9);
  assert.ok(Math.abs(out.fx!.usd.gross - best.gross * 1.08) < 1e-9);
});

test("USD inputs carry no fx block (identity, no noise)", () => {
  const out = estimate(alicia());
  assert.equal(out.fx, undefined);
});

test("missing or wrong rate fails loud — never an invented conversion", () => {
  const st = alicia();
  st.fx_ccy = "EUR";
  assert.throws(() => estimate(st), FxError);
  assert.throws(() => estimate(st, { fx: { from_ccy: "GBP", to_ccy: "USD", rate: 1.2, date: "2026-07-25", source: "t" } }), FxError);
  assert.throws(() => estimate(st, { fx: { ...EUR, rate: 0 } }), FxError);
});
