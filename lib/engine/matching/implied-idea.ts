/**
 * X42.33(p) — the MARKET-IMPLIED freight idea: the board is never unpriced
 * by default. The lane refused clearances for want of a desk number while
 * the evidence plane held quote facts and the market vault held benchmarks.
 *
 * The ladder, in X41 tier order — a derived number can NEVER masquerade as
 * an observation, and a Rotterdam price never answers an Istanbul question:
 *
 *   1. the DESK's own number            → wins always, labelled `desk`
 *      (the caller never calls in here when it has one)
 *   2. the market VAULT at matching coordinates (X41.3/X41.5 `retrieve`) —
 *      $/mt is a HARD coordinate: a $/day index never answers a $/mt
 *      question. Nearest hits carry their deltas in the basis, never silently.
 *   3. the evidence plane's QUOTE facts — matched by geography through the
 *      SAME resolver the position gate uses, then distance-scaled,
 *      class-scaled and staleness-weighted, every step named.
 *   4. nothing → NULL with the gap as the answer.
 *
 * Why (3) is geography-resolved and not string-compared: production quote
 * payloads carry `load_port: null` and `disch_port: "Egypt"` — country text,
 * not UN/LOCODEs. A `code.includes(text)` compare (the first draft) never
 * matches in the real corpus, so it always fell through to an all-market
 * median that was then LABELLED "same-route". That is exactly the silent
 * proxying X41.5 exists to forbid: 24 Egypt/Syria quotes would have priced
 * a Jorf Lasfar board and called themselves the same route.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { geoTargetOf } from "@/lib/engine/matching/geo-match";
import type { GazetteerIndex } from "@/lib/engine/matching/gazetteer";
import { coordDeltas, coordsOf, decayStatus, retrieve, type Coords, type VaultRow } from "@/lib/market/vault";

/** Quotes older than this stop informing the price of money at all. */
export const IDEA_MAX_AGE_D = 45;
/** The staleness half-life inside that window — a 3-week-old quote counts half. */
export const IDEA_HALF_LIFE_D = 21;
/**
 * Beyond this distance ratio a quote is not the same trade. Freight $/mt is
 * dominated by voyage length; scaling a 2,000 nm quote onto a 9,000 nm
 * voyage is invention, not inference — the quote drops with the reason named.
 */
export const MAX_DISTANCE_RATIO = 2.0;
/** Same rule for parcel size: a 12k handy quote does not price a 75k stem. */
export const MAX_INTAKE_RATIO = 2.5;
/** Vault rows read per call AFTER the coordinate narrowing. Hitting it is
 *  reported in the basis — a cap the desk cannot see is a cap that lies. */
export const VAULT_READ_CAP = 400;

export type IdeaSource = "desk" | "vault" | "quotes";

export interface ImpliedIdea {
  usd_mt: number;
  source: IdeaSource;
  /** the human sentence — ALWAYS carried onto the board */
  basis: string;
  /** quotes path only */
  n_quotes?: number;
  range_lo?: number;
  range_hi?: number;
  as_of?: string;
  /** how near the trade the evidence actually was */
  match?: "same_route" | "load_area" | "disch_area";
}

export interface ImpliedIdeaArgs {
  /** REQUIRED — the evidence and vault planes are tenant-scoped (both tables
   *  carry tenant_id; an unscoped read is a cross-tenant leak). */
  tenant_id: string;
  /** the order's resolved codes and the free text as heard — both sides feed
   *  the resolver, because a country-named discharge has no code */
  load_port?: string | null;
  disch_port?: string | null;
  load_text?: string | null;
  disch_text?: string | null;
  /** lowercase country → port codes, built once by the caller from `ports` */
  countryPorts: Map<string, string[]>;
  /** X55.10: the warm gazetteer index — the range rung's membership is the
   *  gazetteer's; absent, a range text falls through, never to the artifact. */
  gaz?: GazetteerIndex | null;
  /** the order's laden distance — enables distance scaling when known */
  order_nm?: number | null;
  /** the order's pricing stem — enables class/parcel scaling when known */
  order_qty_mt?: number | null;
  /** great-circle nm between two port codes. Supplied by the caller (the
   *  router lives above this layer). A quote is distance-scaled ONLY when
   *  both its own ends resolve to single ports — an area-level match has no
   *  route to measure, and inventing one would be false precision. */
  routeNmFor?: (fromCode: string, toCode: string) => number | null;
  /** vault coordinates the caller can state; anything absent stays
   *  "unspecified", which is a WILDCARD on the query side (X41: the asker
   *  did not constrain it) — never a guessed coordinate */
  segment?: string | null;
  cargo?: string | null;
  war_risk_regime?: string | null;
  now?: Date;
}

/** The desk's own number, labelled as the desk's (X42.33p: it always wins). */
export function deskIdea(usd_mt: number): ImpliedIdea {
  return { usd_mt, source: "desk", basis: `freight idea $${usd_mt}/mt — DESK number, stated (X42.33p: the desk's own figure always wins)` };
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** Weighted median — the staleness weights decide, not the raw count. */
function weightedMedian(pairs: { v: number; w: number }[]): number {
  const s = [...pairs].sort((a, b) => a.v - b.v);
  const total = s.reduce((t, p) => t + p.w, 0);
  if (total <= 0) return median(s.map((p) => p.v));
  let run = 0;
  for (const p of s) {
    run += p.w;
    if (run >= total / 2) return p.v;
  }
  return s[s.length - 1].v;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** X41.7's decay shape, applied to a point-in-time quote. */
function stalenessWeight(ageDays: number): number {
  return Math.pow(0.5, Math.max(0, ageDays) / IDEA_HALF_LIFE_D);
}

/** Units the extractor writes for a MASS quantity. `unit` is free text on the
 *  fact schema, so the set is explicit rather than a substring guess. */
const MASS_UNITS = new Set(["mt", "t", "tonnes", "tonne", "tons", "ton", "metric_tons", "metric tons", "mts"]);

/**
 * The cargo tonnage a quote fact states, or null.
 *
 * The fact schema has NO `qty_mt` field: quantity rides the generic
 * {value, unit} pair (`qty_max` is the range's upper bound, X42.7). Reading
 * `value` without checking `unit` means any number the extractor parked
 * there — a rate, a draft, a percentage — becomes a parcel size, and the
 * parcel scaling then silently drops or distorts the quote. So: a tonnage
 * only when the unit SAYS tonnes.
 */
function quotedTonnes(p: Record<string, unknown>): number | null {
  const v = p.value;
  if (typeof v !== "number" || !(v > 0)) return null;
  const unit = typeof p.unit === "string" ? p.unit.trim().toLowerCase() : null;
  if (!unit || !MASS_UNITS.has(unit)) return null;
  return v;
}

/**
 * The vault leg — coordinate-strict. `unit` is pinned to $/mt on the QUERY
 * side so a $/day period print can never answer; everything else the caller
 * could not determine stays "unspecified" (a wildcard that names its deltas).
 */
async function fromVault(
  db: SupabaseClient,
  args: ImpliedIdeaArgs,
  now: Date,
  basinOf: (side: "load" | "disch") => string,
): Promise<ImpliedIdea | null> {
  // the read is NARROWED at the database, not truncated in memory: a plain
  // "newest 400" would drop the exact-coordinate row a desk with a big vault
  // actually wants and never say it had (the silent-cap class)
  let q = db
    .from("market_benchmarks")
    .select("source, source_type, unit, value_lo, value_hi, effective_from, effective_to, segment, load_basin, discharge_basin, parcel_band, cargo, war_risk_regime, decay_class, state")
    .eq("tenant_id", args.tenant_id)
    .eq("state", "active")
    .eq("unit", "$/mt")            // HARD coordinate — a $/day print never answers
    .not("value_lo", "is", null);  // text-grade sentiment carries no arithmetic
  const lb = basinOf("load"), db_ = basinOf("disch");
  // The geography rule, applied in SQL and in BOTH directions:
  //
  //  - the caller named a basin → only that basin, or a row that names none;
  //  - the caller could NOT name one → only rows that name none either.
  //
  // The second half is the one that matters and it is easy to miss. On the
  // query side "unspecified" is a WILDCARD (X41: the asker did not constrain
  // it), so coordDeltas skips it — which means a ua_danube row comes back as
  // "nearest" with ZERO deltas and any downstream delta check passes it. An
  // order whose ports resolve to real ports names no basin, so that is the
  // COMMON case, not the corner: the Danube would have priced Jorf Lasfar
  // with nothing to show for it. An unnameable coordinate narrows permitted
  // use; it never widens it.
  q = lb !== "unspecified"
    ? q.in("load_basin", [lb, "unspecified"])
    : q.eq("load_basin", "unspecified");
  q = db_ !== "unspecified"
    ? q.in("discharge_basin", [db_, "unspecified"])
    : q.eq("discharge_basin", "unspecified");
  const { data, error } = await q.order("effective_to", { ascending: false }).limit(VAULT_READ_CAP);
  if (error) throw new Error(`implied-idea vault read: ${error.message}`);
  const rows = (data ?? []) as unknown as VaultRow[];
  if (!rows.length) return null;
  const capped = rows.length >= VAULT_READ_CAP;

  const query: Coords = {
    load_basin: lb,
    discharge_basin: db_,
    segment: args.segment ?? "unspecified",
    parcel_band: "unspecified",
    cargo: args.cargo ?? "unspecified",
    war_risk_regime: args.war_risk_regime ?? "unspecified",
    unit: "$/mt", // HARD: never converted implicitly
  };
  const hit = retrieve(rows, query, now);
  if (hit.kind === "none" || !hit.row) return null;
  // X41.5, literally: "a Rotterdam price never answers an Istanbul bunker
  // query (hub is a coordinate)". A NEAREST hit is allowed to differ on
  // segment or cargo — the desk reads those deltas and judges. It is NOT
  // allowed to differ on GEOGRAPHY: that is a different trade wearing this
  // one's number, and naming the delta does not make it comparable. Such a
  // hit falls through to the quote plane rather than pricing the board.
  if (hit.kind === "nearest") {
    const deltas = coordDeltas(query, coordsOf(hit.row as unknown as Record<string, unknown>));
    if (deltas.includes("basin") || deltas.includes("discharge basin")) return null;
  }
  const r = hit.row;
  const lo = r.value_lo as number;
  const hi = typeof r.value_hi === "number" ? r.value_hi : lo;
  const mid = round2((lo + hi) / 2);
  const d = hit.decay ?? decayStatus(r, now);
  return {
    usd_mt: mid,
    source: "vault",
    range_lo: lo,
    range_hi: hi,
    as_of: r.effective_to,
    basis:
      `market-implied from the VAULT (${hit.kind}): ${hit.note}` +
      (d.state !== "fresh" ? ` · ${d.state.toUpperCase()} (${d.age_d} d past window end) — quotable only with its age named` : "") +
      (capped ? ` · NOTE: the vault read filled its ${VAULT_READ_CAP}-row window even after coordinate narrowing — older rows at these coordinates were not seen` : "") +
      ` — a derived idea, never an observation; the desk's number wins when given (X42.33p)`,
  };
}

/**
 * The quote leg — geography through the shared resolver, then the three
 * scalings the spec names, each bounded and each reported.
 */
async function fromQuotes(
  db: SupabaseClient,
  args: ImpliedIdeaArgs,
  now: Date,
): Promise<ImpliedIdea | null> {
  const since = new Date(now.getTime() - IDEA_MAX_AGE_D * 86_400_000).toISOString();
  const { data, error } = await db
    .from("evidence")
    .select("payload, observed_at")
    .eq("tenant_id", args.tenant_id)      // the leak the first draft had open
    .eq("fact_type", "quote")
    .eq("quarantined", false)             // a quarantined fact never prices anything
    .gte("observed_at", since)
    .order("observed_at", { ascending: false })
    .limit(500);
  if (error) throw new Error(`implied-idea quotes read: ${error.message}`);
  if (!data?.length) return null;

  const cp = args.countryPorts;
  const orderLoad = geoTargetOf(args.load_text ?? args.load_port ?? null, cp, args.gaz);
  const orderDisch = geoTargetOf(args.disch_text ?? args.disch_port ?? null, cp, args.gaz);
  // the order's own codes always count as their own area
  const loadSet = new Set(orderLoad?.codes ?? []);
  if (args.load_port) loadSet.add(args.load_port);
  const dischSet = new Set(orderDisch?.codes ?? []);
  if (args.disch_port) dischSet.add(args.disch_port);
  if (!loadSet.size && !dischSet.size) return null; // nothing to be near

  const overlaps = (text: unknown, want: Set<string>): boolean => {
    if (!want.size) return false;
    const t = typeof text === "string" ? text : null;
    if (!t?.trim()) return false;
    const up = t.trim().toUpperCase();
    if (want.has(up)) return true; // already a code
    const g = geoTargetOf(t, cp, args.gaz);
    if (!g) return false;
    for (const c of g.codes) if (want.has(c)) return true;
    return false;
  };

  /** A quote's OWN route, only when both ends name a single real port. */
  const quoteNm = (lp: unknown, dp: unknown): number | null => {
    if (!args.routeNmFor) return null;
    const one = (x: unknown): string | null => {
      const t = typeof x === "string" ? x.trim() : "";
      if (!t) return null;
      const g = geoTargetOf(t, cp, args.gaz);
      if (!g || g.via !== "port") return null; // a country is not a route end
      const codes = [...g.codes];
      return codes.length === 1 ? codes[0] : null;
    };
    const a = one(lp), b = one(dp);
    if (!a || !b) return null;
    return args.routeNmFor(a, b);
  };

  type Q = { rate: number; at: string; ageD: number; loadHit: boolean; dischHit: boolean; qty: number | null; nm: number | null };
  const quotes: Q[] = [];
  const dropped: string[] = [];
  for (const r of data) {
    const p = (r.payload ?? {}) as Record<string, unknown>;
    // $/mt only — a lumpsum or a $/day never enters a $/mt median
    const unit = p.indicated_rate_unit;
    if (!(typeof p.indicated_rate === "number" && p.indicated_rate > 0)) continue;
    if (unit != null && unit !== "usd_per_mt") { dropped.push(`unit ${String(unit)}`); continue; }
    const ageD = (now.getTime() - Date.parse(String(r.observed_at))) / 86_400_000;
    quotes.push({
      rate: p.indicated_rate,
      at: String(r.observed_at),
      ageD,
      loadHit: overlaps(p.load_port, loadSet),
      dischHit: overlaps(p.disch_port, dischSet),
      qty: quotedTonnes(p),
      nm: quoteNm(p.load_port, p.disch_port),
    });
  }

  // nearest-trade first — and NO all-market fallback: an unrelated pool is
  // not a route, and calling it one is the defect this rewrite exists to kill
  const both = quotes.filter((q) => q.loadHit && q.dischHit);
  const loadOnly = quotes.filter((q) => q.loadHit && !q.dischHit);
  const dischOnly = quotes.filter((q) => !q.loadHit && q.dischHit);
  const tiers: [Q[], NonNullable<ImpliedIdea["match"]>, string][] = [
    [both, "same_route", "same route (both areas matched)"],
    [loadOnly, "load_area", "same load area"],
    [dischOnly, "disch_area", "same discharge area"],
  ];
  const chosen = tiers.find(([xs]) => xs.length > 0);
  if (!chosen) return null;
  const [pool, match, matchNote] = chosen;

  // ---- the scalings, each bounded and each named
  const scaleNotes: string[] = [];
  let distanceScaled = 0, classScaled = 0, outOfBand = 0;
  const priced: { v: number; w: number }[] = [];
  const rawRates: number[] = [];
  // the quotes that actually SURVIVED — the freshness label must describe
  // the number that was computed, not the pool it was drawn from
  const survivors: Q[] = [];
  for (const q of pool) {
    let v = q.rate;
    // class/parcel scaling: $/mt carries the voyage over the parcel, so a
    // bigger stem spreads the same voyage thinner. Applied only when the
    // quote states its own quantity, and only inside the comparable band.
    if (args.order_qty_mt && q.qty) {
      const ratio = args.order_qty_mt / q.qty;
      if (ratio > MAX_INTAKE_RATIO || ratio < 1 / MAX_INTAKE_RATIO) {
        outOfBand++;
        continue; // not the same trade — dropped, counted, named
      }
      // dampened: parcel size moves $/mt, but not one-for-one (port costs
      // and the freight market itself do not scale with the stem)
      v = v * Math.pow(1 / ratio, 0.5);
      classScaled++;
    }
    // distance scaling: the voyage-cost share of $/mt tracks length. Only
    // applied when BOTH distances are known, and only inside the band.
    if (args.order_nm && q.nm) {
      const ratio = args.order_nm / q.nm;
      if (ratio > MAX_DISTANCE_RATIO || ratio < 1 / MAX_DISTANCE_RATIO) {
        outOfBand++;
        continue;
      }
      v = v * ratio;
      distanceScaled++;
    }
    rawRates.push(q.rate);
    survivors.push(q);
    priced.push({ v: round2(v), w: stalenessWeight(q.ageD) });
  }
  if (!priced.length) {
    return null;
  }
  if (classScaled) scaleNotes.push(`${classScaled} parcel-scaled`);
  if (distanceScaled) scaleNotes.push(`${distanceScaled} distance-scaled`);
  if (outOfBand) scaleNotes.push(`${outOfBand} dropped as out-of-band (>${MAX_DISTANCE_RATIO}× distance or >${MAX_INTAKE_RATIO}× parcel — not the same trade)`);
  // wrong-unit quotes were counted at the door; reporting them is the
  // difference between "3 quotes agreed" and "3 of 11 were even in $/mt"
  if (dropped.length) {
    const kinds = [...new Set(dropped)].slice(0, 4).join(", ");
    scaleNotes.push(`${dropped.length} quote(s) excluded for unit (${kinds}) — never converted implicitly`);
  }
  // the honest gap, whichever side is missing — an unscaled figure never
  // passes itself off as a scaled one
  if (distanceScaled < priced.length) {
    scaleNotes.push(
      !args.order_nm
        ? `${priced.length - distanceScaled} UNSCALED for voyage length (the order's own distance is unknown)`
        : `${priced.length - distanceScaled} UNSCALED for voyage length (those quotes name an area, not a route — no distance to scale by)`,
    );
  }
  if (args.order_qty_mt == null) scaleNotes.push("parcel scaling UNAVAILABLE (the order carries no stem)");

  const usd = round2(weightedMedian(priced));
  // from the SURVIVORS, never the pool: if the newest quote was dropped as
  // out-of-band, an as-of taken from the pool claims a currency the figure
  // does not have — and staleness labelling is the whole point here
  const asOf = survivors.map((q) => q.at).sort().reverse()[0];
  const vals = priced.map((p) => p.v);
  const oldestD = Math.round(Math.max(...survivors.map((q) => q.ageD)));
  return {
    usd_mt: usd,
    source: "quotes",
    n_quotes: priced.length,
    range_lo: Math.min(...vals),
    range_hi: Math.max(...vals),
    as_of: asOf,
    match,
    basis:
      `market-implied: ${priced.length} quote${priced.length > 1 ? "s" : ""} (${matchNote}), ` +
      `range $${Math.min(...vals)}–${Math.max(...vals)}/mt, as-of ${asOf.slice(0, 10)} (oldest ${oldestD} d, half-life ${IDEA_HALF_LIFE_D} d)` +
      (scaleNotes.length ? ` · ${scaleNotes.join("; ")}` : "") +
      (rawRates.length && Math.min(...rawRates) !== Math.min(...vals) ? ` · unscaled quotes ranged $${Math.min(...rawRates)}–${Math.max(...rawRates)}` : "") +
      ` — a derived idea, never an observation; the desk's number wins when given (X42.33p)`,
  };
}

/**
 * The whole ladder. Returns null ONLY when there is genuinely nothing near
 * these coordinates — and the caller says so on the board rather than
 * quietly cost-ranking an unpriced list.
 */
export async function marketImpliedIdea(
  db: SupabaseClient,
  args: ImpliedIdeaArgs,
): Promise<ImpliedIdea | null> {
  const now = args.now ?? new Date();
  const cp = args.countryPorts;
  // the basin coordinate we can honestly state: the resolver's own label
  // when it resolved a country/range, else unspecified (a wildcard, never a
  // guess). The vault's basins are desk vocabulary — a code is not a basin.
  const basinOf = (side: "load" | "disch"): string => {
    const g = geoTargetOf(side === "load" ? (args.load_text ?? args.load_port ?? null) : (args.disch_text ?? args.disch_port ?? null), cp, args.gaz);
    return g && g.via !== "port" ? g.label.toLowerCase() : "unspecified";
  };

  const vault = await fromVault(db, args, now, basinOf);
  if (vault) return vault;
  return await fromQuotes(db, args, now);
}
