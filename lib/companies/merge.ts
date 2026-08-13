/**
 * X46.5 addendum — the merge instrument. `mergeCompanies(survivor, losers)`
 * is NOT `update contacts set company_id`: companies.id is referenced from
 * ELEVEN places, and repointing the contacts alone leaves vessel_contacts
 * (which carries its own company_id next to contact_id) and nine more tables
 * behind, so the loser delete dies on a foreign key and the duplicate lives.
 *
 * The rules, all named on the audit row:
 *   - every one of the 11 references is repointed, with the moved row ids in
 *     the audit's repoint_map (the reversal instrument);
 *   - the survivor's NULL fields fill from the losers — a set value is never
 *     overwritten (the attachCompany fill-in rule);
 *   - a role conflict unions to the more specific reading (tonnage control
 *     outranks a domain-derived snp_broker — lib/companies/roles.ts), and the
 *     losing readings are kept in classification.merged_roles with which
 *     company held them — the loser's evidence is never dropped;
 *   - loser names fold into company_aliases (tenant_id NOT NULL there), so a
 *     later ingest of the old spelling attaches to the survivor;
 *   - the merge lands in company_merges with full loser snapshots — auditable
 *     and reversible.
 *
 * Survivor selection (chooseSurvivor): the row with vessel links, else a
 * company_imo, else most contacts — the row the hull lookups already reach.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { looksLikeDomain, normalizeCompanyName } from "@/lib/companies/identity";
import { moreSpecificRole } from "@/lib/companies/roles";

/** companies.id's eleven references, in repoint order (X46.5 addendum). */
export const MERGE_REPOINTS: readonly { table: string; column: string }[] = [
  { table: "contacts", column: "company_id" },
  { table: "vessel_contacts", column: "company_id" },
  { table: "commercial_control_links", column: "company_id" },
  { table: "company_aliases", column: "company_id" },
  { table: "company_lanes", column: "company_id" },
  { table: "enrichment_rejects", column: "company_id" },
  { table: "negotiations", column: "counterparty_id" },
  { table: "negotiation_rounds", column: "counterparty_id" },
  { table: "outreach_log", column: "counterparty_id" },
  { table: "relationship_notes", column: "counterparty_id" },
  { table: "companies", column: "parent_group" },
] as const;

/** Survivor NULLs fill from losers — a set value is never overwritten. */
const FILL_COLUMNS = ["company_imo", "domain", "country", "fleet_size", "parent_group", "can_supply_tonnage"] as const;

interface CompanyRow {
  id: string;
  tenant_id: string;
  name: string | null;
  role: string | null;
  company_imo: number | null;
  domain: string | null;
  country: string | null;
  fleet_size: number | null;
  parent_group: string | null;
  can_supply_tonnage: boolean | null;
  sanctions_status: string | null;
  classification: Record<string, unknown> | null;
}

export interface MergeResult {
  mergeId: string | null;
  survivorId: string;
  loserIds: string[];
  /** table → rows repointed. */
  repointed: Record<string, number>;
  /** column → value filled on the survivor (from a loser). */
  filled: Record<string, unknown>;
  /** loser names folded into company_aliases. */
  aliasesAdded: string[];
  rationale: string;
}

export async function mergeCompanies(
  db: SupabaseClient,
  tenantId: string,
  survivorId: string,
  loserIds: string[],
  opts: { decidedBy?: string; rationale?: string } = {},
): Promise<MergeResult> {
  const losers = [...new Set(loserIds)];
  if (losers.length === 0) throw new Error("merge_companies: no losers given");
  if (losers.includes(survivorId)) throw new Error("merge_companies: the survivor is also a loser");

  const { data: rows, error: rErr } = await db
    .from("companies")
    .select("id, tenant_id, name, role, company_imo, domain, country, fleet_size, parent_group, can_supply_tonnage, sanctions_status, classification")
    .eq("tenant_id", tenantId)
    .in("id", [survivorId, ...losers]);
  if (rErr) throw new Error(`merge_companies read: ${rErr.message}`);
  const byId = new Map((rows ?? []).map((r) => [r.id as string, r as unknown as CompanyRow]));
  const survivor = byId.get(survivorId);
  if (!survivor) throw new Error(`merge_companies: survivor ${survivorId} not found on tenant ${tenantId}`);
  const missing = losers.filter((id) => !byId.has(id));
  if (missing.length) throw new Error(`merge_companies: loser(s) not found on tenant ${tenantId}: ${missing.join(", ")}`);
  const loserRows = losers.map((id) => byId.get(id)!);

  // ── 1. the 11 repoints, each with its moved row ids ──
  const repointMap: Record<string, { column: string; count: number; ids: string[] }> = {};
  for (const { table, column } of MERGE_REPOINTS) {
    const { data: refRows, error: sErr } = await db
      .from(table)
      .select("id")
      .eq("tenant_id", tenantId)
      .in(column, losers);
    if (sErr) throw new Error(`merge_companies ${table} read: ${sErr.message}`);
    let ids = (refRows ?? []).map((r) => r.id as string);

    // company_aliases is unique (tenant_id, alias, company_id): a loser alias
    // the survivor ALREADY carries cannot repoint — it deletes as the exact
    // duplicate it is, named in the map.
    if (table === "company_aliases" && ids.length > 0) {
      const { data: survivorAliases, error: aErr } = await db
        .from("company_aliases")
        .select("alias")
        .eq("tenant_id", tenantId)
        .eq("company_id", survivorId);
      if (aErr) throw new Error(`merge_companies alias read: ${aErr.message}`);
      const held = new Set((survivorAliases ?? []).map((a) => String(a.alias)));
      const { data: loserAliases, error: lErr } = await db
        .from("company_aliases")
        .select("id, alias")
        .eq("tenant_id", tenantId)
        .in("id", ids);
      if (lErr) throw new Error(`merge_companies loser alias read: ${lErr.message}`);
      const dupeIds = (loserAliases ?? []).filter((a) => held.has(String(a.alias))).map((a) => a.id as string);
      if (dupeIds.length > 0) {
        const { error: dErr } = await db.from("company_aliases").delete().in("id", dupeIds);
        if (dErr) throw new Error(`merge_companies alias dedupe: ${dErr.message}`);
        repointMap["company_aliases_duplicates_dropped"] = { column, count: dupeIds.length, ids: dupeIds };
      }
      ids = ids.filter((id) => !dupeIds.includes(id));
    }

    // relationship_notes is unique (tenant_id, counterparty_id, acting_for):
    // a loser note on a seat the survivor ALREADY holds cannot repoint, and
    // two losers holding the same seat collide with each other on the way in.
    // The survivor's note wins its seat; of colliding loser notes exactly ONE
    // survives (latest recomputed, ties by id) — the rest delete as the exact
    // per-seat duplicates they are, named in the map. Notes are derived data
    // (the derivation re-runs), so a dropped duplicate is never information
    // loss. NULL acting_for never collides (unique-index null semantics).
    if (table === "relationship_notes" && ids.length > 0) {
      const { data: survivorNotes, error: nErr } = await db
        .from("relationship_notes")
        .select("acting_for")
        .eq("tenant_id", tenantId)
        .eq("counterparty_id", survivorId);
      if (nErr) throw new Error(`merge_companies survivor notes read: ${nErr.message}`);
      const held = new Set((survivorNotes ?? []).map((n) => String(n.acting_for)).filter((k) => k !== "null" && k !== "undefined"));
      const { data: loserNotes, error: lnErr } = await db
        .from("relationship_notes")
        .select("id, acting_for, recomputed_at")
        .eq("tenant_id", tenantId)
        .in("id", ids);
      if (lnErr) throw new Error(`merge_companies loser notes read: ${lnErr.message}`);
      const dupeIds = new Set<string>();
      const bySeat = new Map<string, { id: string; recomputed_at: string | null }[]>();
      for (const n of loserNotes ?? []) {
        const seat = n.acting_for == null ? null : String(n.acting_for);
        if (seat == null) continue; // null seats never collide
        if (held.has(seat)) { dupeIds.add(n.id as string); continue; }
        const arr = bySeat.get(seat) ?? [];
        arr.push({ id: n.id as string, recomputed_at: (n.recomputed_at as string | null) ?? null });
        bySeat.set(seat, arr);
      }
      for (const arr of bySeat.values()) {
        if (arr.length < 2) continue;
        arr.sort((a, b) => (b.recomputed_at ?? "").localeCompare(a.recomputed_at ?? "") || a.id.localeCompare(b.id));
        for (const loserNote of arr.slice(1)) dupeIds.add(loserNote.id);
      }
      if (dupeIds.size > 0) {
        const { error: dErr } = await db.from("relationship_notes").delete().in("id", [...dupeIds]);
        if (dErr) throw new Error(`merge_companies notes dedupe: ${dErr.message}`);
        repointMap["relationship_notes_duplicates_dropped"] = { column, count: dupeIds.size, ids: [...dupeIds] };
      }
      ids = ids.filter((id) => !dupeIds.has(id));
    }

    if (ids.length > 0) {
      const { error: uErr } = await db.from(table).update({ [column]: survivorId }).in("id", ids);
      if (uErr) throw new Error(`merge_companies ${table} repoint: ${uErr.message}`);
    }
    repointMap[table] = { column, count: ids.length, ids };
  }

  // ── 2. survivor fills: NULLs only, role to the more specific ──
  const filled: Record<string, { from_loser: string; value: unknown }> = {};
  const survivorUpdate: Record<string, unknown> = {};
  for (const col of FILL_COLUMNS) {
    if (survivor[col] != null) continue;
    const donor = loserRows.find((l) => l[col] != null);
    if (donor) {
      filled[col] = { from_loser: donor.id, value: donor[col] };
      survivorUpdate[col] = donor[col];
    }
  }
  // sanctions_status is born 'unknown' (a default, not evidence): a screened
  // loser's verdict fills an unscreened survivor, never the reverse
  if ((survivor.sanctions_status == null || survivor.sanctions_status === "unknown") && survivorUpdate.sanctions_status == null) {
    const donor = loserRows.find((l) => l.sanctions_status != null && l.sanctions_status !== "unknown");
    if (donor) {
      filled.sanctions_status = { from_loser: donor.id, value: donor.sanctions_status };
      survivorUpdate.sanctions_status = donor.sanctions_status;
    }
  }
  // the name: a nameless survivor (a domain-only row) takes the first loser
  // name that is NOT itself a domain — never name = domain (X46.5 defect 3)
  if (survivor.name == null) {
    const donor = loserRows.find((l) => l.name != null && !looksLikeDomain(l.name));
    if (donor?.name != null) {
      filled.name = { from_loser: donor.id, value: donor.name };
      survivorUpdate.name = donor.name;
      survivorUpdate.name_normalized = normalizeCompanyName(donor.name);
    }
  }
  // the role conflict union — the more specific reading wins, the losing
  // readings are KEPT with their company (never dropped)
  const roleReadings = [
    { company_id: survivor.id, role: survivor.role },
    ...loserRows.map((l) => ({ company_id: l.id, role: l.role })),
  ].filter((r) => r.role != null);
  const winner = roleReadings.reduce<string | null>((acc, r) => moreSpecificRole(acc, r.role), survivor.role);
  if (winner != null && winner !== survivor.role) {
    filled.role = { from_loser: roleReadings.find((r) => r.role === winner)!.company_id, value: winner };
    survivorUpdate.role = winner;
  }

  // classification union: the survivor's own keys win; the losers' readings
  // are preserved wholesale under merged_from (auditable, quotable)
  const mergedFrom = loserRows.map((l) => ({
    id: l.id, name: l.name, domain: l.domain, role: l.role, company_imo: l.company_imo,
    classification: l.classification ?? null,
  }));
  const priorClassification = (survivor.classification ?? {}) as Record<string, unknown>;
  const priorMerged = Array.isArray(priorClassification.merged_from) ? (priorClassification.merged_from as unknown[]) : [];
  survivorUpdate.classification = {
    ...priorClassification,
    merged_from: [...priorMerged, ...mergedFrom],
    merged_roles: roleReadings,
  };

  if (Object.keys(survivorUpdate).length > 0) {
    const { error: uErr } = await db.from("companies").update(survivorUpdate).eq("id", survivorId);
    if (uErr) throw new Error(`merge_companies survivor update: ${uErr.message}`);
  }

  // ── 3. loser names fold into company_aliases (tenant_id NOT NULL there) ──
  const aliasesAdded: string[] = [];
  for (const l of loserRows) {
    if (l.name == null || looksLikeDomain(l.name)) continue; // a domain is not an alias — it lives on survivor.domain
    const alias = normalizeCompanyName(l.name);
    if (!alias || alias === (survivor.name != null ? normalizeCompanyName(survivor.name) : null)) continue;
    if (alias === (survivorUpdate.name != null ? normalizeCompanyName(survivorUpdate.name as string) : null)) continue;
    aliasesAdded.push(alias);
  }
  if (aliasesAdded.length > 0) {
    const { error: alErr } = await db.from("company_aliases").upsert(
      aliasesAdded.map((alias) => ({
        tenant_id: tenantId, company_id: survivorId, alias,
        confidence: 1.0, source: "company_merge",
      })),
      { onConflict: "tenant_id,alias,company_id", ignoreDuplicates: true },
    );
    if (alErr) throw new Error(`merge_companies alias fold: ${alErr.message}`);
  }

  // ── 4. the audit row lands BEFORE the delete — a merge without its ledger
  // entry is not a merge ──
  const rationale =
    opts.rationale ??
    `merge into ${survivorId}: ${losers.length} loser(s) repointed across ${MERGE_REPOINTS.length} references`;
  const { data: mergeRow, error: mErr } = await db
    .from("company_merges")
    .insert({
      tenant_id: tenantId,
      survivor_id: survivorId,
      loser_ids: losers,
      loser_snapshots: loserRows,
      repoint_map: repointMap,
      filled_fields: filled,
      aliases_added: aliasesAdded,
      rationale,
      decided_by: opts.decidedBy ?? "worker",
    })
    .select("id")
    .single();
  if (mErr) throw new Error(`merge_companies audit: ${mErr.message}`);

  // ── 5. only then do the loser rows go ──
  const { error: dErr } = await db.from("companies").delete().eq("tenant_id", tenantId).in("id", losers);
  if (dErr) throw new Error(`merge_companies loser delete: ${dErr.message}`);

  return {
    mergeId: (mergeRow?.id as string | undefined) ?? null,
    survivorId,
    loserIds: losers,
    repointed: Object.fromEntries(Object.entries(repointMap).map(([t, v]) => [t, v.count])),
    filled: Object.fromEntries(Object.entries(filled).map(([k, v]) => [k, v.value])),
    aliasesAdded,
    rationale,
  };
}

/**
 * Survivor selection (X46.5): the row with vessel links, else a company_imo,
 * else most contacts. The rationale names the rule that fired — a merge you
 * cannot explain is a merge you cannot review.
 */
export async function chooseSurvivor(
  db: SupabaseClient,
  tenantId: string,
  companyIds: string[],
): Promise<{ survivorId: string; loserIds: string[]; rationale: string }> {
  const ids = [...new Set(companyIds)];
  if (ids.length < 2) throw new Error("chooseSurvivor: a merge needs at least two companies");
  const { data: rows, error: rErr } = await db
    .from("companies")
    .select("id, name, company_imo")
    .eq("tenant_id", tenantId)
    .in("id", ids);
  if (rErr) throw new Error(`chooseSurvivor read: ${rErr.message}`);
  const found = (rows ?? []) as { id: string; name: string | null; company_imo: number | null }[];
  const missing = ids.filter((id) => !found.some((r) => r.id === id));
  if (missing.length) throw new Error(`chooseSurvivor: not found on tenant ${tenantId}: ${missing.join(", ")}`);

  const [{ data: links, error: lErr }, { data: contacts, error: cErr }] = await Promise.all([
    db.from("vessel_contacts").select("company_id").eq("tenant_id", tenantId).in("company_id", ids),
    db.from("contacts").select("company_id").eq("tenant_id", tenantId).in("company_id", ids),
  ]);
  if (lErr) throw new Error(`chooseSurvivor links read: ${lErr.message}`);
  if (cErr) throw new Error(`chooseSurvivor contacts read: ${cErr.message}`);
  const linkCount = new Map<string, number>();
  for (const r of links ?? []) linkCount.set(r.company_id as string, (linkCount.get(r.company_id as string) ?? 0) + 1);
  const contactCount = new Map<string, number>();
  for (const r of contacts ?? []) contactCount.set(r.company_id as string, (contactCount.get(r.company_id as string) ?? 0) + 1);

  const ranked = [...found].sort((a, b) => {
    const la = linkCount.get(a.id) ?? 0, lb = linkCount.get(b.id) ?? 0;
    if (la !== lb) return lb - la;                                  // vessel links first
    const ia = a.company_imo != null ? 1 : 0, ib = b.company_imo != null ? 1 : 0;
    if (ia !== ib) return ib - ia;                                  // then hard identity
    const ca = contactCount.get(a.id) ?? 0, cb = contactCount.get(b.id) ?? 0;
    if (ca !== cb) return cb - ca;                                  // then most contacts
    return a.id < b.id ? -1 : 1;                                    // deterministic tail
  });
  const survivor = ranked[0];
  const rule =
    (linkCount.get(survivor.id) ?? 0) > 0
      ? `${linkCount.get(survivor.id)} vessel link(s) — the row the hull lookups already reach`
      : survivor.company_imo != null
        ? `carries company_imo ${survivor.company_imo} — hard identity`
        : `${contactCount.get(survivor.id) ?? 0} contact(s) — the most-attached row`;
  return {
    survivorId: survivor.id,
    loserIds: ranked.slice(1).map((r) => r.id),
    rationale: `survivor ${survivor.id} (${survivor.name ?? "unnamed"}): ${rule}`,
  };
}
