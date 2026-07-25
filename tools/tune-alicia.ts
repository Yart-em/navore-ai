/** Tune probe for the ALICIA fixture — prints gated outputs vs reference. */
import { estimate } from "@/lib/engine/voyage-v2/compose";
import { alicia } from "@/lib/engine/voyage-v2/fixtures";

const TARGET = {
  intake: 55608,
  seaF: 13.38, seaE: 14.5,
  port: 14.34,
  durF: 27.72, durE: 28.84,
  tceF: 36282, tceE: 35975,
  netF: -2318, netE: 5446,
  emisF: 67908, emisE: 62239,
};

const out = estimate(alicia());
const F = out.modes.F, E = out.modes.E;
const rows: [string, number, number][] = [
  ["intake", out.intake.max, TARGET.intake],
  ["sea full", F.seaD, TARGET.seaF],
  ["sea eco", E.seaD, TARGET.seaE],
  ["port", F.portD, TARGET.port],
  ["dur full", F.days, TARGET.durF],
  ["dur eco", E.days, TARGET.durE],
  ["tce full", F.tce, TARGET.tceF],
  ["tce eco", E.tce, TARGET.tceE],
  ["net full", F.result, TARGET.netF],
  ["net eco", E.result, TARGET.netE],
  ["emissions full", F.ets + F.fueleu, TARGET.emisF],
  ["emissions eco", E.ets + E.fueleu, TARGET.emisE],
];
for (const [k, got, want] of rows) {
  const pct = ((got - want) / Math.abs(want)) * 100;
  console.log(`${k.padEnd(15)} got ${got.toFixed(2).padStart(12)}  want ${String(want).padStart(8)}  ${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`);
}
console.log("\nbreakdown full:", {
  bunkers: Math.round(F.bunkers), das: F.das, ets: Math.round(F.ets), fueleu: Math.round(F.fueleu),
  opex: Math.round(F.opex), voyage: Math.round(F.voyage), net: Math.round(F.net), hire: Math.round(F.hire),
});
console.log("breakdown eco:", {
  bunkers: Math.round(E.bunkers), das: E.das, ets: Math.round(E.ets), fueleu: Math.round(E.fueleu),
  opex: Math.round(E.opex), voyage: Math.round(E.voyage), hire: Math.round(E.hire),
});
console.log("fuel full:", { fo: F.fo.toFixed(1), mgo: F.mgo.toFixed(1) });
console.log("fuel eco:", { fo: E.fo.toFixed(1), mgo: E.mgo.toFixed(1) });
