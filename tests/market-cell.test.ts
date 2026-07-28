import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveRegion, dwtToClass, laneKey, resolveCell, type CellMaps } from "../lib/market-cells";

// ---------- resolveRegion: free text → basin, never a guess ----------

test("resolveRegion maps ports and broker shorthand to basins", () => {
  assert.equal(resolveRegion("Santos"), "ECSA");
  assert.equal(resolveRegion("recalada"), "ECSA");
  assert.equal(resolveRegion("UP RIVER"), "ECSA");
  assert.equal(resolveRegion("USG"), "USG");
  assert.equal(resolveRegion("us gulf"), "USG");
  assert.equal(resolveRegion("Rotterdam"), "Continent");
  assert.equal(resolveRegion("ARA"), "Continent");
  assert.equal(resolveRegion("Odesa"), "Black Sea");
  assert.equal(resolveRegion("Odessa"), "Black Sea");
  assert.equal(resolveRegion("CJK"), "Far East");
  assert.equal(resolveRegion("Qingdao"), "Far East");
  assert.equal(resolveRegion("Singapore"), "SE Asia");
  assert.equal(resolveRegion("Jebel Ali"), "MEG");
  assert.equal(resolveRegion("Kandla"), "WCI");
  assert.equal(resolveRegion("Richards Bay"), "South Africa");
});

test("resolveRegion normalizes punctuation, case, and 'port of' prefixes", () => {
  assert.equal(resolveRegion("Port of Santos"), "ECSA");
  assert.equal(resolveRegion("NEW-ORLEANS"), "USG");
  assert.equal(resolveRegion("st. petersburg"), "Baltic");
});

test("resolveRegion tolerates one extra token but never fuzzy-guesses", () => {
  assert.equal(resolveRegion("Santos Brazil"), "ECSA");   // trailing token dropped
  assert.equal(resolveRegion("1sp Santos"), "ECSA");      // leading token dropped
  assert.equal(resolveRegion("somewhere unknown"), null);
  assert.equal(resolveRegion("Santosville"), null);       // no substring matching
  assert.equal(resolveRegion(""), null);
  assert.equal(resolveRegion(null), null);
  assert.equal(resolveRegion(undefined), null);
});

test("resolveRegion returns null on AMBIGUOUS two-port input, never an order-dependent guess (#20)", () => {
  // both ends resolve to DIFFERENT regions → ambiguous → null, regardless of order
  assert.equal(resolveRegion("santos rotterdam"), null);
  assert.equal(resolveRegion("rotterdam santos"), null);
  // one end resolves → that region; both agree → that region
  assert.equal(resolveRegion("santos xyz"), "ECSA");
  assert.equal(resolveRegion("xyz santos"), "ECSA");
});

// ---------- dwtToClass: beachhead buckets only ----------

test("dwtToClass buckets beachhead classes and refuses the rest", () => {
  assert.equal(dwtToClass(56_800), "supramax");
  assert.equal(dwtToClass(63_500), "ultramax");
  assert.equal(dwtToClass(82_000), "panamax");
  assert.equal(dwtToClass(50_000), "supramax"); // inclusive lower bound
  assert.equal(dwtToClass(60_000), "ultramax"); // boundary belongs to the larger class
  assert.equal(dwtToClass(85_000), "panamax");  // kamsarmax cap
  assert.equal(dwtToClass(33_400), null);       // handysize: out of beachhead
  assert.equal(dwtToClass(180_000), null);      // capesize: out of beachhead
  assert.equal(dwtToClass(null), null);
  assert.equal(dwtToClass(NaN), null);
});

// ---------- resolveCell: most specific grain wins, loudly degradable ----------

const MAPS: CellMaps = {
  byLane: new Map([
    [laneKey("supramax", "ECSA", "Continent"), 101],
    [laneKey("supramax", "USG", "Far East"), 102],
  ]),
  byClass: new Map([["supramax", 1], ["ultramax", 2]]),
};

test("resolveCell prefers the lane cell when class and both basins resolve", () => {
  assert.deepEqual(resolveCell(MAPS, "supramax", "Santos", "Rotterdam"), { cellId: 101, grain: "lane" });
  assert.deepEqual(resolveCell(MAPS, "supramax", "nola", "qingdao"), { cellId: 102, grain: "lane" });
});

test("resolveCell falls back to class grain when the lane is unseeded or ports unmapped", () => {
  // basins resolve but lane not seeded
  assert.deepEqual(resolveCell(MAPS, "supramax", "Santos", "Kandla"), { cellId: 1, grain: "class" });
  // port text unmapped
  assert.deepEqual(resolveCell(MAPS, "supramax", "mystery port", "Rotterdam"), { cellId: 1, grain: "class" });
  // one leg missing entirely (open tonnage often has no discharge)
  assert.deepEqual(resolveCell(MAPS, "supramax", "Santos", null), { cellId: 1, grain: "class" });
  // class exists in lanes but not in class map → still class-null result
  assert.deepEqual(resolveCell(MAPS, "ultramax", "Santos", "Rotterdam"), { cellId: 2, grain: "class" });
});

test("resolveCell returns null only when even the class is unknown", () => {
  assert.equal(resolveCell(MAPS, null, "Santos", "Rotterdam"), null);
  assert.equal(resolveCell(MAPS, "capesize", "Santos", "Rotterdam"), null);
});

test("diacritics fold: resolveRegion(Constanța) → Black Sea", () => {
  assert.equal(resolveRegion("Constanța"), "Black Sea");
  assert.equal(resolveRegion("Constanta"), "Black Sea");
});
