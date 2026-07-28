import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { SanctionsNotConfigured, searchSanctions, type ScreenCandidate } from "./opensanctions";

/**
 * Sanctions screening worker (SOW F4/F5): screens every contact, company and
 * vessel on a cadence. The mapping is deterministic and honest:
 *
 *   IMO exact match            → flagged (registry-grade hit)
 *   name score ≥ 0.85          → flagged
 *   0.60 ≤ score < 0.85        → 'review' (the human lane, like merge queue)
 *   score < 0.60, or no match  → clear (the search RAN — that is the clearance)
 *   API down / error           → entity stays due, NO false clear ever
 *
 * Screening is mandatory before outreach; 'unknown' (never screened) does not
 * block the guardrails but is flagged, never presented as clear.
 */

const STALE_MS = 30 * 86400_000;
const BATCH = 20;

export type ScreenStatus = "clear" | "flagged" | "review";

/** Deterministic score-band mapping (the only policy in the file). */
export function mapScreening(best: ScreenCandidate | null, entityImo?: number | null): ScreenStatus {
  if (!best) return "clear";
  if (entityImo != null && best.properties?.imo?.some((x) => String(entityImo) === x)) return "flagged";
  if (best.score >= 0.85) return "flagged";
  if (best.score >= 0.6) return "review";
  return "clear";
}

interface DueEntity {
  table: "contacts" | "companies" | "vessels";
  id: string | number;
  name: string;
  imo?: number | null;
  /** present for tenant-scoped tables (contacts/companies); null for vessels */
  tenantId?: string | null;
  /** vessels only, X13.2 — an MMSI-keyed row is an identity CLAIM, never proof */
  identityKind?: string | null;
}

export interface SanctionsStats {
  scanned: number;
  screened: number;
  clear: number;
  flagged: number;
  review: number;
  errors: string[];
  not_configured: boolean;
}

async function dueEntities(db: ReturnType<typeof supabaseAdmin>, table: DueEntity["table"], limit: number): Promise<DueEntity[]> {
  const staleBefore = new Date(Date.now() - STALE_MS).toISOString();
  // Due = never checked, or stale. Status never drives cadence — a 'review'
  // parking carries checked_at, so borderline entities re-screen after 30
  // days, not every run.
  if (table === "vessels") {
    const { data } = await db
      .from("vessels")
      .select("imo, name, identity_kind")
      .or(`sanctions_checked_at.is.null,sanctions_checked_at.lt.${staleBefore}`)
      .order("sanctions_checked_at", { ascending: true, nullsFirst: true })
      .limit(limit);
    return (data ?? []).map((v) => ({ table, id: v.imo as number, name: v.name as string, imo: v.imo as number, identityKind: (v.identity_kind as string | null) ?? "imo" }));
  }
  const { data } = await db
    .from(table)
    .select("id, name, tenant_id")
    .or(`sanctions_checked_at.is.null,sanctions_checked_at.lt.${staleBefore}`)
    .order("sanctions_checked_at", { ascending: true, nullsFirst: true })
    .limit(limit);
  return (data ?? []).map((r) => ({ table, id: r.id as string, name: (r.name as string) ?? "", tenantId: (r.tenant_id as string) ?? null }));
}

export async function runSanctionsBatch(limit = BATCH): Promise<SanctionsStats> {
  const db = supabaseAdmin();
  const stats: SanctionsStats = { scanned: 0, screened: 0, clear: 0, flagged: 0, review: 0, errors: [], not_configured: false };

  const due = [
    ...(await dueEntities(db, "companies", limit)),
    ...(await dueEntities(db, "contacts", limit)),
    ...(await dueEntities(db, "vessels", limit)),
  ].slice(0, limit);

  for (const e of due) {
    stats.scanned++;
    if (!e.name) {
      stats.errors.push(`${e.table} ${e.id}: no name to screen — skipped`);
      continue;
    }
    let outcome;
    try {
      outcome = await searchSanctions(e.name, { limit: 3 });
    } catch (err) {
      if (err instanceof SanctionsNotConfigured) {
        stats.not_configured = true;
        break; // fail-closed for the whole batch — no false clears
      }
      stats.errors.push(`${e.table} ${e.id}: ${(err as Error).message}`);
      continue; // stays due — an API failure is never a clearance
    }
    const status = mapScreening(outcome.best, e.imo ?? null);
    // X13.2: an MMSI-only vessel screens on name+flag alone — that can clear
    // a name, never an identity. "Clear" downgrades to unknown (UNVERIFIED,
    // stated) — never a silent pass on a reassignable key.
    const effective = status === "clear" && e.identityKind === "mmsi" ? "unknown" : status === "review" ? "unknown" : status;
    const patch = { sanctions_status: effective, sanctions_checked_at: outcome.checked_at };
    const { error } = await db
      .from(e.table)
      .update(patch)
      .eq(e.table === "vessels" ? "imo" : "id", e.id);
    if (error) {
      stats.errors.push(`${e.table} ${e.id}: ${error.message}`);
      continue;
    }
    if (effective !== status && e.identityKind === "mmsi" && status === "clear") {
      // the downgrade is STATED, not just persisted (X13.2): an "unknown"
      // with fresh checked_at says only "screened and not cleared" — the
      // audit carries WHY (an identity claim, not a failed screen). Fires
      // ONLY for the mmsi downgrade class — review-parks have their own entry.
      await appendAuditLog(db, "sanctions:mmsi_unverified", { table: e.table, id: e.id, name: e.name, screened: status, persisted: effective }, e.tenantId ?? undefined);
    }
    if (status === "review") {
      // the human lane: park as unknown with a review note in the audit log
      await appendAuditLog(db, "sanctions:review", { table: e.table, id: e.id, name: e.name, best: outcome.best?.caption, score: outcome.best?.score }, e.tenantId ?? undefined);
      stats.review++;
    } else {
      // stats count the PERSISTED status — a stats/DB divergence tells the
      // operator "clear" while the DB holds "unknown" (round-1 MEDIUM)
      stats[effective === "flagged" ? "flagged" : effective === "unknown" ? "review" : "clear"]++;
    }
    stats.screened++;
  }

  await appendAuditLog(db, "worker:sanctions", { batch_limit: limit, stats });
  return stats;
}
