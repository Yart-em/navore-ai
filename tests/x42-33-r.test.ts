/**
 * X42.33(r) — enrichment spends BY BOARD VALUE, and the `company-known`
 * status triggers the X42.16 people-search producer. The run took all 135
 * contactless hulls equally and gave the almost-reachable ones nothing.
 *
 * Plus the (p) call-site contract: the lane must scope the implied-idea read
 * to the tenant and hand it the distance it needs to scale by.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../lib/engine/matching/lane-run.ts", import.meta.url), "utf8")
  // X43.1: the lane orchestration moved out of the Next route into this
  // engine module so chat executes the same path in-process; the route is
  // now a thin adapter and these pins follow the behaviour, not the door.
  + readFileSync(new URL("../app/api/workers/tonnage-lane/route.ts", import.meta.url), "utf8");

test("X42.33(r): the ladder queue is ORDERED by breakeven, not first-come", () => {
  assert.ok(src.includes("byBoardValue"), "a board-value comparator exists");
  assert.ok(/be_freight_usd_mt \?\? Infinity/.test(src), "an unpriced hull sorts LAST, never first");
  assert.ok(/\.sort\(\(a, b\) => byBoardValue\(a\.c, b\.c\)\)/.test(src), "the zero-lane queue is sorted by it");
  assert.ok(src.includes("ordered by board value"), "the dispatch detail says so — the desk can audit the spend");
});

test("X42.33(r): `company-known` TRIGGERS people-search — the almost-reachable stop getting nothing", () => {
  assert.ok(src.includes('x.lane.status === "company-known"'), "the company-known status is selected on");
  assert.ok(src.includes("/api/workers/enrich-contacts"), "it fires the enrichment pipeline (X42.16 lives inside it)");
  assert.ok(src.includes("ckCompanyIds"), "the known companies are what it sends — the domain rides the company row");
  assert.ok(
    src.includes("x.lane.company_ids.length > 0"),
    "a company-known row with no company id has nothing to search on and is not dispatched",
  );
});

test("X42.33(r): the company batch is deduped but KEEPS board order", () => {
  assert.ok(/if \(!ckCompanyIds\.includes\(id\)\) ckCompanyIds\.push\(id\)/.test(src),
    "duplicates collapse without re-sorting — the best breakeven's company stays first");
  assert.ok(src.includes("ckCompanyIds.slice(0, 25)"), "the pipeline's 25-company ceiling is respected");
  assert.ok(/companyKnown[\s\S]{0,200}\.sort\(\(a, b\) => byBoardValue/.test(src),
    "the company-known list is board-ordered BEFORE the dedupe walks it");
});

test("X42.33(r): the people-search dispatch is reported SEPARATELY from the ladder's", () => {
  assert.ok(src.includes("people_search_dispatch"), "the audit log carries its own field");
  assert.ok(src.includes("people_search: peopleSearchDispatch"), "so does the response");
  assert.ok(src.includes("people-search enqueue FAILED"), "a failed enqueue is named, never silent");
});

test("X42.33(p) call site: the implied-idea read is TENANT-SCOPED and distance-aware", () => {
  assert.ok(/marketImpliedIdea\(db, \{[\s\S]{0,400}tenant_id,/.test(src),
    "tenant_id is passed — the evidence and vault planes are per-desk");
  assert.ok(/order_nm: ladenNm/.test(src), "the order's laden distance feeds the distance scaling");
  assert.ok(/order_qty_mt: order\.qty_mt/.test(src), "the stem feeds the parcel scaling");
  assert.ok(src.includes("deskIdea(order.freight_idea_usd_mt)"), "the desk's own number is labelled DESK");
});

test("X42.33(p) call site: an unpriceable board says COST-RANKED, never a silent unpriced list", () => {
  assert.ok(src.includes("COST-RANKED"), "the fallback names what the ranking actually is");
  assert.ok(src.includes("the gap is the answer"), "and why there is no rate to clear against");
});

test("X42.33(p) call site: the idea is derived AFTER the laden leg is known", () => {
  // the laden leg is now computed via coordinate-snap refs (a gazetteer
  // discharge port is routable only that way), so track the assignment, not
  // the old bare-code call it replaced
  const laden = src.indexOf("ladenNm = routeNm(loadRef as PortRef, dischRef as PortRef)");
  const idea = src.indexOf("marketImpliedIdea(db, {");
  assert.ok(laden > 0 && idea > 0, "both sites exist");
  assert.ok(laden < idea, "distance scaling cannot run before the distance is computed");
});
