/**
 * Oil feeds tests (SOW F7): chart parsing + week-delta math, fixture-driven.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseChartSeries, seriesToFeed } from "../lib/signals/market-feeds";

const DAY = 86400;

const fixture = (() => {
  const t0 = Date.parse("2026-07-01T00:00:00Z") / 1000;
  const ts = Array.from({ length: 20 }, (_, i) => t0 + i * DAY);
  const closes = ts.map((_, i) => (i === 12 ? null : 70 + i * 0.5));
  return {
    chart: {
      result: [
        {
          timestamp: ts,
          indicators: { quote: [{ close: closes }] },
        },
      ],
    },
  };
})();

test("chart JSON parses to dated closes, nulls dropped", () => {
  const s = parseChartSeries(fixture);
  assert.equal(s.length, 19);
  assert.equal(s[0].at, "2026-07-01");
  assert.equal(s[0].close, 70);
  assert.ok(s.every((p) => p.close > 0));
});

test("the feed is latest vs ~week-ago, delta in pct, dated", () => {
  const s = parseChartSeries(fixture);
  const f = seriesToFeed("BZ=F", "Brent front future", s);
  assert.ok(f);
  const last = s[s.length - 1];
  const cutoff = Date.parse(last.at) - 6 * 86400_000;
  const weekAgo = [...s].reverse().find((p) => Date.parse(p.at) <= cutoff)!;
  assert.equal(f!.last, last.close);
  assert.equal(f!.week_ago, weekAgo.close);
  assert.ok(Math.abs(f!.delta_pct - ((last.close - weekAgo.close) / weekAgo.close) * 100) < 0.01);
  assert.equal(f!.as_of, last.at);
});

test("a too-short series yields no feed — never a fabricated number", () => {
  assert.equal(seriesToFeed("CL=F", "WTI", [{ at: "2026-07-20", close: 80 }]), null);
  assert.equal(seriesToFeed("CL=F", "WTI", []), null);
});
