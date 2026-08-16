/**
 * X51.6 team task 3 — WHAT A CHARTERING MANAGER ALREADY KNOWS.
 *
 * "The desk band table (pmx/smx/hmax/… → dwt windows) and the cargo SF table
 * become injected reference blocks — the seat resolves from them, never asks."
 *
 * The defect this repeals is the corn-ask field case: the seat replied
 * "confirm and register" over a question every broker on the desk answers
 * without thinking. `pmx` names the Panamax band. Corn stows around 48–50
 * cuft/mt. Neither is a fork the principal must decide, and asking is a failed
 * run by definition (X51.6: act first, ask by exception).
 *
 * These are DISCOVERY defaults, and the distinction is load-bearing: they gate
 * the search, so the seat fills them and NAMES them as assumed. They are never
 * quietly authoritative — a stated stem, a stated SF or a desk correction wins,
 * and the assumption rides the order so the desk can correct by exception.
 *
 * The dwt windows here are the desk's TRADE shorthand, which is a wider and
 * fuzzier thing than the engine's classifier bands (`TRIM_BANDS` in
 * x40-config): the classifier decides whether a hull's draught reading is
 * interpretable, this decides which hulls a broker would even look at. Both
 * exist on purpose; where they disagree the engine's own gate wins on a
 * per-hull verdict and this only ever shapes the search.
 */

/** Bump with any edit — the seat's reference data is prompt surface. */
export const LOOP_REFERENCE_VERSION = "x51.6-2026-08-16";

export interface BandRow {
  /** what a desk actually types */
  words: string[];
  label: string;
  min_dwt: number;
  max_dwt: number;
  note?: string;
}

/**
 * The desk band table. Ranges are deliberately generous at the seams — a
 * 63,000 dwt hull answers to "supra" and to "ultra" depending on who is
 * speaking, and a discovery filter that splits them loses real candidates.
 */
export const BAND_TABLE: BandRow[] = [
  { words: ["coaster", "sea-river", "seariver"], label: "coaster / sea-river", min_dwt: 2_000, max_dwt: 10_000, note: "river-capable; the draft limit usually binds before the band does" },
  { words: ["hmax", "handymax"], label: "handymax", min_dwt: 35_000, max_dwt: 45_000 },
  { words: ["handy", "handysize", "hsz"], label: "handysize", min_dwt: 10_000, max_dwt: 40_000, note: "geared by default on this desk" },
  { words: ["smx", "supra", "supramax"], label: "supramax", min_dwt: 50_000, max_dwt: 60_000, note: "geared; the workhorse band" },
  { words: ["umx", "ultra", "ultramax"], label: "ultramax", min_dwt: 60_000, max_dwt: 66_000, note: "geared; overlaps supra at the bottom seam" },
  { words: ["pmx", "panamax"], label: "panamax", min_dwt: 65_000, max_dwt: 82_000, note: "gearless; the Panama beam heritage, not a canal requirement" },
  { words: ["kmx", "kamsarmax", "kamsar"], label: "kamsarmax", min_dwt: 80_000, max_dwt: 85_000, note: "Kamsar LOA 229 m — a Panamax subset, not a separate trade" },
  { words: ["post-panamax", "postpanamax"], label: "post-panamax", min_dwt: 85_000, max_dwt: 100_000 },
  { words: ["cape", "capesize"], label: "capesize", min_dwt: 100_000, max_dwt: 210_000 },
];

/** The dwt window a size word names, or null when the word is not a band. */
export function bandFor(word: string): BandRow | null {
  const w = word.trim().toLowerCase().replace(/[^a-z-]/g, "");
  if (!w) return null;
  return BAND_TABLE.find((b) => b.words.includes(w)) ?? null;
}

export interface StowageRow {
  cargo: string[];
  label: string;
  /** cubic feet per metric tonne, the desk's working range */
  sf_min: number;
  sf_max: number;
  note?: string;
}

/**
 * The cargo stowage table. A stated SF on the order always wins; this exists
 * so that a missing one is an ASSUMPTION the board carries, never a question
 * that stops the search.
 */
export const STOWAGE_TABLE: StowageRow[] = [
  { cargo: ["corn", "maize"], label: "corn / maize", sf_min: 48, sf_max: 50 },
  { cargo: ["wheat"], label: "wheat", sf_min: 45, sf_max: 48 },
  { cargo: ["soybeans", "soya", "soyabeans", "beans"], label: "soybeans", sf_min: 48, sf_max: 52 },
  { cargo: ["barley"], label: "barley", sf_min: 50, sf_max: 54 },
  { cargo: ["sunflower", "sunflower seed", "sunseed"], label: "sunflower seed", sf_min: 70, sf_max: 80, note: "light and cubic-bound — the hold, not the deadweight, is the limit" },
  { cargo: ["sunflower meal", "sunmeal", "meal"], label: "sunflower / soya meal", sf_min: 55, sf_max: 65 },
  { cargo: ["rapeseed", "canola"], label: "rapeseed", sf_min: 50, sf_max: 55 },
  { cargo: ["iron ore", "ore"], label: "iron ore", sf_min: 12, sf_max: 18, note: "deadweight-bound; the holds are never full" },
  { cargo: ["coal", "steam coal", "thermal coal"], label: "coal", sf_min: 42, sf_max: 48 },
  { cargo: ["clinker"], label: "clinker", sf_min: 23, sf_max: 27 },
  { cargo: ["cement"], label: "cement", sf_min: 22, sf_max: 26 },
  { cargo: ["fertiliser", "fertilizer", "urea", "dap", "map"], label: "fertiliser (urea/DAP)", sf_min: 42, sf_max: 50 },
  { cargo: ["scrap", "hms"], label: "steel scrap (HMS)", sf_min: 45, sf_max: 60, note: "wide by grade — a stated SF matters more here than anywhere" },
  { cargo: ["salt"], label: "salt", sf_min: 28, sf_max: 33 },
  { cargo: ["sugar", "raw sugar"], label: "raw sugar", sf_min: 43, sf_max: 48 },
  { cargo: ["bauxite"], label: "bauxite", sf_min: 24, sf_max: 33 },
];

/** The working SF for a cargo text, with the range it came from. */
export function stowageFor(cargoText: string): { row: StowageRow; sf: number } | null {
  const t = cargoText.trim().toLowerCase();
  if (!t) return null;
  // The LONGEST MATCHING ALIAS wins — not the longest alias in the row.
  // Sorting rows by their longest alias put "sunflower seed" and "sunflower
  // meal" on a tie, so meal resolved as seed: a 70-80 SF against a 55-65 one,
  // which is the difference between a cubic-bound hull and a deadweight one.
  let best: { row: StowageRow; alias: string } | null = null;
  for (const row of STOWAGE_TABLE) {
    for (const alias of row.cargo) {
      if (t.includes(alias) && (best == null || alias.length > best.alias.length)) best = { row, alias };
    }
  }
  if (!best) return null;
  return { row: best.row, sf: Math.round(((best.row.sf_min + best.row.sf_max) / 2) * 10) / 10 };
}

/** The band block, as the seat sees it. */
export function bandTableText(): string {
  return [
    "SIZE WORDS → DWT BANDS (the desk's table; the band IS the discovery filter — a stated stem inside it confirms it, a missing stem does not block it):",
    ...BAND_TABLE.map((b) => `  ${b.words.join(" / ")} → ${b.label} ${b.min_dwt.toLocaleString()}–${b.max_dwt.toLocaleString()} dwt${b.note ? ` (${b.note})` : ""}`),
  ].join("\n");
}

/** The stowage block, as the seat sees it. */
export function stowageTableText(): string {
  return [
    "CARGO → STOWAGE FACTOR (cuft/mt; a stated SF on the order always wins — an assumed one is NAMED on the board, never waited for):",
    ...STOWAGE_TABLE.map((s) => `  ${s.label} → ${s.sf_min}–${s.sf_max}${s.note ? ` (${s.note})` : ""}`),
  ].join("\n");
}
