import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * X36 — the campaign backfill's writers. The two campaign days (2026-07-30/31)
 * belong in the database, and X36.3's boundary rules them: route through the
 * pipeline's own writers wherever one exists, idempotent everywhere, and the
 * X31.1 rule holds — every fact carries the date it was OBSERVED, never the
 * date it was inserted.
 *
 * The functions are deliberately db-injectable: the tool runs them against
 * production, the tests against a fake.
 */

/* ── vessels: upsert coalescing — NEVER overwrite a non-null stored field ── */

export interface VesselSeed {
  imo: number;
  name?: string | null;
  dwt?: number | null;
  built_year?: number | null;
  flag?: string | null;
  operator_name?: string | null;
  operator_source?: string;
}

/** Coalesce: only NULL stored fields are filled. A stored value is never
 *  overwritten by a backfill (the campaign's data is good, the registry's
 *  existing data is not up for replacement). */
export function coalesceVessel(existing: Record<string, unknown> | null, seed: VesselSeed): Record<string, unknown> {
  const out: Record<string, unknown> = { imo: seed.imo };
  for (const f of ["name", "dwt", "built_year", "flag", "operator_name"] as const) {
    const v = seed[f as keyof VesselSeed];
    if (v != null && (existing == null || existing[f] == null)) out[f] = v;
  }
  if (seed.operator_source && (existing == null || existing.operator_source == null)) {
    out.operator_source = seed.operator_source;
  }
  return out;
}

export async function upsertVessels(
  db: SupabaseClient,
  seeds: VesselSeed[],
  errors: string[],
): Promise<{ inserted: number; coalesced: number }> {
  let inserted = 0;
  let coalesced = 0;
  for (const seed of seeds) {
    if (!Number.isInteger(seed.imo) || seed.imo <= 0) { errors.push(`vessel seed without a valid imo: ${JSON.stringify(seed).slice(0, 120)}`); continue; }
    const { data: existing, error: rErr } = await db.from("vessels").select("*").eq("imo", seed.imo).maybeSingle();
    if (rErr) { errors.push(`vessel ${seed.imo} read: ${rErr.message}`); continue; }
    const row = coalesceVessel(existing as Record<string, unknown> | null, {
      ...seed,
      operator_source: seed.operator_source ?? "web_resolution",
    });
    if (!existing) {
      const { error } = await db.from("vessels").insert({ ...row, identity_kind: "imo", identity_confidence: "inbox_corroborated", updated_at: new Date().toISOString() });
      if (error && error.code !== "23505") errors.push(`vessel ${seed.imo} insert: ${error.message}`);
      else inserted++;
    } else if (Object.keys(row).length > 1) {
      const { error } = await db.from("vessels").update(row).eq("imo", seed.imo);
      if (error) errors.push(`vessel ${seed.imo} coalesce: ${error.message}`);
      else coalesced++;
    }
  }
  return { inserted, coalesced };
}

/* ── positions: the live shape, ts = the FIX time (X31.1) ── */

export interface PositionSeed {
  imo: number;
  lat: number;
  lon: number;
  ts: string; // the FIX time, never the insert time
  nav_status?: string | null;
  speed_kn?: number | null;
  draught_m?: number | null;
  destination_text?: string | null;
  source: string;
}

export function positionRow(seed: PositionSeed): Record<string, unknown> {
  return {
    imo: seed.imo,
    ts: seed.ts,
    geo: `(${seed.lon},${seed.lat})`,
    lat: seed.lat,
    lon: seed.lon,
    nav_status: seed.nav_status ?? null,
    speed_kn: seed.speed_kn ?? null,
    draught_m: seed.draught_m ?? null,
    destination_text: seed.destination_text ?? null,
    observed_at: seed.ts, // both views of the table, never diverging
    source: seed.source,
  };
}

export async function insertPositions(
  db: SupabaseClient,
  seeds: PositionSeed[],
  errors: string[],
): Promise<number> {
  let written = 0;
  for (const seed of seeds) {
    const { error } = await db.from("vessel_positions").upsert(positionRow(seed), { onConflict: "imo,ts" });
    if (error) errors.push(`position ${seed.imo}@${seed.ts}: ${error.message}`);
    else written++;
  }
  return written;
}

/* ── contacts: dedupe by channel (email lowercase, phone digits — the
 *  operator-resolve route's own rule) ── */

export interface ContactSeed {
  name?: string | null;
  title?: string | null;
  company?: string | null;
  emails?: string[];
  phones?: string[];
  source: string;
  confirmation_tier?: string;
}

export function channelKey(raw: string): string {
  return raw.includes("@") ? raw.trim().toLowerCase() : raw.replace(/[^\d]/g, "");
}

export async function upsertContacts(
  db: SupabaseClient,
  tenantId: string,
  seeds: ContactSeed[],
  errors: string[],
): Promise<{ companies: number; contacts: number; merged: number }> {
  let companies = 0;
  let contacts = 0;
  let merged = 0;

  const { data: existingCompanies } = await db.from("companies").select("id, name").eq("tenant_id", tenantId).limit(1000);
  const companyByName = new Map((existingCompanies ?? []).map((c) => [(c.name as string).trim().toLowerCase(), c.id as string]));
  const { data: existingContacts } = await db.from("contacts").select("id, company_id, channel_ids").eq("tenant_id", tenantId).limit(1000);
  const contactByChannel = new Map<string, { id: string; company_id: string | null; channel_ids: Record<string, unknown> }>();
  for (const c of existingContacts ?? []) {
    const ids = (c.channel_ids ?? {}) as Record<string, (string | { v: string })[]>;
    for (const list of Object.values(ids)) {
      for (const e of list ?? []) {
        const v = channelKey(typeof e === "string" ? e : e.v);
        if (v) contactByChannel.set(v, { id: c.id as string, company_id: (c.company_id as string | null) ?? null, channel_ids: c.channel_ids as never });
      }
    }
  }

  for (const seed of seeds) {
    let companyId: string | null = null;
    if (seed.company) {
      const key = seed.company.trim().toLowerCase();
      companyId = companyByName.get(key) ?? null;
      if (!companyId) {
        const { data: co, error } = await db.from("companies").insert({ tenant_id: tenantId, name: seed.company.trim(), sanctions_status: "unknown" }).select("id").single();
        if (error) { errors.push(`company ${seed.company}: ${error.message}`); continue; }
        companyId = co.id as string;
        companyByName.set(key, companyId);
        companies++;
      }
    }

    const channelIds: Record<string, { v: string; source: string }[]> = { email: [], wa: [], tg: [] };
    for (const e of seed.emails ?? []) channelIds.email.push({ v: e.trim(), source: seed.source });
    for (const p of seed.phones ?? []) channelIds.wa.push({ v: p.trim(), source: seed.source });
    const channels = [...(seed.emails ?? []), ...(seed.phones ?? [])].map(channelKey).filter(Boolean);
    const hit = channels.map((k) => contactByChannel.get(k)).find(Boolean);

    if (hit) {
      // merge channels onto the existing contact — dedupe, never duplicate
      const ids = (hit.channel_ids ?? {}) as Record<string, { v: string; source?: string }[]>;
      const next = { ...ids };
      let changed = false;
      for (const kind of ["email", "wa", "tg"] as const) {
        const have = new Set((next[kind] ?? []).map((e) => channelKey(e.v)));
        for (const e of channelIds[kind as "email" | "wa"] ?? []) {
          if (!have.has(channelKey(e.v))) { (next[kind] ??= []).push(e); changed = true; }
        }
      }
      if (changed) {
        const { error } = await db.from("contacts").update({ channel_ids: next }).eq("id", hit.id);
        if (error) errors.push(`contact merge ${hit.id}: ${error.message}`);
        else merged++;
      }
      if (companyId && !hit.company_id) {
        await db.from("contacts").update({ company_id: companyId }).eq("id", hit.id);
      }
      continue;
    }

    const { data: c, error } = await db.from("contacts").insert({
      tenant_id: tenantId,
      company_id: companyId,
      name: seed.name ?? null,
      title: seed.title ?? null,
      channel_ids: channelIds,
      source: seed.source,
      confirmation_tier: seed.confirmation_tier ?? null,
      sanctions_status: "unknown",
      confirmed_by_user: false,
    }).select("id").single();
    if (error) { errors.push(`contact ${seed.name ?? channels[0]}: ${error.message}`); continue; }
    for (const k of channels) contactByChannel.set(k, { id: c.id as string, company_id: companyId, channel_ids: channelIds as never });
    contacts++;
  }
  return { companies, contacts, merged };
}

/* ── cargo orders: the Izmail inquiries, heard_at = the WhatsApp date ── */

export interface CargoSeed {
  ref: string;
  /** null when unstated — never invented (bounty #5: "grain" was). */
  commodity: string | null;
  quantity_mt: number | null;
  laycan_from: string | null;
  laycan_to: string | null;
  /** unlocode or null — the columns are FK'd to ports; free text rides terms. */
  load_port: string | null;
  disch_port: string | null;
  terms: Record<string, unknown>;
  heard_at: string; // the WhatsApp date (X31.1)
}

export async function insertCargoOrders(
  db: SupabaseClient,
  tenantId: string,
  seeds: CargoSeed[],
  errors: string[],
): Promise<number> {
  let written = 0;
  for (const seed of seeds) {
    // idempotent per (tenant, ref) — the ref rides in terms so a re-run finds it
    const { data: existing } = await db
      .from("cargo_orders")
      .select("id")
      .eq("tenant_id", tenantId)
      .contains("terms", { campaign_ref: seed.ref })
      .limit(1)
      .maybeSingle();
    if (existing) continue;
    const { error } = await db.from("cargo_orders").insert({
      tenant_id: tenantId,
      stem_qty: seed.quantity_mt,
      laycan_from: seed.laycan_from,
      laycan_to: seed.laycan_to,
      load_port: seed.load_port,
      disch_port: seed.disch_port,
      terms: { ...seed.terms, campaign_ref: seed.ref, commodity: seed.commodity },
      private: true, // X36: a desk's own orders are private-plane
      heard_at: seed.heard_at,
      status: "active",
    });
    if (error) errors.push(`cargo ${seed.ref}: ${error.message}`);
    else written++;
  }
  return written;
}

/* ── the verbatim seeds (X36's table, quotable by construction) ── */

export const X36_SUPPRESSION_SEEDS: { channel_id: string; scope: "contact" | "domain"; reason: string; decided_by: "human" | "model" }[] = [
  { channel_id: "+34661844433", scope: "contact", reason: "Traba — private number, use the German one (his own words, quote on file)", decided_by: "human" },
  { channel_id: "+905332084025", scope: "contact", reason: "dead number — WhatsApp 422 invalid_recipient (X30.2's exact case)", decided_by: "human" },
  { channel_id: "astramar.net", scope: "domain", reason: "NXDOMAIN — the domain does not exist", decided_by: "human" },
  { channel_id: "bartin@gumustas.com.tr", scope: "contact", reason: "550 mailbox unavailable (hard bounce)", decided_by: "human" },
  { channel_id: "info@arelshipping.com", scope: "contact", reason: "550 mailbox unavailable (hard bounce)", decided_by: "human" },
];

export async function insertSuppressionSeeds(
  db: SupabaseClient,
  tenantId: string,
  errors: string[],
): Promise<number> {
  let written = 0;
  for (const seed of X36_SUPPRESSION_SEEDS) {
    const { error } = await db.from("contact_suppression").insert({
      tenant_id: tenantId,
      channel_id: seed.channel_id.toLowerCase(),
      scope: seed.scope,
      reason: seed.reason,
      decided_by: seed.decided_by,
      evidence_ref: "x36-campaign-backfill",
    });
    if (error && error.code !== "23505") errors.push(`suppression ${seed.channel_id}: ${error.message}`);
    else written++;
  }
  return written;
}
