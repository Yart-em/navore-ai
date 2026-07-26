/**
 * Estimate PDF artifact (SOW F12): one branded page a trader can forward.
 * Every forwarded artifact is a marketing channel — and the provenance summary
 * travels with it so honesty survives the forward.
 */

import { A4, renderPdf, rightText, wrap, type PdfRule, type PdfText } from "./mini-pdf";
import type { estimate } from "@/lib/engine/voyage-v2/compose";

type EstimateOutput = ReturnType<typeof estimate>;

const COPPER: [number, number, number] = [0.8, 0.57, 0.4];
const GILD: [number, number, number] = [0.68, 0.58, 0.34];

const fm = (n: number, d = 0) =>
  (isFinite(n) ? n : 0).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const $m = (n: number, d = 0) => (n < 0 ? "-$" : "$") + fm(Math.abs(n), d);
/** nullable money (breakevens can be null at pathological inputs) — never print a fake $0 */
const $n = (n: number | null, d = 0) => (n == null ? "n/a" : $m(n, d));
const $k = (n: number) => {
  const a = Math.abs(n);
  return (n < 0 ? "-$" : "$") + (a >= 1000 ? fm(a / 1000, a >= 10000 ? 0 : 1) + "k" : fm(a, 0));
};

export function buildEstimatePdf(out: EstimateOutput, opts?: { revision?: string }): Uint8Array {
  const texts: PdfText[] = [];
  const rules: PdfRule[] = [];
  const M = A4.MARGIN;
  const W = A4.W - 2 * M;
  let y = 0;

  const st = out.input;
  const best = out.modes[out.modes.best];
  const worst = out.modes[out.modes.best === "E" ? "F" : "E"];
  const seat = st.meta.seat;

  // ---- header
  y = 56;
  texts.push({ x: M, y, text: "Navore.", size: 22, font: "bold", gray: 0.05 });
  texts.push({ x: M + 88, y, text: "VOYAGE ESTIMATE", size: 8.5, gray: 0.45 });
  texts.push(rightText(A4.W - M, y, opts?.revision ?? "AI original", { size: 8, font: "italic", gray: 0.45 }));
  y += 13;
  texts.push({
    x: M, y,
    text: `${st.meta.name} · ${st.meta.vessel} · acting for ${seat}`,
    size: 8.5, gray: 0.4,
  });
  texts.push(rightText(A4.W - M, y, `engine ${out.engine_version} · graph ${out.graph_version ?? "n/a"}`, { size: 8, gray: 0.55 }));
  y += 10;
  rules.push({ x1: M, y1: y, x2: M + W, y2: y, width: 1, gray: 0.1 });

  // ---- verdict
  y += 16;
  const verdict =
    out.modes.best === "E"
      ? `Eco steaming wins by ${$k(out.modes.E.result - out.modes.F.result)} — slower burns less than the extra days cost. ` +
        `TCE ${$m(best.tce)}/day over ${fm(best.days, 1)} days, result ${$k(best.result)}. ` +
        (seat === "charterer"
          ? `This trip carries hire up to ${$n(best.beHire)}/day; the freight breakeven at the asked hire is $${fm(best.beFreight, 2)}/mt.`
          : `Floor under the hire is ${$n(best.minHire)}/day against next-best employment.`)
      : `Full speed pays here — the extra days cost more than the fuel saves. ` +
        `TCE ${$m(best.tce)}/day over ${fm(best.days, 1)} days, result ${$k(best.result)}.`;
  for (const line of wrap(verdict, 9.5, W)) {
    texts.push({ x: M, y, text: line, size: 9.5, gray: 0.15 });
    y += 13;
  }
  y += 6;

  // ---- KPI tiles
  const tiles: [string, string, string][] = [
    [`TCE · ${out.modes.best === "E" ? "eco" : "full"}`, `${$m(best.tce)}/d`, `${fm(best.days, 1)} days`],
    ["RESULT", $k(best.result), `${$m(best.perDay)}/day`],
    ["ALL-IN COST", `$${fm(best.allIn, 2)}/mt`, "voyage + hire"],
    ["INTAKE", `${fm(out.intake.max)} mt`, out.intake.binding.includes("grain") ? "stowage-bound" : "draft-bound"],
    ["OPTIMAL SPEED", `${fm(out.sweep.best.kn, 1)} kn`, `${$m(out.sweep.best.tce)}/d at best`],
    ["MAX EXPOSURE", $k(out.cash.peak), `day ${fm(out.cash.peakD)}`],
  ];
  const tileW = (W - 5 * 8) / 6;
  for (let i = 0; i < tiles.length; i++) {
    const x = M + i * (tileW + 8);
    rules.push({ x1: x, y1: y, x2: x + tileW, y2: y, width: 0.5, gray: 0.8 });
    texts.push({ x: x + 4, y: y + 12, text: tiles[i][0], size: 6.5, gray: 0.5 });
    texts.push({ x: x + 4, y: y + 26, text: tiles[i][1], size: 13, font: "bold", gray: 0.05 });
    texts.push({ x: x + 4, y: y + 37, text: tiles[i][2], size: 6.5, gray: 0.5 });
  }
  y += 52;

  // ---- P&L table, full vs eco
  y += 8;
  texts.push({ x: M, y, text: "P&L · FULL VS ECO", size: 7.5, font: "bold", gray: 0.4 });
  y += 12;
  rules.push({ x1: M, y1: y, x2: M + W, y2: y, width: 0.5, gray: 0.75 });
  const rows: [string, (p: typeof best) => number, number?][] = [
    ["Gross freight", (p) => p.gross, 0],
    ["Net after commission", (p) => p.net, 0],
    ["Bunkers", (p) => -p.bunkers, 0],
    ["Port DAs", (p) => -p.das, 0],
    ["Canal & transit", (p) => -p.transit, 0],
    ["Security stack", (p) => -p.security, 0],
    ["EU emissions (ETS+FuelEU)", (p) => -(p.ets + p.fueleu), 0],
    ["Opex & misc", (p) => -p.opex, 0],
    ["Hire & terms", (p) => -p.hire, 0],
  ];
  const colX = [M, A4.W - M - 130, A4.W - M];
  texts.push({ x: colX[1], y: y + 11, text: "FULL", size: 7, font: "bold", gray: 0.4 });
  texts.push({ x: colX[2], y: y + 11, text: "ECO", size: 7, font: "bold", gray: 0.4 });
  y += 18;
  for (const [label, f, dec] of rows) {
    texts.push({ x: colX[0], y, text: label, size: 8.5, gray: 0.2 });
    texts.push({ x: colX[1], y, text: $k(f(out.modes.F)), size: 8.5, gray: 0.1 });
    texts.push({ x: colX[2], y, text: $k(f(out.modes.E)), size: 8.5, gray: 0.1 });
    y += 12.5;
  }
  rules.push({ x1: M, y1: y - 6, x2: M + W, y2: y - 6, width: 0.8, gray: 0.3 });
  texts.push({ x: colX[0], y: y + 6, text: "Voyage result", size: 9, font: "bold", gray: 0.05 });
  texts.push({ x: colX[1], y: y + 6, text: $k(out.modes.F.result), size: 9, font: "bold", gray: 0.05 });
  texts.push({ x: colX[2], y: y + 6, text: $k(out.modes.E.result), size: 9, font: "bold", gray: 0.05 });
  y += 22;
  for (const [label, f] of [
    ["TCE", (p: typeof best) => `${$m(p.tce)}/d`],
    ["Breakeven hire (charterer max)", (p: typeof best) => `${$n(p.beHire)}/d`],
    ["Min hire (owner floor)", (p: typeof best) => `${$n(p.minHire)}/d`],
  ] as [string, (p: typeof best) => string][]) {
    texts.push({ x: colX[0], y, text: label, size: 8.5, gray: 0.35 });
    texts.push({ x: colX[1], y, text: f(out.modes.F), size: 8.5, gray: 0.25 });
    texts.push({ x: colX[2], y, text: f(out.modes.E), size: 8.5, gray: 0.25 });
    y += 12.5;
  }

  // ---- itinerary
  y += 10;
  texts.push({ x: M, y, text: "ITINERARY", size: 7.5, font: "bold", gray: 0.4 });
  y += 12;
  rules.push({ x1: M, y1: y, x2: M + W, y2: y, width: 0.5, gray: 0.75 });
  y += 6;
  for (const r of st.rows) {
    const bits = [r.port, r.purpose, r.nm ? `${fm(r.nm)} nm` : null, r.qty ? `${fm(r.qty)} mt @ ${fm(r.rate)}/d` : null, r.da ? `DA ${$k(r.da)}` : null]
      .filter(Boolean)
      .join("  ·  ");
    texts.push({ x: M, y, text: bits, size: 8, gray: 0.25 });
    y += 11.5;
  }

  // ---- provenance footer
  y = A4.H - 64;
  rules.push({ x1: M, y1: y, x2: M + W, y2: y, width: 0.5, gray: 0.75 });
  y += 11;
  const flagEntries = Object.entries(st.flags ?? {});
  const sourced = flagEntries.filter(([, f]) => f.source === "sourced").length;
  const assumed = flagEntries.filter(([, f]) => f.source === "assumed").length;
  texts.push({
    x: M, y,
    text: `Provenance: ${sourced} input families sourced, ${assumed} assumed — every number on this page is reproducible from the stamped inputs.`,
    size: 7, gray: 0.45,
  });
  y += 10;
  texts.push({
    x: M, y,
    text: `Navore voyage estimate · engine ${out.engine_version} · routing graph ${out.graph_version ?? "n/a"} · deterministic — same inputs, same numbers.`,
    size: 7, gray: 0.55,
  });
  texts.push(rightText(A4.W - M, y, "navore.ai", { size: 7.5, font: "italic", rgb: COPPER }));

  return renderPdf(texts, rules);
}
