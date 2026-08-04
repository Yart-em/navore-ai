/**
 * X41 — the coordinate doctrine, as pure rules. A freight rate is a POINT IN
 * COORDINATE SPACE; everything here keeps the coordinates attached, refuses
 * silent proxying, and competes only at matching coordinates.
 *
 *   - verbatimCheck: numeric fidelity is a STRING check, not a model check
 *   - evidenceTier: the X39.2-mirroring hierarchy, with derived_estimate
 *     BELOW sentiment — a triangulation is not an observation
 *   - parseEffectiveWindow: "week 31" → the week COVERED, never receipt date
 *   - decayStatus: decay from window END, by volatility class
 *   - retrieve: exact-coordinate rows by tier; on a miss, the nearest row
 *     WITH its coordinate deltas named — never a substituted number
 *   - syndicationDedup: two sources quoting one upstream print are ONE source
 */

export const SOURCE_TYPES = [
  "own_fixture", "own_negotiation", "refusal",
  "reported_fixture", "period_fixture", "index",
  "assessed_range", "sentiment", "derived_estimate",
] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

/** X41.3 — the evidence hierarchy. own_* / refusal (first-person, this desk)
 *  > reported_fixture (named ship) > index print > assessed_range > sentiment
 *  > derived_estimate (NOT an observation — it can never masquerade as one). */
const TIER_ORDER: Record<string, number> = {
  own_fixture: 0, own_negotiation: 0, refusal: 0,
  reported_fixture: 1, period_fixture: 1,
  index: 2,
  assessed_range: 3,
  sentiment: 4,
  derived_estimate: 5,
};
export function evidenceTier(sourceType: string): number {
  return TIER_ORDER[sourceType] ?? 6; // unknown sorts LAST
}

export interface Coords {
  load_basin: string;
  discharge_basin: string;
  segment: string;
  parcel_band: string;
  cargo: string;
  war_risk_regime: string;
  unit: string;
}

export const COORD_FIELDS = ["load_basin", "discharge_basin", "segment", "parcel_band", "cargo", "war_risk_regime", "unit"] as const;

export function coordsOf(r: Record<string, unknown>): Coords {
  return {
    load_basin: String(r.load_basin ?? "unspecified"),
    discharge_basin: String(r.discharge_basin ?? "unspecified"),
    segment: String(r.segment ?? "unspecified"),
    parcel_band: String(r.parcel_band ?? "unspecified"),
    cargo: String(r.cargo ?? "unspecified"),
    war_risk_regime: String(r.war_risk_regime ?? "unspecified"),
    unit: String(r.unit ?? "unspecified"),
  };
}

/** Two rows compete ONLY at matching coordinates (X41.3). An assessed CVB
 *  range and an own Danube fixture never compete: different rows, both kept. */
export function coordsMatch(a: Coords, b: Coords): boolean {
  return COORD_FIELDS.every((f) => a[f] === b[f]);
}

/** The deltas between two coordinate sets, named — the X17.2 named-gap
 *  sentence, never a substituted number. "unspecified" on the QUERY side is
 *  a wildcard (the asker did not constrain it); on the ROW side it narrows
 *  permitted use and is named. */
export function coordDeltas(query: Coords, row: Coords): string[] {
  const out: string[] = [];
  for (const f of COORD_FIELDS) {
    if (query[f] === "unspecified") continue;
    if (query[f] !== row[f]) out.push(f === "load_basin" ? "basin" : f === "discharge_basin" ? "discharge basin" : f.replace(/_/g, " "));
  }
  return out;
}

/** X41.2 — numeric fidelity is a string check: the stored number must appear
 *  verbatim inside quote_verbatim, which must appear verbatim in the source.
 *  The match is TOKEN-AWARE, not a digit soup: the quote's digit runs are
 *  compared as runs (commas fold: "20,336" ≡ "20336"), so a DELETED or
 *  INSERTED digit fails as loudly as a substituted one — a soup would pass
 *  2033 against "20,336" (bounty: the soup certified digit-deletion
 *  misreads). Rows failing are rejected at ZERO model cost. */
export function verbatimCheck(value: number, quoteVerbatim: string, sourceText: string): { ok: boolean; reason: string | null } {
  // digit runs with the sentence-final punctuation trimmed — "взял по 63."
  // and "fixed at $20,336." are how rates are actually written; a trailing
  // dot/comma is not part of the number (bounty verify NEW-1)
  const runs = (quoteVerbatim.match(/\d[\d,.]*/g) ?? []).map((r) => r.replace(/[^\d.]/g, "").replace(/\.+$/, ""));
  const needle = String(value).replace(/[^\d.]/g, "").replace(/\.+$/, "");
  if (!needle || !runs.includes(needle)) {
    return { ok: false, reason: `value ${value} does not appear verbatim in quote_verbatim — rejected at zero model cost (X41.2)` };
  }
  const squash = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  if (!squash(sourceText).includes(squash(quoteVerbatim))) {
    return { ok: false, reason: `quote_verbatim does not appear verbatim in the source — rejected at zero model cost (X41.2)` };
  }
  return { ok: true, reason: null };
}

/** X41.1 — the week COVERED, never the receipt date. "week 31" / "wk31" /
 *  "31st week" resolve against the report's own year. A weekly report
 *  covering the UPCOMING week (the Monday-publish case) gets an 8-day
 *  lookahead; anything further back than a year is rejected by the caller,
 *  never dated silently into history. Week 53 resolves only in years that
 *  have one. */
export function parseEffectiveWindow(text: string, receivedAt: Date): { effective_from: string; effective_to: string } | null {
  const m = /\b(?:week|wk)\s*(\d{1,2})(?:\s*(?:st|nd|rd|th)\s*week)?\b/i.exec(text) ?? /\b(\d{1,2})(?:st|nd|rd|th)\s+week\b/i.exec(text);
  if (!m) return null;
  const week = Number(m[1]);
  if (week < 1 || week > 53) return null;
  const isoMonday = (year: number, w: number): Date => {
    const jan4 = new Date(Date.UTC(year, 0, 4));
    const dow = jan4.getUTCDay() || 7;
    const monday = new Date(jan4.getTime() - (dow - 1) * 86_400_000 + (w - 1) * 7 * 86_400_000);
    return monday;
  };
  const isoWeeksInYear = (year: number): number => {
    const jan1 = new Date(Date.UTC(year, 0, 1)).getUTCDay();
    const dec31 = new Date(Date.UTC(year, 11, 31)).getUTCDay();
    return jan1 === 4 || dec31 === 4 ? 53 : 52;
  };
  let year = receivedAt.getUTCFullYear();
  if (week === 53 && isoWeeksInYear(year) !== 53) year -= 1; // a wk53 claim belongs to a 53-week year
  if (week === 53 && isoWeeksInYear(year) !== 53) return null; // no such week
  let monday = isoMonday(year, week);
  // the Monday-publish case: the report about NEXT week (starts within 8
  // days) is this year's; anything further future rolls a year back
  if (monday.getTime() > receivedAt.getTime() + 8 * 86_400_000) {
    year -= 1;
    if (week === 53 && isoWeeksInYear(year) !== 53) return null;
    monday = isoMonday(year, week);
  }
  const sunday = new Date(monday.getTime() + 6 * 86_400_000);
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return { effective_from: iso(monday), effective_to: iso(sunday) };
}

/** X41.7 — decay from window END, by volatility class. */
export const DECAY_DAYS: Record<string, number> = {
  war_zone_coaster: 4,   // war-zone coaster lanes age in days
  index: 7,              // index prints in a week
  recycling_ldt: 90,     // recycling LDT in months
  generic: 14,
};
export function decayStatus(row: { effective_to: string; decay_class?: string | null }, now: Date): { state: "fresh" | "aging" | "stale"; age_d: number; note: string } {
  const cls = row.decay_class ?? "generic";
  const maxAge = DECAY_DAYS[cls] ?? DECAY_DAYS.generic;
  const rawAge = Math.floor((now.getTime() - Date.parse(row.effective_to)) / 86_400_000);
  if (rawAge < 0) {
    // the window has not ENDED — it is not aging, and the age sentence is
    // never nonsense (a future window was "fresh forever" with age −371)
    return { state: "fresh", age_d: 0, note: `window ends in ${-rawAge} d (${cls}) — current, not yet decaying` };
  }
  const state = rawAge <= maxAge ? "fresh" : rawAge <= maxAge * 2 ? "aging" : "stale";
  return {
    state,
    age_d: rawAge,
    note: state === "fresh" ? `${rawAge} d past window end (${cls})` : `${state.toUpperCase()} — ${rawAge} d past window end (${cls}, decays in ${maxAge} d): quotable only with its age named`,
  };
}

/** X41.6 — two sources quoting the same upstream print are ONE source (the
 *  X39.9 common-root rule verbatim): same numbers, unit, window and upstream.
 *  The key carries cargo, parcel band and war-risk regime — a wheat row and
 *  a corn row at the same rate are TWO observations, never one (bounty). */
export function syndicationDedup<T extends { unit: string; value_lo: number | null; value_hi: number | null; effective_from: string; cargo?: string; parcel_band?: string; war_risk_regime?: string; upstream?: string | null }>(rows: T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const key = `${r.upstream ?? "self"}|${r.unit}|${r.value_lo}|${r.value_hi}|${r.effective_from}|${r.cargo ?? ""}|${r.parcel_band ?? ""}|${r.war_risk_regime ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface VaultRow extends Coords {
  id?: string;
  source: string;
  source_type: string;
  basis_vessel?: string | null;
  /** NULL when the rate is text-grade ("very high 90ies") — a sentiment row
   *  with a verbatim quote, never invented precision (X41.2's schema used to
   *  force numbers, manufacturing exactly the precision it forbids) */
  value_lo: number | null;
  value_hi: number | null;
  effective_from: string;
  effective_to: string;
  decay_class?: string | null;
  scope_note?: string | null;
  derived?: { method: string; inputs: unknown } | null;
  created_at?: string;
}

export interface RetrievalHit {
  kind: "exact" | "nearest" | "none";
  row: VaultRow | null;
  /** the X17.2 named-gap sentence — "nearest: CVB 5–7k, differs: basin, parcel; river premium unknown" */
  note: string;
  decay: { state: string; age_d: number; note: string } | null;
}

/** Beyond this many coordinate deltas a row is not "nearest", it is
 *  unrelated — the gap is the answer (bounty: 6-of-7 used to return
 *  "nearest" for a row sharing only the unit). */
export const MAX_NEAREST_DELTAS = 3;

/** X41.5 — retrieval refuses silent proxying. Exact-coordinate rows rank by
 *  tier then freshness. On a miss, the NEAREST row (≤ MAX_NEAREST_DELTAS)
 *  returns WITH its deltas named; a Rotterdam price never answers an
 *  Istanbul bunker query (hub is a coordinate — here, load_basin). */
export function retrieve(rows: VaultRow[], query: Coords, now: Date): RetrievalHit {
  const exact = rows
    .filter((r) => coordsMatch(coordsOf(r as unknown as Record<string, unknown>), query))
    .sort((a, b) => evidenceTier(a.source_type) - evidenceTier(b.source_type) || Date.parse(b.effective_to) - Date.parse(a.effective_to));
  if (exact.length > 0) {
    const r = exact[0];
    const d = decayStatus(r, now);
    const val = r.value_lo == null ? "text rate (verbatim)" : r.value_lo === r.value_hi ? String(r.value_lo) : `${r.value_lo}–${r.value_hi}`;
    return {
      kind: "exact",
      row: r,
      note: `${r.source} (${r.source_type}) ${val} ${r.unit} · ${r.load_basin}→${r.discharge_basin} · ${r.segment}${d.state !== "fresh" ? ` · ${d.note}` : ""}`,
      decay: d,
    };
  }
  // nearest by fewest deltas, best tier, freshest — WITH the gap named; past
  // MAX_NEAREST_DELTAS the row is unrelated and the gap is the answer
  const ranked = rows
    .map((r) => ({ r, deltas: coordDeltas(query, coordsOf(r as unknown as Record<string, unknown>)) }))
    .filter((x) => x.deltas.length <= MAX_NEAREST_DELTAS)
    .sort((a, b) =>
      a.deltas.length - b.deltas.length ||
      evidenceTier(a.r.source_type) - evidenceTier(b.r.source_type) ||
      Date.parse(b.r.effective_to) - Date.parse(a.r.effective_to),
    );
  if (ranked.length === 0) return { kind: "none", row: null, note: "no benchmark anywhere near these coordinates — the gap IS the answer", decay: null };
  const { r, deltas } = ranked[0];
  const d = decayStatus(r, now);
  const val = r.value_lo == null ? "text rate (verbatim)" : r.value_lo === r.value_hi ? String(r.value_lo) : `${r.value_lo}–${r.value_hi}`;
  return {
    kind: "nearest",
    row: r,
    note: `nearest: ${r.load_basin}→${r.discharge_basin} ${r.segment} (${r.source}, ${r.source_type}, ${val} ${r.unit}) — differs: ${deltas.join(", ")}; a derived_estimate must carry its method, this number is never substituted silently${d.state !== "fresh" ? ` · ${d.note}` : ""}`,
    decay: d,
  };
}
