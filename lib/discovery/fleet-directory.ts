import type { SupabaseClient } from "@supabase/supabase-js";
import { vendorFetch } from "@/lib/ais/vendor-pool";
import { OwnershipNotConfigured } from "@/lib/discovery/ownership";

/**
 * X45.2 — the ownership DIRECTORY pull. Probe-verified 2026-08-10: the
 * endpoint's company_name / company / company_imo params are ALL silently
 * ignored (the dwt_max class — a 1000-row dump of unrelated companies came
 * back for every variant), so no server-side company filter exists. What
 * DOES work is `next` cursor pagination over the whole dump (~100-200k rows,
 * 1000/page, meta.next carries the cursor; free-unlimited on the reports
 * sub). The company→fleet index is therefore LOCAL: pull the directory into
 * ownership_directory, refresh on the 30-day ownership TTL, and answer
 * fleet questions from our own table — build the universe once, intersect
 * forever (the X14.1d strategy, applied to ownership).
 */

export const DIRECTORY_KEY = "ownership_directory";
export const DIRECTORY_TTL_DAYS = 30; // the ownership volatility class (X21.1)
export const DIRECTORY_PAGE = 1000;   // vendor page size, measured

const num = (x: unknown): number | null => {
  if (x == null || (typeof x === "string" && x.trim() === "")) return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
};
const txt = (x: unknown): string | null =>
  typeof x === "string" && x.trim() ? x.trim() : null;

export interface DirectoryRow {
  imo: number;
  registered_name: string | null;
  beneficial_owner: string | null;
  beneficial_owner_imo: number | null;
  beneficial_owner_country: string | null;
  operator: string | null;
  operator_imo: number | null;
  operator_country: string | null;
  technical_manager: string | null;
  technical_manager_imo: number | null;
  commercial_manager: string | null;
  commercial_manager_imo: number | null;
  flag: string | null;
  built_year: number | null;
  dwt: number | null;
  modified_at: string | null;
}

export function directoryRowFromVendor(d: Record<string, unknown>): DirectoryRow | null {
  const imo = num(d.imo);
  if (!imo) return null; // an IMO-less row keys nothing — skipped, counted by the caller
  return {
    imo,
    registered_name: txt(d.vessel_name),
    beneficial_owner: txt(d.beneficial_owner),
    beneficial_owner_imo: num(d.beneficial_owner_imo),
    beneficial_owner_country: txt(d.beneficial_owner_country),
    operator: txt(d.operator),
    operator_imo: num(d.operator_imo),
    operator_country: txt(d.operator_country),
    technical_manager: txt(d.technical_manager),
    technical_manager_imo: num(d.technical_manager_imo),
    commercial_manager: txt(d.commercial_manager),
    commercial_manager_imo: num(d.commercial_manager_imo),
    flag: txt(d.flag_name),
    built_year: num(d.built_year),
    dwt: num(d.dwt_design),
    modified_at: txt(d.modified_at),
  };
}

export async function fetchDirectoryPage(
  next: number,
  fetcher: typeof vendorFetch = vendorFetch,
): Promise<{ rows: DirectoryRow[]; skipped_no_imo: number; next: number | null }> {
  const apiKey = process.env.DATALASTIC_API_KEY;
  if (!apiKey) throw new OwnershipNotConfigured();
  const res = await fetcher(
    `https://api.datalastic.com/api/maritime_reports/ownership?api-key=${apiKey}&next=${next}`,
    { signal: AbortSignal.timeout(45_000) },
  );
  if (!res.ok) throw new Error(`directory page next=${next}: ${res.status} ${(await res.text()).slice(0, 120)}`);
  const payload = (await res.json()) as { data?: Record<string, unknown>[]; meta?: { next?: number; success?: boolean } };
  if (payload.meta?.success === false || !Array.isArray(payload.data)) {
    throw new Error(`directory page next=${next}: malformed envelope (success=${payload.meta?.success ?? "absent"})`);
  }
  const rows: DirectoryRow[] = [];
  let skipped = 0;
  for (const d of payload.data) {
    const r = directoryRowFromVendor(d);
    if (r) rows.push(r);
    else skipped++;
  }
  const vendorNext = num(payload.meta?.next);
  return {
    rows,
    skipped_no_imo: skipped,
    // an empty page OR a non-advancing cursor is the end — a vendor echoing
    // the same next forever must not loop us (no silent infinities)
    next: payload.data.length === 0 || vendorNext == null || vendorNext <= next ? null : vendorNext,
  };
}

export interface DirectorySliceStats {
  pages: number;
  rows_written: number;
  skipped_no_imo: number;
  cursor: number;
  done: boolean;
  errors: string[];
}

/** One bounded slice of the pull; the worker self-chains until done (X38). */
export async function runDirectorySlice(
  db: SupabaseClient,
  opts: { pages?: number; fetcher?: typeof vendorFetch } = {},
): Promise<DirectorySliceStats> {
  const budget = Math.max(1, opts.pages ?? 60);
  const stats: DirectorySliceStats = { pages: 0, rows_written: 0, skipped_no_imo: 0, cursor: 0, done: false, errors: [] };

  const { data: state } = await db.from("reference_syncs").select("cursor, rows_total").eq("key", DIRECTORY_KEY).maybeSingle();
  let cursor = Number(state?.cursor ?? 0);
  let rowsTotal = Number(state?.rows_total ?? 0);

  while (stats.pages < budget) {
    const page = await fetchDirectoryPage(cursor, opts.fetcher);
    stats.pages++;
    stats.skipped_no_imo += page.skipped_no_imo;
    // chunked upserts — one 1000-row statement trips PostgREST limits
    for (let i = 0; i < page.rows.length; i += 500) {
      const chunk = page.rows.slice(i, i + 500).map((r) => ({ ...r, fetched_at: new Date().toISOString() }));
      const { error } = await db.from("ownership_directory").upsert(chunk, { onConflict: "imo" });
      if (error) throw new Error(`directory upsert at cursor ${cursor}: ${error.message}`);
      stats.rows_written += chunk.length;
    }
    rowsTotal += page.rows.length;
    if (page.next == null) {
      stats.done = true;
      cursor = 0; // the next pull starts over
      break;
    }
    cursor = page.next;
  }

  stats.cursor = cursor;
  const { error: stErr } = await db.from("reference_syncs").upsert({
    key: DIRECTORY_KEY,
    cursor,
    rows_total: stats.done ? rowsTotal : rowsTotal,
    ...(stats.done ? { completed_at: new Date().toISOString() } : {}),
    updated_at: new Date().toISOString(),
  }, { onConflict: "key" });
  if (stErr) stats.errors.push(`cursor persist: ${stErr.message}`);
  return stats;
}

/** Is the directory pulled and fresh enough to answer fleet questions? */
export async function directoryFresh(db: SupabaseClient): Promise<{ fresh: boolean; completed_at: string | null; rows_total: number }> {
  const { data } = await db.from("reference_syncs").select("completed_at, rows_total").eq("key", DIRECTORY_KEY).maybeSingle();
  const completedAt = (data?.completed_at as string | null) ?? null;
  const fresh = completedAt != null && Date.now() - Date.parse(completedAt) < DIRECTORY_TTL_DAYS * 86_400_000;
  return { fresh, completed_at: completedAt, rows_total: Number(data?.rows_total ?? 0) };
}
