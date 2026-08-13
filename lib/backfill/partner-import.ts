import type { SupabaseClient } from "@supabase/supabase-js";
import { canonicalChannelEntry } from "@/lib/contacts/channels";

/**
 * Partner-list import (Artem, 2026-08-10): the ~3.5k-email partner list,
 * resolved EXTERNALLY (stage0 normalize → Luna classify → Opus web research
 * → fleet gate) and delivered as navore-import.json. This worker lands it
 * through the product path (the X36 precedent — no hand-run SQL loads):
 *
 *  - companies merge by domain_root (then normalized name): existing rows
 *    are FILLED (null columns only) — a model/human verdict is NEVER
 *    clobbered; new rows keep the import's deterministic UUIDs. A
 *    parent_group/group hint names the head's DOMAIN and resolves through
 *    applyGroupEvidence (X48 — the attachCompany rungs + no-nesting
 *    validation, never a raw self-FK write).
 *  - the role vocabulary maps to X29's enum with can_supply_tonnage set
 *    only where the classification supports it; every stamped role writes
 *    a relationship_notes derivation citing the import's evidence quote +
 *    URL (X29: evidence is always quotable). Unclassified rows stamp
 *    NOTHING — they stay in the resolve queue honestly.
 *  - contacts dedup by email; vessels are IMO-keyed stubs; links land in
 *    vessel_contacts as registry-tier access routes (X32), company resolved
 *    by domain per row (stateless across batches).
 */

export const IMPORT_SOURCE = "partner_import_2026-08-09";

/** import role → { role (X29 enum | null), supply (bool | null) }.
 *  supply=false for intermediaries (X29.1: brokers supply none until their
 *  own circulars prove otherwise); null = do not stamp (stays in queue). */
export function mapImportRole(raw: string | null | undefined): { role: string | null; supply: boolean | null } {
  switch ((raw ?? "").trim().toLowerCase()) {
    case "shipowner": return { role: "shipowner", supply: true };
    case "commercial operator": return { role: "operator", supply: true };
    case "chartering broker": return { role: "owners_broker", supply: false };
    case "charterer/cargo owner": return { role: "charterer", supply: false };
    case "s&p broker": return { role: "snp_broker", supply: false };
    case "port agent": return { role: "agent", supply: false };
    case "forwarder": return { role: "agent", supply: false };
    case "technical manager": return { role: null, supply: false }; // crewing/ISM — no commercial role invented
    case "crewing": return { role: null, supply: false };
    case "surveyor": return { role: "not_maritime", supply: false };
    case "bunker trader/supplier": return { role: null, supply: false };
    default: return { role: null, supply: null }; // other/unclassified/none — resolves nothing
  }
}

export interface ImportCompany {
  id: string; name: string; domain?: string | null; domain_root?: string | null;
  country?: string | null; lane?: string | null; role?: string | null;
  operational_status?: string | null; parent_group?: string | null;
  /** X48: an alternative spelling of the parent hint — both name the head's
   *  DOMAIN and resolve through applyGroupEvidence (never a raw column write:
   *  parent_group is a self-FK, and a domain string is not a uuid) */
  group?: string | null;
  classification?: { evidence?: { label?: string; quote?: string; url?: string }[]; confidence?: string; source_tier?: string } | null;
}
export interface ImportContact {
  id: string; company_id?: string | null; company_domain?: string | null;
  name?: string | null; candidate_name?: string | null; email?: string | null;
  channel_ids?: { email?: string[]; wa?: string[]; tg?: string[] } | null;
}
export interface ImportVessel { imo: number; name?: string | null; dwt?: number | null; built_year?: number | null; flag?: string | null }
export interface ImportLink {
  imo: number; vessel_name?: string | null; company_domain?: string | null;
  relation?: string | null; role_raw?: string | null; matched_party?: string | null;
  access_kind?: string | null; source_tier?: string | null; sign?: number | null;
}

export interface PartnerImportStats {
  companies_created: number; companies_merged: number; companies_role_stamped: number;
  companies_skipped_existing_verdict: number; notes_written: number;
  contacts_created: number; contacts_existing: number; contacts_no_company: number;
  vessels_created: number; links_created: number; links_existing: number; links_no_company: number;
  /** X48: parent_group pointers wired from import parent hints */
  group_links?: number;
  errors: string[];
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** The 0079 CHECK allows exactly active|probably_dormant|dead|unknown — the
 *  import's richer vocabulary maps INTO it (canary catch, 2026-08-10); the
 *  verbatim status still rides the derivation's artifact_note. */
export function mapOperationalStatus(raw: string | null | undefined): string | null {
  switch ((raw ?? "").trim().toLowerCase()) {
    case "active": return "active";
    case "dormant": case "probably_dormant": return "probably_dormant";
    case "dead": case "defunct": case "acquired_renamed": return "dead";
    case "unknown": return "unknown";
    default: return null;
  }
}

async function companyByDomain(db: SupabaseClient, tenantId: string, domainRoot: string): Promise<string | null> {
  const { data } = await db.from("companies").select("id").eq("tenant_id", tenantId).eq("domain_root", domainRoot).limit(1).maybeSingle();
  return (data?.id as string) ?? null;
}

export async function importPartnerBatch(
  db: SupabaseClient,
  tenantId: string,
  payload: { companies?: ImportCompany[]; contacts?: ImportContact[]; vessels?: ImportVessel[]; links?: ImportLink[] },
): Promise<PartnerImportStats> {
  const stats: PartnerImportStats = {
    companies_created: 0, companies_merged: 0, companies_role_stamped: 0,
    companies_skipped_existing_verdict: 0, notes_written: 0,
    contacts_created: 0, contacts_existing: 0, contacts_no_company: 0,
    vessels_created: 0, links_created: 0, links_existing: 0, links_no_company: 0,
    errors: [],
  };

  // ── companies ──
  for (const co of payload.companies ?? []) {
    try {
      const domainRoot = co.domain_root ?? co.domain ?? null;
      let existingId: string | null = domainRoot ? await companyByDomain(db, tenantId, domainRoot) : null;
      if (!existingId) {
        // name fallback: exact normalized match only (the alias mirror's rule)
        const { data: byName } = await db.from("companies").select("id, name").eq("tenant_id", tenantId).ilike("name", co.name.replace(/[%_]/g, "")).limit(5);
        existingId = ((byName ?? []).find((r) => norm(String(r.name)) === norm(co.name))?.id as string) ?? null;
      }
      const mapped = mapImportRole(co.role);
      const fill: Record<string, unknown> = {};
      if (co.domain) fill.domain = co.domain;
      if (domainRoot) fill.domain_root = domainRoot;
      if (co.lane) fill.lane = co.lane;
      const opStatus = mapOperationalStatus(co.operational_status);
      if (opStatus) fill.operational_status = opStatus;
      // X48: parent_group is NOT a fill column — the import's hint names the
      // head's DOMAIN and resolves through applyGroupEvidence below (a raw
      // write would stuff a domain string into a self-FK)

      let companyId: string;
      let stamped = false;
      if (existingId) {
        companyId = existingId;
        const { data: cur } = await db.from("companies").select("role, can_supply_tonnage, domain, domain_root, lane, operational_status, parent_group").eq("id", existingId).maybeSingle();
        const upd: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(fill)) if (cur?.[k as keyof typeof cur] == null) upd[k] = v;
        // the verdict wall: role/supply land ONLY where nothing holds them yet
        if (cur?.can_supply_tonnage == null && mapped.supply != null) {
          if (cur?.role == null && mapped.role != null) upd.role = mapped.role;
          upd.can_supply_tonnage = mapped.supply;
          upd.resolve_attempted_at = new Date().toISOString();
          stamped = true;
        } else if (cur?.can_supply_tonnage != null) {
          stats.companies_skipped_existing_verdict++;
        }
        if (Object.keys(upd).length) {
          const { error } = await db.from("companies").update(upd).eq("id", existingId);
          if (error) { stats.errors.push(`company ${co.name}: merge — ${error.message}`); continue; }
        }
        stats.companies_merged++;
      } else {
        const { error } = await db.from("companies").insert({
          id: co.id, tenant_id: tenantId, name: co.name, ...fill,
          ...(mapped.role != null ? { role: mapped.role } : {}),
          ...(mapped.supply != null ? { can_supply_tonnage: mapped.supply, resolve_attempted_at: new Date().toISOString() } : {}),
        });
        if (error && error.code === "23505") { stats.companies_merged++; continue; } // race — the winner stands
        if (error) { stats.errors.push(`company ${co.name}: insert — ${error.message}`); continue; }
        companyId = co.id;
        stamped = mapped.supply != null;
        stats.companies_created++;
      }

      if (stamped) {
        stats.companies_role_stamped++;
        const ev = co.classification?.evidence?.[0];
        const derivation = {
          role: mapped.role, can_supply_tonnage: mapped.supply,
          evidence: ev?.quote ? `${ev.quote}${ev.url ? ` (${ev.url})` : ""}` : `import classification: ${co.role}`,
          artifact_note: `partner-list import — role_raw "${co.role}", status ${co.operational_status ?? "unknown"}, confidence ${co.classification?.confidence ?? "n/a"}, tier ${co.classification?.source_tier ?? "n/a"}`,
          sample_size: 0, model_id: IMPORT_SOURCE, decided_at: new Date().toISOString(),
          web_domain: domainRoot, web_context: "import_research",
        };
        const { data: existing } = await db.from("relationship_notes").select("id").eq("tenant_id", tenantId).eq("counterparty_id", companyId).maybeSingle();
        const { error: nErr } = existing
          ? await db.from("relationship_notes").update({ derivation, recomputed_at: new Date().toISOString() }).eq("id", existing.id as string)
          : await db.from("relationship_notes").insert({ tenant_id: tenantId, counterparty_id: companyId, derivation, recomputed_at: new Date().toISOString() });
        if (nErr) stats.errors.push(`company ${co.name}: note — ${nErr.message}`);
        else stats.notes_written++;
      }

      // X48 — the partner-import parent hint: a parent_group/group field
      // naming the head's DOMAIN. The head is find-or-created through the
      // X46.5 attachCompany rungs and parent_group set with the SAME
      // validation as the group-admin worker (no nesting, idempotent).
      const groupHint = (co.parent_group ?? co.group ?? "").trim();
      if (groupHint) {
        try {
          const { applyGroupEvidence } = await import("@/lib/companies/groups");
          const g = await applyGroupEvidence(db, tenantId, companyId, groupHint);
          if (g.applied) stats.group_links = (stats.group_links ?? 0) + 1;
          else if (g.reason && g.reason !== "already") stats.errors.push(`company ${co.name}: group hint "${groupHint}" — ${g.reason}`);
        } catch (e) {
          stats.errors.push(`company ${co.name}: group hint "${groupHint}" — ${(e as Error).message.slice(0, 120)}`);
        }
      }
    } catch (e) {
      stats.errors.push(`company ${co.name}: ${(e as Error).message.slice(0, 120)}`);
    }
  }

  // ── contacts (dedup by email; company via domain, stateless) ──
  const { loadOwnChannelWall, isOwnChannel } = await import("@/lib/contacts/own-channels");
  const ownWall = await loadOwnChannelWall(db, tenantId);
  const emails = (payload.contacts ?? []).map((c) => (c.email ?? c.channel_ids?.email?.[0] ?? "").toLowerCase()).filter(Boolean);
  const known = new Set<string>();
  for (let i = 0; i < emails.length; i += 100) {
    const slice = emails.slice(i, i + 100);
    const { data } = await db.from("contacts").select("channel_ids").eq("tenant_id", tenantId).or(slice.map((e) => `channel_ids->email.cs.${JSON.stringify([{ v: e }])}`).join(",")).limit(1000);
    for (const c of data ?? []) {
      for (const e of ((c.channel_ids ?? {}) as { email?: (string | { v: string })[] }).email ?? []) {
        known.add((typeof e === "string" ? e : e.v).toLowerCase());
      }
    }
  }
  for (const ct of payload.contacts ?? []) {
    try {
      const email = (ct.email ?? ct.channel_ids?.email?.[0] ?? "").toLowerCase();
      if (!email) { stats.errors.push(`contact ${ct.id}: no email`); continue; }
      if (isOwnChannel(ownWall, email)) { stats.errors.push(`contact ${email}: DESK-OWN channel — wall (X47.D.29)`); continue; }
      if (known.has(email)) { stats.contacts_existing++; continue; }
      const domain = ct.company_domain ?? null;
      const companyId = domain ? await companyByDomain(db, tenantId, domain) : null;
      if (!companyId) stats.contacts_no_company++;
      const { error } = await db.from("contacts").insert({
        tenant_id: tenantId,
        company_id: companyId,
        name: ct.name ?? ct.candidate_name ?? null,
        channel_ids: { email: [canonicalChannelEntry(email, IMPORT_SOURCE)], wa: [], tg: [] },
        source: "crm_import",
        confirmed_by_user: false,
      });
      if (error) { stats.errors.push(`contact ${email}: ${error.message}`); continue; }
      known.add(email);
      stats.contacts_created++;
    } catch (e) {
      stats.errors.push(`contact ${ct.id}: ${(e as Error).message.slice(0, 120)}`);
    }
  }

  // ── vessels (IMO stubs, never clobber) ──
  for (const v of payload.vessels ?? []) {
    if (!v.imo) continue;
    const { data: exists } = await db.from("vessels").select("imo").eq("imo", v.imo).maybeSingle();
    if (exists) continue;
    const { error } = await db.from("vessels").upsert({
      imo: v.imo, name: v.name ?? `IMO ${v.imo}`,
      ...(v.dwt != null ? { dwt: v.dwt } : {}), ...(v.built_year != null ? { built_year: v.built_year } : {}),
      ...(v.flag != null ? { flag: v.flag } : {}),
    }, { onConflict: "imo", ignoreDuplicates: true });
    if (error) stats.errors.push(`vessel ${v.imo}: ${error.message}`);
    else stats.vessels_created++;
  }

  // ── links → vessel_contacts (registry-tier access ledger, X32) ──
  for (const l of payload.links ?? []) {
    try {
      if (!l.imo || !l.company_domain) { stats.links_no_company++; continue; }
      const companyId = await companyByDomain(db, tenantId, l.company_domain);
      if (!companyId) { stats.links_no_company++; continue; }
      const { data: exists } = await db.from("vessel_contacts").select("id").eq("tenant_id", tenantId).eq("imo", l.imo).eq("company_id", companyId).limit(1).maybeSingle();
      if (exists) { stats.links_existing++; continue; }
      const now = new Date().toISOString();
      const { error } = await db.from("vessel_contacts").insert({
        tenant_id: tenantId, imo: l.imo, vessel_name: l.vessel_name ?? null, company_id: companyId,
        // CHECK vocabularies (canary catch #3): relation/access/evidence_source
        // are constrained enums — the import's provenance rides source_tier
        // ('registry') and the audit log, never an out-of-vocabulary value
        relation: ["owns", "operates", "commercial_operator", "brokers", "seeks_cargo_for", "mentioned"].includes(l.relation ?? "") ? l.relation : "mentioned",
        access_kind: l.access_kind === "direct_owner" || l.access_kind === "via_broker" ? l.access_kind : "registry_only",
        evidence_source: "web_resolution", source_tier: l.source_tier ?? "registry",
        sign: l.sign ?? 1, first_seen_at: now, last_seen_at: now, as_of: now, n_observations: 1,
        // vessel_key is GENERATED (the bulk-load trap, canary catch 2026-08-10) — never inserted
      });
      if (error) { stats.errors.push(`link ${l.imo}→${l.company_domain}: ${error.message}`); continue; }
      stats.links_created++;
    } catch (e) {
      stats.errors.push(`link ${l.imo}: ${(e as Error).message.slice(0, 120)}`);
    }
  }

  return stats;
}
