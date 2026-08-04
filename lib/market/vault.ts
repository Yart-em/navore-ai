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
 *  Comma and whitespace variants fold ("20,336" ≡ "20336"); everything else
 *  fails and the row is rejected at ZERO model cost. */
export function verbatimCheck(value: number, quoteVerbatim: string, sourceText: string): { ok: boolean; reason: string | null } {
  const digits = (s: string) => s.replace(/[^\d.]/g, "");
  const numStr = String(value);
  const q = digits(quoteVerbatim);
  if (!q.includes(digits(numStr))) {
    return { ok: false, reason: `value ${value} does not appear verbatim in quote_verbatim — rejected at zero model cost (X41.2)` };
  }
  const squash = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  if (!squash(sourceText).includes(squash(quoteVerbatim))) {
    return { ok: false, reason: `quote_verbatim does not appear verbatim in the source — rejected at zero model cost (X41.2)` };
  }
  return { ok: true, reason: null };
}

/** X41.1 — the week COVERED, never the receipt date. "week 31" / "wk31" /
 *  "31st week" resolve against the report's own year (the receipt's, unless
 *  the window would lie in the future — then the previous year). */
export function parseEffectiveWindow(text: string, receivedAt: Date): { effective_from: string; effective_to: string } | null {
  const m = /\b(?:week|wk)\s*(\d{1,2})\b/i.exec(text);
  if (!m) return null;
  const week = Number(m[1]);
  if (week < 1 || week > 53) return null;
  const isoMonday = (year: number, w: number): Date => {
    const jan4 = new Date(Date.UTC(year, 0, 4));
    const dow = jan4.getUTCDay() || 7;
    const monday = new Date(jan4.getTime() - (dow - 1) * 86_400_000 + (w - 1) * 7 * 86_400_000);
    return monday;
  };
  let year = receivedAt.getUTCFullYear();
  let monday = isoMonday(year, week);
  if (monday.getTime() > receivedAt.getTime() + 6 * 86_400_000) {
    year -= 1;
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
  const ageD = Math.floor((now.getTime() - Date.parse(row.effective_to)) / 86_400_000);
  const state = ageD <= maxAge ? "fresh" : ageD <= maxAge * 2 ? "aging" : "stale";
  return {
    state,
    age_d: ageD,
    note: state === "fresh" ? `${ageD} d past window end (${cls})` : `${state.toUpperCase()} — ${ageD} d past window end (${cls}, decays in ${maxAge} d): quotable only with its age named`,
  };
}

/** X41.6 — two sources quoting the same upstream print are ONE source (the
 *  X39.9 common-root rule verbatim): same numbers, unit, window and upstream. */
export function syndicationDedup<T extends { unit: string; value_lo: number; value_hi: number; effective_from: string; upstream?: string | null }>(rows: T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const key = `${r.upstream ?? "self"}|${r.unit}|${r.value_lo}|${r.value_hi}|${r.effective_from}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface VaultRow extends Coords {
  id?: string;
  source: string;
  source_type: string;
  value_lo: number;
  value_hi: number;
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

/** X41.5 — retrieval refuses silent proxying. Exact-coordinate rows rank by
 *  tier then freshness. On a miss, the NEAREST row returns WITH its deltas
 *  named; a Rotterdam price never answers an Istanbul bunker query (hub is a
 *  coordinate — here, load_basin). */
export function retrieve(rows: VaultRow[], query: Coords, now: Date): RetrievalHit {
  const exact = rows
    .filter((r) => coordsMatch(coordsOf(r as unknown as Record<string, unknown>), query))
    .sort((a, b) => evidenceTier(a.source_type) - evidenceTier(b.source_type) || Date.parse(b.effective_to) - Date.parse(a.effective_to));
  if (exact.length > 0) {
    const r = exact[0];
    const d = decayStatus(r, now);
    return {
      kind: "exact",
      row: r,
      note: `${r.source} (${r.source_type}) ${r.value_lo === r.value_hi ? r.value_lo : `${r.value_lo}–${r.value_hi}`} ${r.unit} · ${r.load_basin}→${r.discharge_basin} · ${r.segment}${d.state !== "fresh" ? ` · ${d.note}` : ""}`,
      decay: d,
    };
  }
  // nearest by fewest deltas, best tier, freshest — WITH the gap named
  const ranked = rows
    .map((r) => ({ r, deltas: coordDeltas(query, coordsOf(r as unknown as Record<string, unknown>)) }))
    .filter((x) => x.deltas.length < COORD_FIELDS.length) // a row differing on everything is not "near"
    .sort((a, b) =>
      a.deltas.length - b.deltas.length ||
      evidenceTier(a.r.source_type) - evidenceTier(b.r.source_type) ||
      Date.parse(b.r.effective_to) - Date.parse(a.r.effective_to),
    );
  if (ranked.length === 0) return { kind: "none", row: null, note: "no benchmark anywhere near these coordinates — the gap IS the answer", decay: null };
  const { r, deltas } = ranked[0];
  const d = decayStatus(r, now);
  return {
    kind: "nearest",
    row: r,
    note: `nearest: ${r.load_basin}→${r.discharge_basin} ${r.segment} (${r.source}, ${r.source_type}, ${r.value_lo === r.value_hi ? r.value_lo : `${r.value_lo}–${r.value_hi}`} ${r.unit}) — differs: ${deltas.join(", ")}; a derived_estimate must carry its method, this number is never substituted silently${d.state !== "fresh" ? ` · ${d.note}` : ""}`,
    decay: d,
  };
}
