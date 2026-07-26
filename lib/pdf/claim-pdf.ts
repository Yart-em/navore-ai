/**
 * Demurrage claim PDF (SOW F11/F12): the claim letter as a branded artifact —
 * every deduction line linked to its SoF region [R] and weather record.
 */

import { A4, renderPdf, rightText, wrap, type PdfRule, type PdfText } from "./mini-pdf";
import type { DemurrageClaim } from "@/lib/engine/laytime/claim";

const fm = (n: number, d = 0) =>
  (isFinite(n) ? n : 0).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const $m = (n: number, d = 0) => (n < 0 ? "-$" : "$") + fm(Math.abs(n), d);
const COPPER: [number, number, number] = [0.8, 0.57, 0.4];

export function buildClaimPdf(claim: DemurrageClaim): Uint8Array {
  const texts: PdfText[] = [];
  const rules: PdfRule[] = [];
  const M = A4.MARGIN;
  const W = A4.W - 2 * M;
  let y = 56;

  texts.push({ x: M, y, text: "Navore.", size: 22, font: "bold", gray: 0.05 });
  texts.push({ x: M + 88, y, text: claim.demurrage_usd != null && claim.demurrage_usd > 0 ? "DEMURRAGE CLAIM" : "LAYTIME STATEMENT", size: 8.5, gray: 0.45 });
  texts.push(rightText(A4.W - M, y, claim.engine, { size: 8, gray: 0.5 }));
  y += 13;
  texts.push({
    x: M, y,
    text: `${claim.vessel ?? "—"} · ${claim.port ?? "—"} · ${fm(claim.cargo_qty_mt)} mt · ${claim.terms_summary}`,
    size: 8.5, gray: 0.4,
  });
  y += 10;
  rules.push({ x1: M, y1: y, x2: M + W, y2: y, width: 1, gray: 0.1 });

  // ---- laytime summary tiles
  y += 14;
  const L = claim.laytime;
  const tiles: [string, string][] = [
    ["ALLOWED", `${fm(L.allowed_hours, 1)} h`],
    ["USED", `${fm(L.used_hours, 1)} h`],
    ["BALANCE", `${fm(L.balance_hours, 1)} h`],
    ["EXCLUDED", `${fm(L.excluded_hours, 1)} h`],
    ["INTERRUPTIONS", `${fm(L.interruption_hours, 1)} h`],
  ];
  const tileW = (W - 4 * 8) / 5;
  tiles.forEach(([k, v], i) => {
    const x = M + i * (tileW + 8);
    rules.push({ x1: x, y1: y, x2: x + tileW, y2: y, width: 0.5, gray: 0.8 });
    texts.push({ x: x + 4, y: y + 11, text: k, size: 6.5, gray: 0.5 });
    texts.push({ x: x + 4, y: y + 24, text: v, size: 12, font: "bold", gray: 0.05 });
  });
  y += 38;
  texts.push({
    x: M, y,
    text: `Laytime from ${L.laytime_from.slice(0, 16).replace("T", " ")}Z to ${L.laytime_to.slice(0, 16).replace("T", " ")}Z`,
    size: 8, gray: 0.4,
  });

  // ---- audit lines, [R] = backed by SoF image region(s)
  y += 16;
  texts.push({ x: M, y, text: "CALCULATION · EVERY LINE LINKED TO ITS EVIDENCE", size: 7.5, font: "bold", gray: 0.4 });
  y += 12;
  rules.push({ x1: M, y1: y, x2: M + W, y2: y, width: 0.5, gray: 0.75 });
  y += 6;
  for (const line of claim.lines) {
    const marker = line.source_regions?.length ? " [R]" : "";
    for (const w of wrap(line.text + marker, 8, W - 14)) {
      texts.push({ x: M, y, text: w, size: 8, gray: 0.25 });
      y += 10.5;
    }
  }

  // ---- weather corroboration
  if (claim.weather_records.length) {
    y += 8;
    texts.push({ x: M, y, text: "WEATHER RECORD (Open-Meteo marine archive)", size: 7.5, font: "bold", gray: 0.4 });
    y += 12;
    for (const w of claim.weather_records) {
      for (const r of w.records) {
        texts.push({
          x: M, y,
          text: `${r.date} · ${w.interruption} · max wave ${r.wave_height_max_m != null ? fm(r.wave_height_max_m, 1) + " m" : "n/a"}`,
          size: 8, gray: 0.3,
        });
        y += 10.5;
      }
    }
  }

  // ---- amount + provenance
  y = A4.H - 92;
  rules.push({ x1: M, y1: y, x2: M + W, y2: y, width: 0.8, gray: 0.2 });
  y += 14;
  if (claim.demurrage_usd != null && claim.demurrage_usd > 0) {
    texts.push({ x: M, y, text: "DEMURRAGE DUE", size: 9, font: "bold", gray: 0.05 });
    texts.push(rightText(A4.W - M, y, $m(claim.demurrage_usd), { size: 14, font: "bold", rgb: COPPER }));
  } else if (claim.despatch_usd != null && claim.despatch_usd > 0) {
    texts.push({ x: M, y, text: "DESPATCH DUE", size: 9, font: "bold", gray: 0.05 });
    texts.push(rightText(A4.W - M, y, $m(claim.despatch_usd), { size: 14, font: "bold", rgb: COPPER }));
  } else {
    texts.push({ x: M, y, text: "LAYTIME IN BALANCE — no demurrage or despatch", size: 9, gray: 0.2 });
  }
  y += 20;
  texts.push({
    x: M, y,
    text: "Provenance: events from two-family SoF OCR ([R] = image region on file) · laytime engine deterministic · weather from Open-Meteo archive.",
    size: 7, gray: 0.5,
  });
  texts.push(rightText(A4.W - M, y, "navore.ai", { size: 7.5, font: "italic", rgb: COPPER }));

  return renderPdf(texts, rules);
}
