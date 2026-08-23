import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { resolveCell, resolveRegion, dwtToClass, laneKey, type CellMaps } from "@/lib/market-cells";
import { normalizeName } from "@/lib/pipeline/normalize-name";
import { cargoKey } from "@/lib/market/identity";
import type { IdentityVerdict } from "@/lib/pipeline/tonnage-identity";

/**
 * Zone 3: entity resolution → common-root dedup → noisy-OR corroboration.
 * Deterministic first — NO LLM in the resolution/dedup/corroboration passes
 * (SOW F3/F4). The single modeled exception is X52.2's circular-context
 * verification rung (pass 1c, X47.D.30): capped per run, it adjudicates only
 * what the deterministic pass parked below the merge bar, and — same as every
 * pass here — never links a name below 0.9. Review fixes baked in:
 *   - #8  σ computed per (unit, currency) partition — never mixed units
 *   - #15 exact-name link requires DWT corroboration (±10%); without it the
 *         match is capped at 0.85 → human merge queue, never auto-linked
 *   - #6  market_cell resolution (vessel_class → seeded class cell) with LOUD
 *         logging when nothing resolves — the index must not be silently empty
 *
 * Second pass:
 *   - Unknown vessels reach the merge queue again. The pending-alias write was
 *     an upsert with `onConflict: "alias"`, but the constraint backing it
 *     (0006 `vessel_aliases_pending_uidx`) is PARTIAL — `where imo is null`.
 *     Postgres will not infer a partial index from an ON CONFLICT clause that
 *     omits its predicate, so every one of those writes failed with 42P10…
 *     and the result was never checked, so it failed silently on every run and
 *     the merge queue stayed empty. Now: plain insert, 23505 tolerated
 *     explicitly, everything else surfaced.
 *   - EVERY write's error lands in stats.errors. The anonymizer learned this
 *     the expensive way (review fix #5); a worker that reports success while
 *     writing nothing is the worst failure mode in the pipeline.
 */

// Exported (not duplicated) so the eval harness scores THESE literals, never a
// re-implementation — the bug-bounty failure mode was a mirrored constant
// drifting while the harness stayed green.
export const MERGE_CONFIDENCE = 0.9;
export const DWT_REQUIRED_CONFIDENCE = 0.85; // without DWT corroboration → merge queue
/** No registry match at all: pending alias with a null imo — that IS the merge queue. */
export const NO_MATCH_CONFIDENCE = 0.5;

export interface AliasMergeInput {
  registry_match: { imo: number; dwt: number | null | undefined };
  stated_dwt: number | null | undefined;
}
export interface AliasMergeOutcome {
  decision: "merge" | "queue";
  confidence: number;
  source: "registry-name+dwt" | "registry-name-only";
}

/**
 * The alias merge rule, as a pure function (fix #15): exact name alone is NOT
 * enough — two vessels share names. DWT corroboration within ±10% earns 0.9
 * (auto-merge); without it the alias caps at 0.85 → merge queue. Exported so
 * the eval harness scores THIS rule, never a re-implementation of it.
 */
export function aliasMergeDecision({ registry_match, stated_dwt }: AliasMergeInput): AliasMergeOutcome {
  const dwtAgrees =
    stated_dwt != null &&
    registry_match.dwt != null &&
    Math.abs(stated_dwt - registry_match.dwt) / registry_match.dwt <= 0.1;
  return dwtAgrees
    ? { decision: "merge", confidence: MERGE_CONFIDENCE, source: "registry-name+dwt" }
    : { decision: "queue", confidence: DWT_REQUIRED_CONFIDENCE, source: "registry-name-only" };
}
const WINDOW_DAYS = 14;
export const TIER_WEIGHT: Record<number, number> = { 0: 0.4, 1: 1.0, 2: 0.7 };

/** X52.2: circular-context verification subjects per run — the quarter-hourly
 *  cadence drains a fresh backlog; a single tick never spends unbounded model
 *  calls. The HISTORICAL cohort is the tonnage-identity worker's one-off pass. */
export const RESOLVE_VERIFY_CAP = 25;

interface EvidenceRow {
  id: string;
  tenant_id: string;
  fact_type: string;
  payload: Record<string, unknown>;
  imo: number | null;
  market_cell_id: number | null;
  observed_at: string;
  base_confidence: number | null;
  is_own_origin: boolean;
  quarantined: boolean;
}

/**
 * X42.3/X42.4 — the DECLARED window end drives validity: valid_until =
 * max(laycan_to, eta_date) among member facts + 3 days (a declared open/ETA
 * is a position claim for its whole window, and expires 3 days after the
 * window's last date). Facts with no parseable end date contribute nothing;
 * a facet with none keeps NULL and decays per the volatility classes
 * (X42.4's own fallback), never expires early. Pure — the eval-facing
 * decision, tested directly.
 */
export const X42_STALE_GRACE_DAYS = 3;
export function facetValidUntil(
  members: { payload: Record<string, unknown> }[],
  graceDays: number = X42_STALE_GRACE_DAYS,
): string | null {
  let best: number | null = null;
  for (const m of members) {
    const p = (m.payload ?? {}) as { laycan_to?: unknown; eta_date?: unknown };
    for (const d of [p.laycan_to, p.eta_date]) {
      if (typeof d !== "string" || !d) continue;
      const t = Date.parse(d);
      if (!Number.isFinite(t)) continue;
      if (best === null || t > best) best = t;
    }
  }
  return best === null ? null : new Date(best + graceDays * 86_400_000).toISOString();
}

export { normalizeName };

function subjectKey(imo: number | null, subject: string | null): string | null {
  if (imo) return `imo:${imo}`;
  if (subject) return `name:${normalizeName(subject)}`;
  return null;
}

/**
 * X3.1: a stem is (commodity, qty band, route, laycan) — keying cargo_order
 * evidence by commodity alone would conflate every stem of that commodity
 * into one facet. The key IS the market plane's cargoKey (lib/market/
 * identity.ts): one identity rule across the resolver and the release worker,
 * never two copies to drift.
 */
function cargoSubjectKey(r: EvidenceRow): string | null {
  const p = (r.payload ?? {}) as Record<string, unknown>;
  return cargoKey({
    commodity: (p.subject as string) ?? null,
    qty_mt: typeof p.value === "number" ? p.value : null,
    load: (p.load_port as string) ?? null,
    disch: (p.disch_port as string) ?? null,
    laycan_from: (p.laycan_from as string) ?? null,
  });
}

/**
 * The DWT a message stated for a vessel, if any.
 *
 * fix #15 originally looked only for a SEPARATE evidence row whose `unit` was
 * "dwt". Extraction virtually never emits one — a position line reads
 * "MV ALPHA 56,800 dwt open Santos", which is one fact about tonnage with the
 * DWT as an attribute of the subject, not a standalone dwt-unit measurement.
 * So the corroboration branch never fired, every registry-name match was capped
 * at 0.85, and everything went to the merge queue regardless of evidence.
 *
 * `payload.dwt` (added to the extraction contract in extract.ts) is the real
 * source. The unit === "dwt" scan is kept as a fallback so evidence written by
 * extract-v0.2 and earlier still corroborates.
 */
function statedDwt(rows: EvidenceRow[], subject: string): number | undefined {
  for (const r of rows) {
    if (normalizeName(String(r.payload?.subject ?? "")) !== subject) continue;
    if (typeof r.payload?.dwt === "number" && r.payload.dwt > 0) return r.payload.dwt;
  }
  for (const r of rows) {
    if (normalizeName(String(r.payload?.subject ?? "")) !== subject) continue;
    if (r.payload?.unit === "dwt" && typeof r.payload.value === "number") return r.payload.value;
  }
  return undefined;
}

function rootSignature(r: EvidenceRow): string {
  const p = r.payload ?? {};
  const day = r.observed_at.slice(0, 10);
  const subj = normalizeName(String(p.subject ?? ""));
  const val = p.value != null ? String(p.value) : "noval";
  const unit = p.unit != null ? String(p.unit) : "nounit";
  return `${r.fact_type}|${subj}|${val}|${unit}|${day}`;
}

/** Exported for tests — the corroboration math, pure. */
export function noisyOr(items: { confidence: number; weight: number }[]): number {
  let product = 1;
  for (const { confidence, weight } of items) {
    product *= 1 - Math.min(Math.max(confidence, 0), 1) * weight;
  }
  return Math.round((1 - product) * 1000) / 1000;
}

export interface ResolveStats {
  resolved_imo: number;
  merge_queue: number;
  cells_resolved: number;
  /** subset of cells_resolved that landed at LANE grain (class × trade lane) */
  lane_cells: number;
  facets_upserted: number;
  outliers_quarantined: number;
  /** Rows skipped because no identity key exists (cargo stems missing route/laycan — counted, never silent). */
  skipped_no_key: number;
  /** X52.2: open_tonnage subjects the circular-context verification rung linked this run. */
  verify_resolved: number;
  /** X52.2: subjects the rung judged and refused, or that had no local candidate. */
  verify_declined: number;
  /** X52.2: subjects past the per-run cap — the quarter-hourly cadence drains them. */
  verify_deferred: number;
  /** X52.2: the verification rung's model spend (every other pass here spends nothing). */
  model_calls: number;
  warnings: string[];
  errors: string[];
}

/** A write result that is either fine, an already-present row, or a real error. */
type WriteOutcome = "inserted" | "duplicate" | "failed";

/**
 * Insert a row, treating a unique violation as success-by-someone-else.
 *
 * Deliberately NOT an upsert: the constraints protecting vessel_aliases are a
 * plain `unique (alias, imo)` and a PARTIAL `unique (alias) where imo is null`.
 * ON CONFLICT can only infer the first, so a single upsert cannot cover both
 * shapes — and the partial one silently 42P10'd for months. A plain insert
 * plus an explicit 23505 branch is correct against both, and stays correct if
 * the index shape changes again.
 */
async function insertIgnoringDuplicate(
  db: ReturnType<typeof supabaseAdmin>,
  table: string,
  row: Record<string, unknown>,
  stats: ResolveStats,
  context: string,
): Promise<WriteOutcome> {
  const { error } = await db.from(table).insert(row);
  if (!error) return "inserted";
  if (error.code === "23505") return "duplicate";
  stats.errors.push(`${context}: ${error.message}${error.code ? ` (${error.code})` : ""}`);
  return "failed";
}

/** Update, with the error routed to stats instead of the floor. */
async function updateChecked(
  db: ReturnType<typeof supabaseAdmin>,
  table: string,
  patch: Record<string, unknown>,
  match: { column: string; value: string | number },
  stats: ResolveStats,
  context: string,
): Promise<boolean> {
  const { error } = await db.from(table).update(patch).eq(match.column, match.value);
  if (!error) return true;
  stats.errors.push(`${context}: ${error.message}${error.code ? ` (${error.code})` : ""}`);
  return false;
}

export async function runResolveBatch(): Promise<ResolveStats> {
  const db = supabaseAdmin();
  const stats: ResolveStats = { resolved_imo: 0, merge_queue: 0, cells_resolved: 0, lane_cells: 0, facets_upserted: 0, outliers_quarantined: 0, skipped_no_key: 0, verify_resolved: 0, verify_declined: 0, verify_deferred: 0, model_calls: 0, warnings: [], errors: [] };

  const since = new Date(Date.now() - WINDOW_DAYS * 86400_000).toISOString();
  const { data: rows, error } = await db
    .from("evidence")
    .select("id, tenant_id, fact_type, payload, imo, market_cell_id, observed_at, base_confidence, is_own_origin, quarantined")
    .gte("observed_at", since)
    .order("observed_at", { ascending: false })
    .limit(5000);
  if (error) throw new Error(`evidence fetch failed: ${error.message}`);
  if ((rows ?? []).length === 5000) {
    stats.warnings.push(
      "evidence scan hit the 5000-row cap — oldest rows in the window starve this run (loud, not silent: tighten WINDOW_DAYS or add paging)",
    );
  }

  const usable = (rows ?? []).filter((r) => !r.is_own_origin && !r.quarantined) as EvidenceRow[];

  // ---------- 1. Entity resolution ----------
  // Cargo payloads carry the COMMODITY in subject — "grain" is not a vessel.
  // Feeding cargo stems to vessel resolution pollutes the merge queue and
  // blocks a real vessel that later shares the commodity's name (bug-bounty).
  const unresolved = usable.filter(
    (r) => r.fact_type !== "cargo_order" && !r.imo && typeof r.payload?.subject === "string" && r.payload.subject,
  );
  const subjects = [...new Set(unresolved.map((r) => normalizeName(String(r.payload.subject))))];

  // Registry + aliases are PAGINATED — an unbounded select truncates at the
  // PostgREST max-rows cap and silently resolves "unknown" for every vessel
  // past the first page (the whole merge queue fills with false unknowns).
  const PAGE = 1000;
  const aliasByName = new Map<string, { imo: number | null; confidence: number }>();
  // X52.2: the verification rung reads ALL of a name's alias rows (a curated
  // conflict is adjudicated, never collapsed last-write-wins) — the lane's
  // collapsed maps stay for the deterministic pass, the multi-maps feed 1c.
  const aliasLinksByName = new Map<string, { imo: number | null; confidence: number; find_attempted_at: string | null }[]>();
  for (let from = 0; ; from += PAGE) {
    // ordered pagination — range without order is unspecified, and this worker
    // writes the table it pages (round-2: a shifted boundary = false unknown)
    const { data: aliases, error: aErr } = await db.from("vessel_aliases").select("alias, imo, confidence, find_attempted_at").order("alias").range(from, from + PAGE - 1);
    if (aErr) {
      stats.errors.push(`vessel_aliases page ${from}: ${aErr.message}`);
      break;
    }
    for (const a of aliases ?? []) {
      const key = normalizeName(a.alias);
      aliasByName.set(key, { imo: a.imo, confidence: a.confidence });
      const links = aliasLinksByName.get(key) ?? [];
      links.push({ imo: a.imo, confidence: a.confidence, find_attempted_at: (a.find_attempted_at as string | null) ?? null });
      aliasLinksByName.set(key, links);
    }
    if ((aliases ?? []).length < PAGE) break;
  }

  type RegistryVessel = { imo: number; name: string; dwt: number | null; vessel_class: string | null; built_year: number | null; flag: string | null };
  const registryByName = new Map<string, RegistryVessel>();
  const vesselByImo = new Map<number, RegistryVessel>();
  const hullsByName = new Map<string, RegistryVessel[]>(); // X52.2: every same-name hull, the rung-2/3 shortlist
  for (let from = 0; ; from += PAGE) {
    const { data: registry, error: rErr } = await db.from("vessels").select("imo, name, dwt, vessel_class, built_year, flag").order("imo").range(from, from + PAGE - 1);
    if (rErr) {
      stats.errors.push(`vessels page ${from}: ${rErr.message}`);
      break;
    }
    for (const v of registry ?? []) {
      registryByName.set(normalizeName(v.name), v);
      vesselByImo.set(v.imo, v);
      const key = normalizeName(v.name);
      const hulls = hullsByName.get(key) ?? [];
      hulls.push(v);
      hullsByName.set(key, hulls);
    }
    if ((registry ?? []).length < PAGE) break;
  }
  const registrySize = registryByName.size;

  if (subjects.length > 0 && registrySize === 0) {
    stats.warnings.push("vessel registry is EMPTY — resolution cannot run; procure the registry seed (checklist 5.1)");
  }

  for (const subject of subjects) {
    if (aliasByName.has(subject)) continue;
    const match = registryByName.get(subject);
    if (!match) {
      // Unknown vessel → pending alias with a null imo, which IS the merge
      // queue. Plain insert: the backing index is partial, so ON CONFLICT
      // cannot name it (42P10) — see insertIgnoringDuplicate.
      const outcome = await insertIgnoringDuplicate(
        db,
        "vessel_aliases",
        { alias: subject, imo: null, confidence: NO_MATCH_CONFIDENCE, source: "extractor" },
        stats,
        `pending alias "${subject}"`,
      );
      if (outcome === "failed") continue; // do not claim a queue entry we failed to write
      aliasByName.set(subject, { imo: null, confidence: NO_MATCH_CONFIDENCE });
      aliasLinksByName.set(subject, [{ imo: null, confidence: NO_MATCH_CONFIDENCE, find_attempted_at: null }]);
      stats.merge_queue++;
      continue;
    }
    // fix #15: exact name alone is NOT enough (two vessels share names).
    // DWT corroboration (±10%) earns 0.9; without it cap at 0.85 → merge queue.
    const payloadDwt = statedDwt(unresolved, subject);
    const { confidence, source } = aliasMergeDecision({ registry_match: { imo: match.imo, dwt: match.dwt }, stated_dwt: payloadDwt });
    const outcome = await insertIgnoringDuplicate(
      db,
      "vessel_aliases",
      { alias: subject, imo: match.imo, confidence, source },
      stats,
      `alias "${subject}" → imo ${match.imo}`,
    );
    if (outcome === "failed") continue;
    aliasByName.set(subject, { imo: match.imo, confidence });
    aliasLinksByName.set(subject, [{ imo: match.imo, confidence, find_attempted_at: null }]);
    if (confidence < MERGE_CONFIDENCE) stats.merge_queue++;
  }

  for (const r of unresolved) {
    const match = aliasByName.get(normalizeName(String(r.payload.subject)));
    if (match?.imo && match.confidence >= MERGE_CONFIDENCE) {
      const ok = await updateChecked(
        db, "evidence", { imo: match.imo }, { column: "id", value: r.id },
        stats, `evidence ${r.id} imo link`,
      );
      if (!ok) continue;
      r.imo = match.imo;
      stats.resolved_imo++;
    }
  }

  // ---------- 1c. X52.2 — the circular-context verification rung (X47.D.30) ----------
  // What the deterministic pass parked below the bar — a name-only registry
  // match (0.85), a pending alias the vendor lane hasn't climbed, several
  // same-name hulls the band could not separate — is judged HERE, in the same
  // pass that writes the facets, so a NEW open_tonnage circular reaches the
  // matcher identified rather than waiting on a later sweep. The IMO is
  // assigned AFTER verification, never on similarity alone, never below the
  // 0.9 bar; the ladder lives in lib/pipeline/tonnage-identity.ts (a dynamic
  // import, the fleet-sync precedent — a static one closes a resolve ⇄
  // tonnage-identity module cycle over MERGE_CONFIDENCE). Capped per run; the
  // cadence drains the rest.
  const verifyRows = unresolved.filter((r) => r.imo == null && r.fact_type === "open_tonnage" && typeof r.payload?.subject === "string" && r.payload.subject);
  if (verifyRows.length > 0) {
    const bySubject = new Map<string, EvidenceRow[]>();
    for (const r of verifyRows) {
      const key = normalizeName(String(r.payload.subject));
      const list = bySubject.get(key) ?? [];
      list.push(r);
      bySubject.set(key, list);
    }
    // biggest groups first — one verification stamps every circular of the name
    const bySize = [...bySubject.entries()].sort((a, b) => b[1].length - a[1].length);
    const { resolveTonnageIdentity, applyTonnageIdentity } = await import("@/lib/pipeline/tonnage-identity");
    const planes = { aliasesByName: aliasLinksByName, hullsByName, hullByImo: vesselByImo };
    let attempted = 0;
    for (const [subject, members] of bySize) {
      if (attempted >= RESOLVE_VERIFY_CAP) {
        stats.verify_deferred += bySize.length - attempted;
        break;
      }
      attempted++;
      const context = members.slice(0, 5).map((r) => JSON.stringify(r.payload ?? {}).slice(0, 400)).join("\n");
      let verdict: IdentityVerdict;
      try {
        verdict = await resolveTonnageIdentity(planes, {
          subject: String(members[0].payload.subject),
          statedDwt: statedDwt(unresolved, subject) ?? null,
          context,
          tenantId: members[0].tenant_id,
        });
      } catch (e) {
        // a model outage is not a verdict — nothing is written, the next tick retries
        stats.errors.push(`verify "${subject}": ${(e as Error).message.slice(0, 200)}`);
        continue;
      }
      stats.model_calls += verdict.modelCalls;
      if (verdict.imo == null) { stats.verify_declined++; continue; }
      const applied = await applyTonnageIdentity(db, { alias: subject, evidenceIds: members.map((r) => r.id), verdict, dryRun: false });
      for (const e of applied.errors) stats.errors.push(`verify "${subject}": ${e}`);
      if (applied.errors.length > 0) continue; // a failed write keys no facet — the rows stay null and retry next tick
      for (const r of members) r.imo = verdict.imo; // in-memory too: the facet pass below keys them imo:<imo> now
      stats.verify_resolved++;
      stats.resolved_imo += members.length;
    }
  }

  // ---------- 1b. Market-cell resolution (fix #6 + App A #3: lane grain) ----------
  // "Route" on a market cell = TRADE LANE (load basin → discharge basin), not a
  // sea path. Most specific cell wins: class×lane when both port texts resolve
  // to seeded basins, class-only otherwise, never nothing-silently.
  const { data: classCells } = await db.from("market_cells").select("id, vessel_class").is("route_id", null);
  const cellByClass = new Map((classCells ?? []).map((c) => [c.vessel_class, c.id]));
  if (cellByClass.size === 0) {
    stats.warnings.push("NO class-level market_cells seeded — index/decay half of Zone 3 is unpopulated");
  }
  const { data: lanes, error: lanesErr } = await db
    .from("market_cell_lanes")
    .select("market_cell_id, vessel_class, load_region, disch_region");
  if (lanesErr) stats.warnings.push(`market_cell_lanes unavailable (${lanesErr.message}) — falling back to class grain; is 0009 applied?`);
  const cellMaps: CellMaps = {
    byLane: new Map((lanes ?? []).map((l) => [laneKey(l.vessel_class, l.load_region, l.disch_region), l.market_cell_id])),
    byClass: cellByClass,
  };
  const laneCellIds = new Set(cellMaps.byLane.values());
  const unmappedPortTexts = new Map<string, number>(); // loud coverage gaps, not silence
  for (const r of usable) {
    if (r.market_cell_id) continue;
    // Class from the registry when the vessel resolved; from the STATED dwt
    // when it didn't (cargo circulars and unresolved positions still deserve
    // a cell — the dwt bucket is the same grain the anonymizer publishes).
    const cls = (r.imo ? vesselByImo.get(r.imo)?.vessel_class : null) ?? dwtToClass(r.payload?.dwt as number | null) ?? null;
    const loadPort = (r.payload?.load_port as string | null) ?? null;
    const dischPort = (r.payload?.disch_port as string | null) ?? null;
    for (const p of [loadPort, dischPort]) {
      if (p && !resolveRegion(p)) unmappedPortTexts.set(p, (unmappedPortTexts.get(p) ?? 0) + 1);
    }
    const cell = resolveCell(cellMaps, cls, loadPort, dischPort);
    if (!cell) continue;
    const ok = await updateChecked(
      db, "evidence", { market_cell_id: cell.cellId }, { column: "id", value: r.id },
      stats, `evidence ${r.id} market_cell`,
    );
    if (ok) {
      r.market_cell_id = cell.cellId; // facets below pick the modal member cell
      stats.cells_resolved++;
      if (cell.grain === "lane") stats.lane_cells++;
    }
  }
  if (unmappedPortTexts.size > 0) {
    const top = [...unmappedPortTexts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
      .map(([t, n]) => `"${t}"×${n}`).join(", ");
    stats.warnings.push(`unmapped port texts (add to REGION_ALIASES to gain lane grain): ${top}`);
  }

  // ---------- 2. Common-root dedup + 3. noisy-OR corroboration ----------
  // Structured parts ride the map value — a delimited string key would have to
  // be parsed back, and cargo keys CONTAIN the delimiter (cg|grain|q45|…) which
  // truncated every stem to the same "cg" facet row (bug-bounty HIGH).
  interface FacetGroup {
    tenantId: string;
    factType: string;
    sKey: string;
    rows: EvidenceRow[];
  }
  const groups = new Map<string, FacetGroup>();
  for (const r of usable) {
    // X3.1: cargo_order evidence keys by stem identity, not by commodity name
    const key = r.fact_type === "cargo_order"
      ? cargoSubjectKey(r)
      : subjectKey(r.imo, (r.payload?.subject as string) ?? null);
    if (!key) {
      if (r.fact_type === "cargo_order") stats.skipped_no_key++; // stem lacks route/laycan — counted, never silent
      continue;
    }
    const gk = `${r.tenant_id}|${r.fact_type}|${key}`;
    if (!groups.has(gk)) groups.set(gk, { tenantId: r.tenant_id, factType: r.fact_type, sKey: key, rows: [] });
    groups.get(gk)!.rows.push(r);
  }

  // X42.22 (the root defect): a name-keyed subject must not reach the
  // matcher anonymous when the alias lane has ALREADY resolved it. One
  // batched lookup — name-keyed subjects inherit vessel_aliases.imo; a
  // member row carrying an imo hands it to the facet too. Without this the
  // facet's typed columns stayed NULL while the answer sat in the alias
  // table (SNP PAZAR, 2026-08-06: the board's best candidate, invisible).
  const nameKeys = [...new Set(
    [...groups.values()]
      .map((g) => g.sKey)
      .filter((k) => k.startsWith("name:"))
      .map((k) => k.slice("name:".length)),
  )];
  const aliasImoByName = new Map<string, number>();
  if (nameKeys.length) {
    const { data: aliases, error: alErr } = await db
      .from("vessel_aliases")
      .select("alias, imo")
      .in("alias", nameKeys)
      .not("imo", "is", null);
    if (alErr) stats.warnings.push(`alias-imo lookup (X42.22): ${alErr.message}`);
    for (const a of aliases ?? []) {
      if (a.imo != null && !aliasImoByName.has(a.alias as string)) aliasImoByName.set(a.alias as string, a.imo as number);
    }
  }

  for (const { tenantId, factType, sKey, rows: members } of groups.values()) {

    const roots = new Map<string, EvidenceRow>();
    for (const r of members) {
      const sig = rootSignature(r);
      const existing = roots.get(sig);
      if (!existing || (r.base_confidence ?? 0) > (existing.base_confidence ?? 0)) roots.set(sig, r);
    }
    // fix #8: σ per (unit, currency) partition — never across units
    const byUnit = new Map<string, EvidenceRow[]>();
    for (const r of roots.values()) {
      if (typeof r.payload?.value !== "number") continue;
      const uk = `${r.payload.unit ?? "?"}|${r.payload.currency ?? "?"}`;
      if (!byUnit.has(uk)) byUnit.set(uk, []);
      byUnit.get(uk)!.push(r);
    }
    for (const partition of byUnit.values()) {
      if (partition.length < 3) continue;
      const vals = partition.map((r) => r.payload.value as number);
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length);
      if (sd === 0) continue;
      for (const r of partition) {
        if (Math.abs((r.payload.value as number) - mean) > 3 * sd) {
          const ok = await updateChecked(
            db, "evidence", { quarantined: true }, { column: "id", value: r.id },
            stats, `evidence ${r.id} outlier quarantine`,
          );
          // Only drop it from the corroboration set if it really is quarantined;
          // otherwise the facet silently excludes a row the DB still trusts.
          if (!ok) continue;
          roots.delete(rootSignature(r));
          stats.outliers_quarantined++;
        }
      }
    }

    const combined = noisyOr(
      [...roots.values()].map((r) => ({
        confidence: r.base_confidence ?? 0.5,
        weight: TIER_WEIGHT[(r.payload?.source_tier as number) ?? 2] ?? TIER_WEIGHT[2],
      })),
    );

    const times = members.map((r) => r.observed_at).sort();
    // X42.22: imo from the key, else the alias lane's prior resolution, else
    // any member row that carries one — identity flows to the typed column
    const imo = sKey.startsWith("imo:")
      ? Number(sKey.slice(4))
      : aliasImoByName.get(sKey.slice("name:".length)) ?? members.find((r) => r.imo != null)?.imo ?? null;
    // Facet cell = the modal cell among member rows, preferring LANE grain over
    // class grain (a facet mixing "supramax anywhere" with "supramax USG→Cont"
    // should decay at the lane's rate). Ties break on lowest id — deterministic.
    const cellVotes = new Map<number, number>();
    for (const r of members) {
      if (r.market_cell_id != null) cellVotes.set(r.market_cell_id, (cellVotes.get(r.market_cell_id) ?? 0) + 1);
    }
    let cellId: number | null = null;
    for (const [id, votes] of [...cellVotes.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])) {
      if (cellId === null) cellId = id;
      if (laneCellIds.has(id)) { cellId = id; break; } // first lane cell in vote order wins
    }
    if (cellId === null && imo) cellId = cellByClass.get(vesselByImo.get(imo)?.vessel_class ?? "") ?? null;

    const { error: upErr } = await db.from("evidence_facets").upsert(
      {
        tenant_id: tenantId, fact_type: factType, subject_key: sKey, imo,
        market_cell_id: cellId,
        combined_confidence: combined,
        n_logical_sources: roots.size,
        n_evidence: members.length,
        window_from: times[0], window_to: times[times.length - 1],
        // X42.3/X42.4: the DECLARED window end + 3d — an expired declared
        // position stops feeding every matching read (the views gate on it)
        valid_until: facetValidUntil(members),
        computed_at: new Date().toISOString(),
      },
      { onConflict: "tenant_id,fact_type,subject_key" },
    );
    if (upErr) stats.errors.push(`${tenantId}|${factType}|${sKey}: ${upErr.message}`);
    else stats.facets_upserted++;
  }

  if (stats.facets_upserted > 0 && stats.cells_resolved === 0) {
    stats.warnings.push("facets upserted but ZERO market cells resolved — index will stay empty; check vessel_class values against market_cells seed");
  }

  if (stats.skipped_no_key > 0) {
    stats.warnings.push(
      `${stats.skipped_no_key} cargo_order row(s) skipped — no identity key (missing route/laycan); an extraction coverage gap, counted loudly, never silently dropped`,
    );
  }

  await appendAuditLog(db, "worker:resolve", { window_days: WINDOW_DAYS, stats });
  return stats;
}
