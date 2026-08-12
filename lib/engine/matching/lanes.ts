/**
 * X42.20(d)(e) — the contact-lane attachment for a matching run's candidates,
 * with the owner-fleet pivot. Artem's algorithm step 5: the matching output
 * joins vessel_contacts per hull; a candidate with no direct lane pivots
 * THROUGH ownership — the same owner's/operator's other hulls' contacts rank
 * as indirect lanes (X37.4's order preserved: a network route outranks a
 * never-replied cold enrichment). Step 6: what finishes with ZERO lanes is
 * enqueued to the operator ladder, tagged with the run id — the named
 * trigger is the matching run itself (X42.8).
 *
 * X42.33(e) — LANE HONESTY: `direct` fires only on a non-null contact_id
 * whose contact carries a SENDABLE channel (wa/tel/email on channel_ids).
 * A company-only edge (LIMNOS class: the company is on file, nobody to
 * write to) is the new `company-known` status — a run that counted those
 * as "direct" overstated its reachable fleet. Every candidate leaves with
 * `lane_status`: direct | owner-fleet | company-known | enrichment-queued.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { pool } from "@/lib/concurrency";

export type LaneStatus = "direct" | "owner-fleet" | "company-known" | "enrichment-queued";

export interface LaneInfo {
  status: LaneStatus;
  /** contact/company ids on the lane (direct or pivoted) */
  contact_ids: string[];
  company_ids: string[];
  /** the pivot's basis — WHICH owner and THROUGH which fleet-mate(s) */
  pivot?: { owner_imo: number; via_imos: number[] };
  note?: string;
}

const ACCESS_ORDER: Record<string, number> = { direct_owner: 0, via_broker: 1, registry_only: 2 };

/** X42.33(e): a contact is SENDABLE when its channel_ids carry at least one
 *  reachable channel (wa/tel/email with an entry). A bare company link or a
 *  web-resolution row without one is not a lane you can write to. */
export function contactSendable(channelIds: unknown): boolean {
  const c = (channelIds ?? {}) as Record<string, unknown>;
  for (const k of ["wa", "tel", "email"]) {
    const arr = c[k];
    if (Array.isArray(arr) && arr.length > 0) return true;
  }
  return false;
}

/** The sendable subset of a set of contact ids (one batched read). */
async function sendableContactIds(db: SupabaseClient, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const { data, error } = await db.from("contacts").select("id, channel_ids").in("id", ids).limit(50);
  if (error) throw new Error(`lane contact read: ${error.message}`);
  return new Set(
    (data ?? []).filter((r) => contactSendable((r as { channel_ids?: unknown }).channel_ids)).map((r) => r.id as string),
  );
}

/** One candidate's lane. imo-less hulls can only queue for enrichment. */
export async function laneForCandidate(
  db: SupabaseClient,
  tenantId: string,
  c: { imo?: number | null; name: string },
): Promise<LaneInfo> {
  if (c.imo == null) {
    return { status: "enrichment-queued", contact_ids: [], company_ids: [], note: "no IMO — the ladder starts from the name" };
  }

  // 1. direct: a positive-sign contact edge on THIS hull — X42.33(e): with a
  // non-null contact_id on a SENDABLE contact, or it is not "direct"
  const { data: direct, error: dErr } = await db
    .from("vessel_contacts")
    .select("contact_id, company_id, access_kind")
    .eq("tenant_id", tenantId)
    .eq("imo", c.imo)
    .gt("sign", 0)
    .limit(20);
  if (dErr) throw new Error(`lane direct read: ${dErr.message}`);
  const directSorted = [...(direct ?? [])].sort((a, b) => (ACCESS_ORDER[String(a.access_kind)] ?? 9) - (ACCESS_ORDER[String(b.access_kind)] ?? 9));
  if (directSorted.length) {
    const contactIds = [...new Set(directSorted.map((r) => r.contact_id as string | null).filter((x): x is string => x != null))];
    const sendable = await sendableContactIds(db, contactIds);
    const sendableEdges = directSorted.filter((r) => r.contact_id != null && sendable.has(r.contact_id as string));
    if (sendableEdges.length) {
      return {
        status: "direct",
        contact_ids: [...new Set(sendableEdges.map((r) => r.contact_id as string))],
        company_ids: [...new Set(sendableEdges.map((r) => r.company_id as string).filter(Boolean))],
        note: `direct lane — sendable contact (${String(sendableEdges[0].access_kind)})`,
      };
    }
  }

  // 2. the owner-fleet pivot: same commercial manager / operator, other hulls
  const { data: own, error: oErr } = await db
    .from("vessel_ownership")
    .select("commercial_manager_imo, operator_imo")
    .eq("imo", c.imo)
    .maybeSingle();
  if (oErr) throw new Error(`lane ownership read: ${oErr.message}`);
  const ownerImo = (own?.commercial_manager_imo ?? own?.operator_imo ?? null) as number | null;
  if (ownerImo != null) {
    const [{ data: fleetA, error: f1Err }, { data: fleetB, error: f2Err }] = await Promise.all([
      db.from("vessel_ownership").select("imo").eq("commercial_manager_imo", ownerImo).neq("imo", c.imo).limit(25),
      db.from("vessel_ownership").select("imo").eq("operator_imo", ownerImo).neq("imo", c.imo).limit(25),
    ]);
    if (f1Err) throw new Error(`lane fleet read: ${f1Err.message}`);
    if (f2Err) throw new Error(`lane fleet read: ${f2Err.message}`);
    const fleetImos = [...new Set([...(fleetA ?? []), ...(fleetB ?? [])].map((r) => r.imo as number))];
    if (fleetImos.length) {
      const { data: pivoted, error: pErr } = await db
        .from("vessel_contacts")
        .select("imo, contact_id, company_id, access_kind")
        .eq("tenant_id", tenantId)
        .in("imo", fleetImos)
        .gt("sign", 0)
        .limit(30);
      if (pErr) throw new Error(`lane pivot read: ${pErr.message}`);
      // X42.33(e): the pivot's contacts must be SENDABLE too — a fleet-mate's
      // company-only edge is not a route you can write to
      const pivotContactIds = [...new Set((pivoted ?? []).map((r) => r.contact_id as string | null).filter((x): x is string => x != null))];
      const pivotSendable = await sendableContactIds(db, pivotContactIds);
      const sendablePivots = (pivoted ?? []).filter((r) => r.contact_id != null && pivotSendable.has(r.contact_id as string));
      if (sendablePivots.length) {
        const viaImos = [...new Set(sendablePivots.map((r) => r.imo as number))];
        return {
          status: "owner-fleet",
          contact_ids: [...new Set(sendablePivots.map((r) => r.contact_id as string))],
          company_ids: [...new Set(sendablePivots.map((r) => r.company_id as string).filter(Boolean))],
          pivot: { owner_imo: ownerImo, via_imos: viaImos },
          note: `no direct lane — reached through the owner's fleet (company IMO ${ownerImo}, ${viaImos.length} fleet-mate(s) with sendable contacts, X37.4 order)`,
        };
      }
    }
  }

  // 3. X42.33(e): company edges without ONE sendable contact — the LIMNOS
  // class. The company is on file; nobody on it can be written to. Never
  // counted as reachable.
  const companyIds = [
    ...new Set((direct ?? []).map((r) => r.company_id as string | null).filter((x): x is string => x != null)),
  ];
  if (directSorted.length && companyIds.length) {
    return {
      status: "company-known",
      contact_ids: [],
      company_ids: companyIds,
      note: "company on file, no sendable contact — company-known, NOT a reachable lane (X42.33e)",
    };
  }

  // 4. zero lanes — the ladder's queue
  return {
    status: "enrichment-queued",
    contact_ids: [],
    company_ids: [],
    note: ownerImo == null ? "no direct lane, no ownership row to pivot through" : "no direct lane; the owner's fleet has no contact edges either",
  };
}

/** All candidates' lanes, one pass. Keyed by array index — the caller maps
 *  them back onto its own candidate objects.
 *  X46 QA loop 3: POOLED — the serial per-candidate loop (2-4 round trips
 *  each: contacts, sendability, ownership, fleet) cost minutes at
 *  Novo-circle scale and helped push the price phase past the 800 s ceiling. */
export async function attachLanes(
  db: SupabaseClient,
  tenantId: string,
  candidates: { imo?: number | null; name: string }[],
): Promise<LaneInfo[]> {
  const out: LaneInfo[] = new Array(candidates.length);
  // X46.7: until the NOT NULL lands, every lane read states the graph's own
  // null rate — a bare lane count silently excludes the imo-less majority
  const nullNote = await vesselGraphNullNote(db, tenantId);
  await pool(candidates, 8, async (c, i) => {
    out[i] = await laneForCandidate(db, tenantId, c);
    if (nullNote) out[i].note = out[i].note ? `${out[i].note} · ${nullNote}` : nullNote;
  });
  return out;
}

/**
 * X46.7: the vessel_contacts null rate, stated. A null-IMO row is a
 * company-grade link invisible to every `.eq("imo", …)` join — until the
 * constraint lands, a read that reports counts without this note is claiming
 * a coverage it does not have. Returns null at 0% (post-constraint there is
 * nothing to say) and a loud string when the count itself fails.
 */
export async function vesselGraphNullNote(db: SupabaseClient, tenantId: string): Promise<string | null> {
  const [total, nulls] = await Promise.all([
    db.from("vessel_contacts").select("id", { count: "exact", head: true }).eq("tenant_id", tenantId),
    db.from("vessel_contacts").select("id", { count: "exact", head: true }).eq("tenant_id", tenantId).is("imo", null),
  ]);
  if (total.error || nulls.error) {
    return `vessel_contacts null-rate UNREADABLE (${(total.error ?? nulls.error)!.message}) — lane counts may be silently excluding imo-less rows (X46.7)`;
  }
  const t = total.count ?? 0, n = nulls.count ?? 0;
  if (t === 0 || n === 0) return null;
  const pct = Math.round((n / t) * 1000) / 10;
  return `vessel_contacts graph: ${n}/${t} rows (${pct}%) carry no IMO — company-grade links, invisible to hull lookups until the X46.7 constraint lands`;
}
