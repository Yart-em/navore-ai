import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { contributorHashHex } from "@/lib/pipeline/anonymize";
import {
  releaseAt,
  releaseBucket,
  endOfDayUtc,
  type MarketDataClass,
} from "@/lib/market/embargo";
import {
  fixtureKey,
  tonnageKey,
  cargoKey,
  negoKey,
  reduceRateClaims,
  attributionTag,
  type RateClaim,
} from "@/lib/market/identity";
import { assertNoContributorFields } from "@/lib/market/contributor";
import { redactTermsHeadline } from "@/lib/market/redact";
import { encryptAccountName, decryptAccountName } from "@/lib/market/account-crypto";
import { resolveRegion } from "@/lib/market-cells";
import { runSignalsFit } from "@/lib/pipeline/signals-fit";

/**
 * The release worker (Market-Execution-SOW X1.1, cron :13 — :07 is taken by
 * outreach-send, staggered deliberately).
 *
 * Moves private-plane rows past their embargo into the market plane:
 *   sources:  evidence (open_tonnage, cargo_order) · fixtures · negotiation_rounds
 *   rules:    release_at = EVENT time + class embargo (never ingestion time;
 *             a day-precision fixed_on is END-OF-DAY, never midnight-collapse);
 *             released_at floored to 15-minute buckets (timing side-channel);
 *             a contribution flagged private (P&C, X8.2) before its embargo
 *             never releases, never counts, and never ships its claims —
 *             the re-check at flip time FAILS CLOSED on any query error;
 *             contributor identity lives ONLY in market_contributions;
 *             sanctions-failed vessels release WITH sanctions_flag — never
 *             suppressed (suppression would be silent dropping).
 *
 * Consumption cursors (0039, the anonymizer's fix #9 applied for real): each
 * source row's `released_at` advances for every terminal outcome, so a run
 * never re-scans a finished backlog. Evidence/fixtures: terminal = contributed
 * OR unmappable (payload immutable). Rounds: no-key skips stay candidates
 * (cargo_orders may arrive later); private-flagged rows stay candidates
 * (unflagging is possible before the embargo).
 *
 * Every write's error lands in stats.errors — a worker that reports success
 * while writing nothing is the worst failure mode in the pipeline.
 */

const EVIDENCE_BATCH = 500;
const EVIDENCE_WINDOW_DAYS = 35; // > max embargo + late-hearing slack
const IN_CHUNK = 200;            // PostgREST URL-length bound for .in() filters
const MARKET_TABLES = ["market_tonnage", "market_cargoes", "market_negos", "market_fixtures"] as const;
type MarketTable = (typeof MARKET_TABLES)[number];

export interface ReleaseStats {
  evidence_scanned: number;
  fixtures_scanned: number;
  rounds_scanned: number;
  rows_written: Record<MarketTable, number>;
  contributions_added: number;
  released: number;
  subs_updated: number;
  accounts_revealed: number;
  skipped_no_key: number;
  skipped_private: number;
  cursor_advanced: number;
  warnings: string[];
  errors: string[];
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const up = (v: string | null): string | null => (v ? v.toUpperCase() : null);
/** ISO-shaped, calendar-validated dates ONLY — the third instance of the
 * "05 Septemb" wedge class (2026-08-12): raw broker text ("early August" →
 * "early Augu") was sliced into market_tonnage.open_date, failing ~97% of
 * release inserts silently. Non-ISO text → null (honest absence, the row
 * still lands); the parse belongs to the extractor/X42.33o, never a slice. */
const dayOnly = (v: string | null): string | null => {
  if (!v) return null;
  const m = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]|\s*$)/.exec(v);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
};
/** integer columns never see a decimal (the "56466.6" class, same run). */
const intOrNull = (v: unknown): number | null => {
  const n = num(v);
  return n == null ? null : Math.round(n);
};
const chunksOf = <T,>(arr: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

/* ─────────────────── pure source → market-row mapping ─────────────────── */

interface EvidenceLike {
  imo: number | null;
  payload: Record<string, unknown>;
}

/** open_tonnage evidence → market_tonnage identity + fields. null = unmappable (loud skip upstream). */
export function tonnageFromEvidence(e: EvidenceLike): {
  key: string;
  fields: Record<string, unknown>;
} | null {
  const p = e.payload;
  const key = tonnageKey({
    vessel: { imo: e.imo, name: str(p.subject), dwt: num(p.dwt) },
    open_port: str(p.load_port),
    open_date: str(p.laycan_from),
  });
  if (!key) return null;
  return {
    key,
    fields: {
      imo: e.imo,
      vessel_name: str(p.subject),
      dwt: intOrNull(p.dwt),
      open_port: up(str(p.load_port)),
      open_date: dayOnly(str(p.laycan_from)),
    },
  };
}

/** cargo_order evidence → market_cargoes. Commodity rides in `subject`; account class stays 'unknown' until extraction grows account fields. */
export function cargoFromEvidence(e: EvidenceLike): {
  key: string;
  fields: Record<string, unknown>;
} | null {
  const p = e.payload;
  const key = cargoKey({
    commodity: str(p.subject),
    qty_mt: num(p.value),
    load: str(p.load_port),
    disch: str(p.disch_port),
    laycan_from: str(p.laycan_from),
  });
  if (!key) return null;
  return {
    key,
    fields: {
      commodity: str(p.subject),
      qty_mt: num(p.value),
      load_port: up(str(p.load_port)),
      disch_port: up(str(p.disch_port)),
      laycan_from: dayOnly(str(p.laycan_from)),
      laycan_to: dayOnly(str(p.laycan_to)),
      account_class: "unknown",
    },
  };
}

interface FixtureLike {
  id?: string;
  imo: number | null;
  detected_vessel: { name?: string; dwt?: number } | null;
  rate?: { value?: number; unit?: string; currency?: string } | null;
  terms?: { text?: string; load_port?: string; disch_port?: string; laycan_from?: string; laycan_to?: string } | null;
  fixed_on: string | null;
  heard_at?: string | null;
  detection_confidence?: number | null;
  subs_status?: string | null;
}

/** The event time for a fixtures row: fixed_on is day-precision → END-OF-DAY
 *  (the embargo is never under-delivered); garbage or absent → heard_at. */
export function fixtureEventTime(f: { fixed_on: string | null; heard_at?: string | null }): Date {
  if (f.fixed_on) {
    try {
      return endOfDayUtc(f.fixed_on);
    } catch {
      // LLM-printed garbage date — fall through to the heard timestamp
    }
  }
  if (f.heard_at) return new Date(f.heard_at);
  return new Date(); // heard_at is NOT NULL on 0033+ rows; defensive only
}

/** fixtures row → market_fixtures identity + fields (rate_basis stays null: §2.6a, basis-unknown never aggregates). */
export function fixtureToMarketRow(f: FixtureLike): {
  key: string;
  fields: Record<string, unknown>;
  claim: RateClaim | null;
} | null {
  const dv = f.detected_vessel ?? {};
  const terms = f.terms ?? {};
  const key = fixtureKey({
    vessel: { imo: f.imo, name: dv.name ?? null, dwt: dv.dwt ?? null },
    load: terms.load_port ?? null,
    disch: terms.disch_port ?? null,
    laycan_from: terms.laycan_from ?? null,
  });
  if (!key) return null;
  const claim: RateClaim | null =
    f.rate?.value != null
      ? {
          rate: f.rate.value,
          basis: null, // extraction does not capture fio/fiost yet — stored, shown, never aggregated
          confidence: f.detection_confidence ?? 0.5,
          heard_at: fixtureEventTime({ fixed_on: f.fixed_on, heard_at: f.heard_at ?? null }).toISOString(),
          src: f.id, // re-tagged with the salted attributionTag at the wall (contribute)
        }
      : null;
  return {
    key,
    fields: {
      imo: f.imo,
      vessel_name: dv.name ?? null,
      dwt: intOrNull(dv.dwt),
      rate_value: f.rate?.value ?? null,
      rate_unit: f.rate?.unit ?? null,
      rate_currency: f.rate?.currency ?? null,
      load_port: up(terms.load_port ?? null),
      disch_port: up(terms.disch_port ?? null),
      laycan_from: dayOnly(terms.laycan_from ?? null),
      laycan_to: dayOnly(terms.laycan_to ?? null),
      // X8.1: terms.text is unconstrained LLM free text on the PRIVATE plane;
      // the shared plane gets it only through the redaction wall (round-5
      // CRITICAL — commissions and beneficiary names were reaching every
      // participating tenant verbatim). Never pass terms.text directly.
      //
      // Restored by session `eval` 2026-07-27 after an uncommitted edit on the
      // shared tree removed this call. The guard here worked as designed:
      // tests/market-redact.test.ts "the release wall: fixtureToMarketRow never
      // emits raw terms.text" pins the OUTPUT of this function, so the removal
      // left the suite RED rather than silently green. It sat red in the
      // working tree instead of being noticed — which is a process gap, not a
      // test gap. The eval gate genuinely cannot see this (no golden case
      // scores fixtureToMarketRow); the unit test is the only thing standing
      // here, so do not weaken it into a source-text check.
      terms_headline: redactTermsHeadline(terms.text ?? null).text,
      fixed_on: dayOnly(f.fixed_on),
      subs_status: f.subs_status ?? "on_subs",
    },
    claim,
  };
}

/**
 * The subs-state transition (X1.5): null never overwrites; on_subs never
 * downgrades a terminal state; clean ↔ failed flips on the newest report —
 * corrections propagate, and a fixture released at 12h that fails subs at 48h
 * must flip everywhere.
 */
export function nextSubsStatus(current: string | null, incoming: string | null): string | null {
  if (!incoming) return current;
  if (!current) return incoming;
  if (current === incoming) return current;
  if (incoming === "on_subs") return current;
  return incoming;
}

/* ───────────────────────────── the worker ───────────────────────────── */

export async function runReleaseWorker(): Promise<ReleaseStats> {
  const db = supabaseAdmin();
  const now = new Date();
  /** X4.1: fixtures newly released per lane this run — the event trigger for refits. */
  const laneReleased = new Map<string, number>();
  const countLane = (vesselClass: unknown, load: unknown, disch: unknown) => {
    const cls = typeof vesselClass === "string" && vesselClass ? vesselClass.toLowerCase() : null;
    const lr = resolveRegion(typeof load === "string" ? load : null);
    const dr = resolveRegion(typeof disch === "string" ? disch : null);
    if (!cls || !lr || !dr) return;
    const k = `${cls}|${lr}|${dr}`;
    laneReleased.set(k, (laneReleased.get(k) ?? 0) + 1);
  };
  const stats: ReleaseStats = {
    evidence_scanned: 0, fixtures_scanned: 0, rounds_scanned: 0,
    rows_written: { market_tonnage: 0, market_cargoes: 0, market_negos: 0, market_fixtures: 0 },
    contributions_added: 0, released: 0, subs_updated: 0, accounts_revealed: 0,
    skipped_no_key: 0, skipped_private: 0, cursor_advanced: 0, warnings: [], errors: [],
  };

  /** Advance the consumption cursor for a batch of terminal source ids. */
  const advanceCursor = async (table: "evidence" | "fixtures" | "negotiation_rounds", ids: string[]) => {
    for (const chunk of chunksOf(ids.filter(Boolean), IN_CHUNK)) {
      if (!chunk.length) continue;
      const { error } = await db.from(table).update({ released_at: now.toISOString() }).in("id", chunk);
      if (error) stats.errors.push(`cursor ${table}: ${error.message}`);
      else stats.cursor_advanced += chunk.length;
    }
  };

  /** Upsert a market row + record the contribution. The contributor hash is the
   *  ONLY identity that crosses — and only into the side table. */
  const contribute = async (
    table: MarketTable,
    dataClass: MarketDataClass,
    key: string,
    fields: Record<string, unknown>,
    source: { table: string; id: string; tenantId: string; eventTime: Date; extractorVersion?: string | null; modelId?: string | null },
    extra?: { claim?: RateClaim | null; sanctionsFlag?: boolean },
  ): Promise<{ id: string; releasedNow: boolean } | null> => {
    const contribReleaseAt = releaseAt(dataClass, source.eventTime);
    const due = now.getTime() >= contribReleaseAt.getTime();
    let hash: string;
    try {
      hash = contributorHashHex(source.tenantId);
    } catch (e) {
      stats.errors.push(`contributor hash failed (ANON_SALT configured?): ${(e as Error).message}`);
      throw e; // without attribution the market plane cannot run — fail closed, fail loud
    }

    // The claim's attribution TAG is computed at the wall: the raw source id
    // never enters a tenant-readable row (the flip recomputes the same tag
    // from market_contributions to strip).
    const taggedExtra =
      extra?.claim?.src != null
        ? { ...extra, claim: { ...extra.claim, src: attributionTag(source.table, source.id) } }
        : extra;

    const rowPayload: Record<string, unknown> = {
      ...fields,
      // sanctions_flag exists ONLY on tonnage and fixtures (0033) — adding it
      // to cargoes/negos payloads makes every insert fail PGRST204, forever
      // (round-2 HIGH: the whole cargo class was structurally dead).
      ...(extra?.sanctionsFlag !== undefined && (table === "market_tonnage" || table === "market_fixtures")
        ? { sanctions_flag: extra.sanctionsFlag }
        : {}),
      extractor_version: source.extractorVersion ?? null,
      model_id: source.modelId ?? null,
    };
    assertNoContributorFields(rowPayload); // throws before the DB ever sees a leak

    // literal select strings (supabase types parse them); fixtures needs the claims + subs
    // X1.3: a TOMBSTONED row (merged_into set) is invisible here — a contribution
    // keyed like an absorbed row inserts fresh and the next cross-tenant pass
    // folds it into the canonical again (convergent, self-healing).
    const existing = (
      table === "market_fixtures"
        ? (await db.from(table).select("id, rate_claims, subs_status, is_released").eq("identity_key", key).is("merged_into", null).maybeSingle())
        : (await db.from(table).select("id, is_released").eq("identity_key", key).maybeSingle())
    ) as { data: { id: string; rate_claims?: RateClaim[]; subs_status?: string | null; is_released?: boolean } | null; error: { message: string } | null };
    if (existing.error) {
      stats.errors.push(`${table} lookup ${key}: ${existing.error.message}`);
      return null; // never fall through to a blind insert (bug-bounty HIGH-1)
    }
    const existingRow = existing.data;

    let rowId: string;
    let releasedNow = false;
    if (!existingRow) {
      const claims = taggedExtra?.claim ? [taggedExtra.claim] : [];
      const reduced = table === "market_fixtures" ? reduceRateClaims(claims) : null;
      const { data: inserted, error: insErr } = await db
        .from(table)
        .insert({
          identity_key: key,
          ...rowPayload,
          ...(reduced
            ? { rate_claims: claims, disputed: reduced.disputed, aggregable: reduced.aggregable }
            : {}),
          corroboration_n: 1,
          first_heard_at: source.eventTime.toISOString(),
          release_at: contribReleaseAt.toISOString(),
          is_released: due,
          released_at: due ? releaseBucket(now).toISOString() : null,
        })
        .select("id")
        .single();
      if (insErr) {
        stats.errors.push(`${table} insert ${key}: ${insErr.message}`);
        return null;
      }
      rowId = inserted.id;
      stats.rows_written[table]++;
      if (due) {
        stats.released++;
        releasedNow = true;
      }
    } else {
      rowId = existingRow.id;
      // A corroboration never erases what the row already knows: nulls from a
      // sparse later contribution do not overwrite (round-2 LOW).
      const patch: Record<string, unknown> = Object.fromEntries(
        Object.entries(rowPayload).filter(([, v]) => v !== null),
      );
      if (table === "market_fixtures") {
        // X1.5: the living subs field follows the transition table in the UPDATE
        // path too — a subs-less corroboration never downgrades a terminal state.
        patch.subs_status = nextSubsStatus(existingRow.subs_status ?? null, (rowPayload.subs_status as string | null) ?? null);
        if (taggedExtra?.claim) {
          // Idempotent append: the same source never contributes its claim twice.
          const prior = (existingRow.rate_claims as RateClaim[]) ?? [];
          const claims = taggedExtra.claim.src && prior.some((c) => c.src === taggedExtra.claim!.src)
            ? prior
            : [...prior, taggedExtra.claim];
          const reduced = reduceRateClaims(claims);
          patch.rate_claims = claims;
          patch.disputed = reduced.disputed;
          patch.aggregable = reduced.aggregable;
          patch.rate_value = reduced.headline_rate ?? patch.rate_value;
          patch.rate_basis = reduced.headline_basis;
        }
      }
      const { error: updErr } = await db.from(table).update(patch).eq("id", rowId);
      if (updErr) stats.errors.push(`${table} update ${key}: ${updErr.message}`);
    }

    const { error: cErr } = await db.from("market_contributions").insert({
      market_table: table,
      market_row_id: rowId,
      contributor_hash: hash,
      source_table: source.table,
      source_id: source.id,
      release_at: contribReleaseAt.toISOString(),
      heard_at: source.eventTime.toISOString(),
    });
    if (cErr) {
      if (cErr.code !== "23505") {
        stats.errors.push(`contribution ${key}: ${cErr.message}`);
        // A failed contribution is NOT terminal — returning the row id would
        // let the caller advance the consumption cursor and lose the source
        // forever (and leave the P&C hatch blind to it). Retry next run.
        return null;
      }
      // 23505 = this contributor already counted for this row — correct, not an error
    } else {
      stats.contributions_added++;
      const { count } = await db
        .from("market_contributions")
        .select("id", { count: "exact", head: true })
        .eq("market_table", table)
        .eq("market_row_id", rowId)
        .is("excluded_at", null);
      if (count != null) {
        const { error: nErr } = await db.from(table).update({ corroboration_n: count }).eq("id", rowId);
        if (nErr) stats.errors.push(`${table} corroboration_n ${key}: ${nErr.message}`);
      }
    }
    return { id: rowId, releasedNow };
  };

  // ── Phase A1: evidence-sourced classes (tonnage, cargo) ──
  const since = new Date(now.getTime() - EVIDENCE_WINDOW_DAYS * 86_400_000).toISOString();
  const { data: evidenceRows, error: evErr } = await db
    .from("evidence")
    .select("id, tenant_id, fact_type, payload, imo, observed_at, base_confidence, extractor_version, model_id, private")
    .in("fact_type", ["open_tonnage", "cargo_order"])
    .eq("quarantined", false)
    .eq("is_own_origin", false) // echo-chamber guard travels to the market plane (X0)
    .eq("private", false)       // P&C hatch at write time (X8.2)
    .is("released_at", null)    // 0039 consumption cursor: never re-scan a finished backlog
    .gte("observed_at", since)
    .order("observed_at", { ascending: true })
    .limit(EVIDENCE_BATCH);
  if (evErr) {
    stats.errors.push(`evidence scan failed: ${evErr.message}`);
  } else {
    stats.evidence_scanned = evidenceRows?.length ?? 0;
    const { count: privateCount } = await db
      .from("evidence")
      .select("id", { count: "exact", head: true })
      .in("fact_type", ["open_tonnage", "cargo_order"])
      .eq("quarantined", false)
      .eq("is_own_origin", false)
      .eq("private", true)
      .is("released_at", null)
      .gte("observed_at", since);
    stats.skipped_private += privateCount ?? 0;

    const ids = (evidenceRows ?? []).map((r) => r.id);
    // head-of-chain only: a superseded row's correction speaks for it (X1.5)
    let supersededIds = new Set<string>();
    let precheckFailed = false;
    for (const chunk of chunksOf(ids, IN_CHUNK)) {
      const { data: superseded, error: sErr } = chunk.length
        ? await db.from("evidence").select("supersedes_id").in("supersedes_id", chunk)
        : { data: [], error: null };
      if (sErr) {
        stats.errors.push(`supersedes pre-check failed: ${sErr.message} — phase A1 skipped (fail closed)`);
        precheckFailed = true;
        break;
      }
      for (const s of superseded ?? []) supersededIds.add(s.supersedes_id as string);
    }

    let contributed = new Set<string>();
    if (!precheckFailed) {
      for (const chunk of chunksOf(ids, IN_CHUNK)) {
        const { data: already, error: aErr } = chunk.length
          ? await db.from("market_contributions").select("source_id").eq("source_table", "evidence").in("source_id", chunk)
          : { data: [], error: null };
        if (aErr) {
          stats.errors.push(`contributions pre-check failed: ${aErr.message} — phase A1 skipped (fail closed)`);
          precheckFailed = true;
          break;
        }
        for (const c of already ?? []) contributed.add(c.source_id as string);
      }
    }

    if (!precheckFailed) {
      const imos = [...new Set((evidenceRows ?? []).map((r) => r.imo).filter(Boolean))] as number[];
      const vesselByImo = new Map<number, { vessel_class: string | null; sanctions_status: string }>();
      for (const chunk of chunksOf(imos, IN_CHUNK)) {
        const { data: vs, error: vsErr } = chunk.length
          ? await db.from("vessels").select("imo, vessel_class, sanctions_status").in("imo", chunk)
          : { data: [], error: null };
        if (vsErr) {
          stats.errors.push(`A1 vessels join failed: ${vsErr.message} — class/sanctions lookup degraded loudly`);
          break;
        }
        for (const v of vs ?? []) vesselByImo.set(v.imo, v);
      }

      const terminal: string[] = [];
      for (const e of evidenceRows ?? []) {
        if (supersededIds.has(e.id)) {
          terminal.push(e.id); // superseded: terminal — the correction carries it
          continue;
        }
        if (contributed.has(e.id)) {
          terminal.push(e.id); // crash-recovery: the cursor catches up even for rows contributed by an earlier run
          continue;
        }
        const mapped =
          e.fact_type === "open_tonnage" ? tonnageFromEvidence(e) : cargoFromEvidence(e);
        if (!mapped) {
          stats.skipped_no_key++;
          terminal.push(e.id); // payload immutable — it can never gain a key
          continue;
        }
        const vessel = e.imo ? vesselByImo.get(e.imo) : null;
        if (vessel?.vessel_class && e.fact_type === "open_tonnage") mapped.fields.vessel_class = vessel.vessel_class;
        const table: MarketTable = e.fact_type === "open_tonnage" ? "market_tonnage" : "market_cargoes";
        const dataClass: MarketDataClass = e.fact_type === "open_tonnage" ? "tonnage" : "cargo";
        const res = await contribute(table, dataClass, mapped.key, mapped.fields, {
          table: "evidence",
          id: e.id,
          tenantId: e.tenant_id,
          eventTime: new Date(e.observed_at),
          extractorVersion: e.extractor_version,
          modelId: e.model_id,
        }, { sanctionsFlag: vessel?.sanctions_status === "flagged" });
        if (res) terminal.push(e.id);
        // a null result already logged its error and stays a candidate for retry
      }
      await advanceCursor("evidence", terminal);
    }
  }

  // ── Phase A2: fixtures ──
  const { data: fixtureRows, error: fxErr } = await db
    .from("fixtures")
    .select("id, tenant_id, imo, detected_vessel, rate, terms, fixed_on, heard_at, detection_confidence, subs_status, model_id, detector_version, private")
    .eq("private", false)
    .is("released_at", null)
    .order("heard_at", { ascending: true })
    .limit(EVIDENCE_BATCH);
  if (fxErr) {
    stats.errors.push(`fixtures scan failed: ${fxErr.message}`);
  } else {
    stats.fixtures_scanned = fixtureRows?.length ?? 0;
    const { count: privateFx } = await db
      .from("fixtures")
      .select("id", { count: "exact", head: true })
      .eq("private", true)
      .is("released_at", null);
    stats.skipped_private += privateFx ?? 0;

    const fids = (fixtureRows ?? []).map((f) => f.id);
    let contributedF = new Set<string>();
    let precheckFailed = false;
    for (const chunk of chunksOf(fids, IN_CHUNK)) {
      const { data: alreadyF, error: afErr } = chunk.length
        ? await db.from("market_contributions").select("source_id").eq("source_table", "fixtures").in("source_id", chunk)
        : { data: [], error: null };
      if (afErr) {
        stats.errors.push(`fixture contributions pre-check failed: ${afErr.message} — phase A2 skipped (fail closed)`);
        precheckFailed = true;
        break;
      }
      for (const c of alreadyF ?? []) contributedF.add(c.source_id as string);
    }

    if (!precheckFailed) {
      const imos = [...new Set((fixtureRows ?? []).map((f) => f.imo).filter(Boolean))] as number[];
      const vesselByImo = new Map<number, { vessel_class: string | null; sanctions_status: string }>();
      for (const chunk of chunksOf(imos, IN_CHUNK)) {
        const { data: vs, error: vsErr } = chunk.length
          ? await db.from("vessels").select("imo, vessel_class, sanctions_status").in("imo", chunk)
          : { data: [], error: null };
        if (vsErr) {
          stats.errors.push(`A2 vessels join failed: ${vsErr.message} — class/sanctions lookup degraded loudly`);
          break;
        }
        for (const v of vs ?? []) vesselByImo.set(v.imo, v);
      }

      const terminal: string[] = [];
      for (const f of fixtureRows ?? []) {
        const mapped = fixtureToMarketRow(f);
        if (!mapped) {
          if (!contributedF.has(f.id)) stats.skipped_no_key++;
          terminal.push(f.id); // fields immutable — it can never gain a key
          continue;
        }
        if (contributedF.has(f.id)) {
          terminal.push(f.id); // cursor catches up; subs propagation runs in its own pass below
          continue;
        }
        const vessel = f.imo ? vesselByImo.get(f.imo) : null;
        if (vessel?.vessel_class) mapped.fields.vessel_class = vessel.vessel_class;
        const eventTime = fixtureEventTime(f);
        const res = await contribute("market_fixtures", "fixture", mapped.key, mapped.fields, {
          table: "fixtures",
          id: f.id,
          tenantId: f.tenant_id,
          eventTime,
          extractorVersion: f.detector_version,
          modelId: f.model_id,
        }, { claim: mapped.claim, sanctionsFlag: vessel?.sanctions_status === "flagged" });
        if (res) {
          terminal.push(f.id);
          // X4.1: only a NEW release counts toward the lane's refit trigger —
          // a corroboration of an already-released row is not new information.
          if (res.releasedNow) countLane(mapped.fields.vessel_class, mapped.fields.load_port, mapped.fields.disch_port);
        }
      }
      await advanceCursor("fixtures", terminal);
    }
  }

  // ── Phase A2b: living subs propagation (X1.5), independent of the cursor ──
  const { data: subsRows, error: subsErr } = await db
    .from("fixtures")
    .select("id, imo, detected_vessel, terms, fixed_on, subs_status")
    .not("subs_status", "is", null)
    .eq("private", false) // the hatch binds propagation too — a flagged fixture stops pushing state
    .order("updated_at", { ascending: false }) // corrections touch updated_at, not heard_at (0043) — old rows no longer fall out of the window
    .limit(EVIDENCE_BATCH);
  if (subsErr) {
    stats.errors.push(`subs scan failed: ${subsErr.message}`);
  } else {
    for (const f of subsRows ?? []) {
      const mapped = fixtureToMarketRow(f);
      if (!mapped) continue;
      const { data: mrow } = await db.from("market_fixtures").select("id, subs_status").eq("identity_key", mapped.key).is("merged_into", null).maybeSingle();
      if (mrow) {
        const next = nextSubsStatus(mrow.subs_status, f.subs_status ?? null);
        if (next !== mrow.subs_status) {
          const { error: sErr } = await db.from("market_fixtures").update({ subs_status: next }).eq("id", mrow.id);
          if (sErr) stats.errors.push(`subs propagate ${mapped.key}: ${sErr.message}`);
          else stats.subs_updated++;
        }
      }
    }
  }

  // ── Phase A3: firm negotiation rounds (3h embargo) ──
  const { data: rounds, error: rErr } = await db
    .from("negotiation_rounds")
    .select("id, tenant_id, negotiation_id, round_no, value, unit, currency, occurred_at")
    .is("released_at", null)
    .order("occurred_at", { ascending: true })
    .limit(EVIDENCE_BATCH);
  if (rErr) {
    stats.errors.push(`rounds scan failed: ${rErr.message}`);
  } else {
    stats.rounds_scanned = rounds?.length ?? 0;
    const negoIds = [...new Set((rounds ?? []).map((r) => r.negotiation_id))];
    // Joins are chunked (URL bound) AND error-checked — an unchecked failure
    // empties the map and every round is silently skipped while the scan
    // reports 500 processed (round-2 MEDIUM).
    let precheckFailed = false;
    const negoById = new Map<string, { id: string; imo: number | null; cargo_order_id: string | null; private: boolean }>();
    for (const chunk of chunksOf(negoIds, IN_CHUNK)) {
      const { data: negos, error: nErr } = chunk.length
        ? await db.from("negotiations").select("id, imo, cargo_order_id, private").in("id", chunk)
        : { data: [], error: null };
      if (nErr) {
        stats.errors.push(`negotiations join failed: ${nErr.message} — phase A3 skipped (fail closed)`);
        precheckFailed = true;
        break;
      }
      for (const n of negos ?? []) negoById.set(n.id, n);
    }
    const orderIds = [...new Set([...negoById.values()].map((n) => n.cargo_order_id).filter(Boolean))] as string[];
    const orderById = new Map<string, { id: string; load_port: string | null; disch_port: string | null; laycan_from: string | null }>();
    if (!precheckFailed) {
      for (const chunk of chunksOf(orderIds, IN_CHUNK)) {
        const { data: orders, error: oErr } = chunk.length
          ? await db.from("cargo_orders").select("id, load_port, disch_port, laycan_from").in("id", chunk)
          : { data: [], error: null };
        if (oErr) {
          stats.errors.push(`cargo_orders join failed: ${oErr.message} — phase A3 skipped (fail closed)`);
          precheckFailed = true;
          break;
        }
        for (const o of orders ?? []) orderById.set(o.id, o);
      }
    }
    const imos = [...new Set([...negoById.values()].map((n) => n.imo).filter(Boolean))] as number[];
    const classByImo = new Map<number, string | null>();
    if (!precheckFailed && imos.length) {
      const { data: vs, error: vErr3 } = await db.from("vessels").select("imo, vessel_class").in("imo", imos);
      if (vErr3) stats.errors.push(`vessels join failed: ${vErr3.message} — class lookup degraded loudly`);
      for (const v of vs ?? []) classByImo.set(v.imo, v.vessel_class);
    }

    const roundIds = (rounds ?? []).map((r) => r.id);
    let contributedR = new Set<string>();
    for (const chunk of chunksOf(roundIds, IN_CHUNK)) {
      const { data: alreadyR, error: arErr } = chunk.length
        ? await db.from("market_contributions").select("source_id").eq("source_table", "negotiation_rounds").in("source_id", chunk)
        : { data: [], error: null };
      if (arErr) {
        stats.errors.push(`round contributions pre-check failed: ${arErr.message} — phase A3 skipped (fail closed)`);
        precheckFailed = true;
        break;
      }
      for (const c of alreadyR ?? []) contributedR.add(c.source_id as string);
    }

    if (!precheckFailed) {
      const terminal: string[] = [];
      for (const round of rounds ?? []) {
        if (contributedR.has(round.id)) {
          terminal.push(round.id); // cursor catches up for rows contributed by an earlier run
          continue;
        }
        const nego = negoById.get(round.negotiation_id);
        if (!nego || nego.private) {
          if (nego?.private) stats.skipped_private++; // stays a candidate: unflagging is possible
          continue;
        }
        const order = nego.cargo_order_id ? orderById.get(nego.cargo_order_id) : null;
        const sizeClass = nego.imo ? classByImo.get(nego.imo) ?? null : null;
        const key = negoKey({
          load: order?.load_port ?? null,
          disch: order?.disch_port ?? null,
          size_class: sizeClass,
          laycan_from: order?.laycan_from ?? null,
        });
        if (!key) {
          stats.skipped_no_key++; // stays a candidate: cargo_orders may arrive later
          continue;
        }
        const level = {
          value: round.value ?? null,
          unit: round.unit ?? null,
          currency: round.currency ?? null,
          occurred_at: round.occurred_at,
          round_no: round.round_no,
          src: attributionTag("negotiation_rounds", round.id), // P&C attribution: the tag, never the raw id
        };
        const { data: existingN, error: enErr } = await db.from("market_negos").select("id, levels").eq("identity_key", key).maybeSingle();
        if (enErr) {
          stats.errors.push(`negos lookup ${key}: ${enErr.message}`);
          continue;
        }
        const priorLevels = (existingN?.levels as { src?: string }[]) ?? [];
        const levels = priorLevels.some((l) => l.src === round.id) ? priorLevels : [...priorLevels, level];
        const res = await contribute("market_negos", "nego", key, {
          load_port: order?.load_port ? String(order.load_port).toUpperCase() : null,
          disch_port: order?.disch_port ? String(order.disch_port).toUpperCase() : null,
          size_class: sizeClass,
          laycan_month: order?.laycan_from ? String(order.laycan_from).slice(0, 7) : null,
          levels,
          last_event_at: round.occurred_at,
        }, {
          table: "negotiation_rounds",
          id: round.id,
          tenantId: round.tenant_id,
          eventTime: new Date(round.occurred_at),
        });
        if (res) terminal.push(round.id);
      }
      await advanceCursor("negotiation_rounds", terminal);
    }
  }

  // ── Phase B: flip due rows (P&C re-check at flip time, X8.2, FAIL CLOSED) ──
  for (const table of MARKET_TABLES) {
    // literal select strings (supabase types parse them); lane fields only on fixtures
    const pendingRows = (
      table === "market_fixtures"
        ? (
            await db
              .from(table)
              .select("id, load_port, disch_port, vessel_class")
              .eq("is_released", false)
              .is("merged_into", null) // X1.3: a tombstoned row never flips
              .lte("release_at", now.toISOString())
              .limit(EVIDENCE_BATCH)
          ).data
        : (
            await db
              .from(table)
              .select("id")
              .eq("is_released", false)
              .lte("release_at", now.toISOString())
              .limit(EVIDENCE_BATCH)
          ).data
    ) as { id: string; load_port?: string; disch_port?: string; vessel_class?: string }[] | null;
    const pendingIds = (pendingRows ?? []).map((r) => r.id);
    if (!pendingIds.length) continue;

    const contribs: { market_row_id: string; source_table: string; source_id: string }[] = [];
    let contribsFailed = false;
    for (const chunk of chunksOf(pendingIds, IN_CHUNK)) {
      const { data, error: cErr } = await db
        .from("market_contributions")
        .select("market_row_id, source_table, source_id")
        .eq("market_table", table)
        .is("excluded_at", null)
        .in("market_row_id", chunk);
      if (cErr) {
        stats.errors.push(`contributions read ${table}: ${cErr.message} — flips for this table skipped (fail closed)`);
        contribsFailed = true;
        break;
      }
      contribs.push(...((data ?? []) as typeof contribs));
    }
    if (contribsFailed) continue;

    // A contribution releases only if its SOURCE is not private right now.
    // Any privacy-lookup failure is treated as private (fail closed) — a
    // contractual confidentiality control never fails open.
    const evIds = [...new Set(contribs.filter((c) => c.source_table === "evidence").map((c) => c.source_id))];
    const fxIds = [...new Set(contribs.filter((c) => c.source_table === "fixtures").map((c) => c.source_id))];
    const rdIds = [...new Set(contribs.filter((c) => c.source_table === "negotiation_rounds").map((c) => c.source_id))];
    const privateSources = new Set<string>();
    let privacyCheckFailed = false;
    const markAllPrivate = (table2: string, ids: string[]) => ids.forEach((id) => privateSources.add(`${table2}:${id}`));

    for (const chunk of chunksOf(evIds, IN_CHUNK)) {
      const { data, error } = chunk.length ? await db.from("evidence").select("id").in("id", chunk).eq("private", true) : { data: [], error: null };
      if (error) { stats.errors.push(`privacy check evidence: ${error.message} — ALL sources treated as private (fail closed)`); privacyCheckFailed = true; break; }
      for (const r of data ?? []) privateSources.add(`evidence:${r.id}`);
    }
    if (!privacyCheckFailed) {
      for (const chunk of chunksOf(fxIds, IN_CHUNK)) {
        const { data, error } = chunk.length ? await db.from("fixtures").select("id").in("id", chunk).eq("private", true) : { data: [], error: null };
        if (error) { stats.errors.push(`privacy check fixtures: ${error.message} — ALL sources treated as private (fail closed)`); privacyCheckFailed = true; break; }
        for (const r of data ?? []) privateSources.add(`fixtures:${r.id}`);
      }
    }
    if (!privacyCheckFailed && rdIds.length) {
      const { data, error } = await db.from("negotiation_rounds").select("id, negotiation_id, negotiations!inner(private)").in("id", rdIds);
      if (error) { stats.errors.push(`privacy check rounds: ${error.message} — ALL sources treated as private (fail closed)`); privacyCheckFailed = true; }
      else {
        for (const r of (data ?? []) as unknown as { id: string; negotiations: { private: boolean } }[]) {
          if (r.negotiations?.private) privateSources.add(`negotiation_rounds:${r.id}`);
        }
      }
    }
    // ANY privacy-check failure marks EVERY source private — a fixture flagged
    // private between write and flip must not release because an unrelated
    // evidence query errored (a contractual control never fails open).
    if (privacyCheckFailed) {
      markAllPrivate("evidence", evIds);
      markAllPrivate("fixtures", fxIds);
      markAllPrivate("negotiation_rounds", rdIds);
    }

    for (const rowId of pendingIds) {
      const rowContribs = contribs.filter((c) => c.market_row_id === rowId);
      const excluded = rowContribs.filter((c) => privateSources.has(`${c.source_table}:${c.source_id}`));
      const releasable = rowContribs.some((c) => !privateSources.has(`${c.source_table}:${c.source_id}`));

      // Excluded contributions are MARKED even when every contributor took the
      // hatch — otherwise the re-check repeats forever and 0039's excluded_at
      // means nothing (round-2 bookkeeping gap).
      if (excluded.length > 0) {
        const { error: xErr } = await db
          .from("market_contributions")
          .update({ excluded_at: now.toISOString() })
          .eq("market_table", table)
          .eq("market_row_id", rowId)
          .is("excluded_at", null)
          .in("source_id", excluded.map((c) => c.source_id));
        if (xErr) {
          stats.errors.push(`exclude contributions ${table} ${rowId}: ${xErr.message} — flip skipped (fail closed)`);
          continue;
        }
      }
      if (!releasable) continue; // every contributor took the P&C hatch — stays dark

      // X8.2 in full: excluded contributions never count and never ship.
      if (excluded.length > 0) {
        // Strip excluded claims/levels by their src attribution; rows whose
        // claims predate src tagging strip un-attributed claims too (fail
        // closed). A transient read error must NOT wipe the row — skip strip
        // AND flip, retry next run (round-2: erasure was permanent).
        if (table === "market_fixtures") {
          const { data: fxRow, error: fxRowErr } = await db.from(table).select("rate_claims, rate_value").eq("id", rowId).single();
          if (fxRowErr) {
            stats.errors.push(`strip read ${rowId}: ${fxRowErr.message} — strip and flip skipped (fail closed)`);
            continue;
          }
          const excludedIds = new Set(excluded.map((c) => attributionTag(c.source_table, c.source_id)));
          const kept = ((fxRow?.rate_claims as RateClaim[]) ?? []).filter(
            (c) => c.src != null && !excludedIds.has(c.src),
          );
          const reduced = reduceRateClaims(kept);
          const { error: stripErr } = await db.from(table).update({
            rate_claims: kept,
            disputed: reduced.disputed,
            aggregable: reduced.aggregable,
            // a basis-less surviving set has no headline — keep the rate the
            // row already showed rather than erasing it (round-2 LOW)
            rate_value: reduced.headline_rate ?? fxRow!.rate_value,
            rate_basis: reduced.headline_basis,
          }).eq("id", rowId);
          if (stripErr) stats.errors.push(`strip claims ${rowId}: ${stripErr.message}`);
        }
        if (table === "market_negos") {
          const { data: nRow, error: nRowErr } = await db.from(table).select("levels").eq("id", rowId).single();
          if (nRowErr) {
            stats.errors.push(`strip read ${rowId}: ${nRowErr.message} — strip and flip skipped (fail closed)`);
            continue;
          }
          const excludedIds = new Set(excluded.map((c) => attributionTag(c.source_table, c.source_id)));
          const kept = ((nRow?.levels as { src?: string; occurred_at?: string }[]) ?? []).filter(
            (l) => l.src != null && !excludedIds.has(l.src),
          );
          // last_event_at recomputes from what survives — an excluded round's
          // event time must not outlive its level
          const lastEvent = kept.length ? kept.map((l) => l.occurred_at ?? "").sort().at(-1) : null;
          const { error: stripErr } = await db.from(table).update({ levels: kept, last_event_at: lastEvent }).eq("id", rowId);
          if (stripErr) stats.errors.push(`strip levels ${rowId}: ${stripErr.message}`);
        }
      }

      const cleanN = rowContribs.length - excluded.length;
      const { error: fErr } = await db
        .from(table)
        .update({ is_released: true, released_at: releaseBucket(now).toISOString(), corroboration_n: cleanN })
        .eq("id", rowId);
      if (fErr) stats.errors.push(`flip ${table} ${rowId}: ${fErr.message}`);
      else {
        stats.released++;
        if (table === "market_fixtures") {
          const row = (pendingRows ?? []).find((r) => r.id === rowId);
          if (row) countLane(row.vessel_class, row.load_port, row.disch_port);
        }
      }
    }
  }

  // ── Phase D: account reveal on fixture release (X1.4, single-match rule) ──
  const { data: freshFixtures } = await db
    .from("market_fixtures")
    .select("id, load_port, disch_port, laycan_from")
    .eq("is_released", true)
    .is("merged_into", null) // X1.3: a tombstoned duplicate never reveals an account
    .not("load_port", "is", null)
    .order("released_at", { ascending: false })
    .limit(200);
  for (const fx of freshFixtures ?? []) {
    const { data: matches } = await db
      .from("market_cargoes")
      .select("id, account_name_encrypted")
      .eq("load_port", fx.load_port)
      .eq("disch_port", fx.disch_port)
      .eq("laycan_from", fx.laycan_from)
      .eq("account_revealed", false)
      .not("account_name_encrypted", "is", null);
    // Exactly one matching stem → the fixture reveals it. Ambiguous → stays
    // encrypted: a misnamed account is a leak, not a feature.
    if ((matches ?? []).length !== 1) continue;
    const name = decryptAccountName(matches![0].account_name_encrypted as string);
    if (!name) continue;
    const { error: aErr } = await db
      .from("market_cargoes")
      .update({ account_name: name, account_revealed: true })
      .eq("id", matches![0].id);
    if (aErr) stats.errors.push(`account reveal ${matches![0].id}: ${aErr.message}`);
    else stats.accounts_revealed++;
  }

  await appendAuditLog(db, "worker:release", { stats });

  // X4.1 event-triggered refit: ≥3 newly released fixtures in a lane this run →
  // the cell's model is stale NOW, not at the next scheduled fit.
  const hotLanes = [...laneReleased.entries()].filter(([, n]) => n >= 3).map(([k]) => k);
  if (hotLanes.length > 0) {
    try {
      const fit = await runSignalsFit("event", hotLanes);
      stats.warnings.push(`event-triggered refit (${hotLanes.join(", ")}): ${fit.cells_fitted} cells, trigger=${fit.trigger}`);
    } catch (e) {
      stats.errors.push(`event-triggered refit failed: ${(e as Error).message}`);
    }
  }
  return stats;
}
