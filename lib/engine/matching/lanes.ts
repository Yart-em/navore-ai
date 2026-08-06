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
 * Every candidate leaves with `lane_status`: direct | owner-fleet |
 * enrichment-queued — the run result says what it knows about reaching each
 * hull, never a bare list.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

export type LaneStatus = "direct" | "owner-fleet" | "enrichment-queued";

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

/** One candidate's lane. imo-less hulls can only queue for enrichment. */
export async function laneForCandidate(
  db: SupabaseClient,
  tenantId: string,
  c: { imo?: number | null; name: string },
): Promise<LaneInfo> {
  if (c.imo == null) {
    return { status: "enrichment-queued", contact_ids: [], company_ids: [], note: "no IMO — the ladder starts from the name" };
  }

  // 1. direct: a positive-sign contact edge on THIS hull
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
    return {
      status: "direct",
      contact_ids: [...new Set(directSorted.map((r) => r.contact_id as string).filter(Boolean))],
      company_ids: [...new Set(directSorted.map((r) => r.company_id as string).filter(Boolean))],
      note: `direct lane (${String(directSorted[0].access_kind)})`,
    };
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
      if ((pivoted ?? []).length) {
        const viaImos = [...new Set((pivoted ?? []).map((r) => r.imo as number))];
        return {
          status: "owner-fleet",
          contact_ids: [...new Set((pivoted ?? []).map((r) => r.contact_id as string).filter(Boolean))],
          company_ids: [...new Set((pivoted ?? []).map((r) => r.company_id as string).filter(Boolean))],
          pivot: { owner_imo: ownerImo, via_imos: viaImos },
          note: `no direct lane — reached through the owner's fleet (company IMO ${ownerImo}, ${viaImos.length} fleet-mate(s) with contact edges, X37.4 order)`,
        };
      }
    }
  }

  // 3. zero lanes — the ladder's queue
  return {
    status: "enrichment-queued",
    contact_ids: [],
    company_ids: [],
    note: ownerImo == null ? "no direct lane, no ownership row to pivot through" : "no direct lane; the owner's fleet has no contact edges either",
  };
}

/** All candidates' lanes, one pass. Keyed by array index — the caller maps
 *  them back onto its own candidate objects. */
export async function attachLanes(
  db: SupabaseClient,
  tenantId: string,
  candidates: { imo?: number | null; name: string }[],
): Promise<LaneInfo[]> {
  const out: LaneInfo[] = [];
  for (const c of candidates) {
    out.push(await laneForCandidate(db, tenantId, c));
  }
  return out;
}
