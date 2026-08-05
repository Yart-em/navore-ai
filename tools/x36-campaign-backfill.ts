#!/usr/bin/env tsx
/**
 * X36 — the campaign backfill: the two campaign days (2026-07-30/31) belong
 * in the database. Sources, in order:
 *
 *   1. the SOW's verbatim seeds (5 suppression rows, the Bayraktar tonnage
 *      offer, the DEVBULK re-resolution) — concrete by construction;
 *   2. the DB-side campaign tables (map_contact_suppression migrated, never
 *      forked; map_outbound_queue → outreach_log) when reachable;
 *   3. the Izmail order files in ../orders/ (heard_at = the WhatsApp date);
 *   4. --scratchpad <dir> for the campaign scratchpad (UAPOOL/GROUPB/
 *      gb_uncontacted → vessels, gb_ais_b3 / gb_ais_batch3 / ais_state →
 *      positions, gbres/bcres/gb_new_contacts → companies/contacts, operator
 *      links → vessel_contacts) — shape-tolerant readers that say loudly when
 *      a shape is not recognized.
 *      X30.5: accepts the July scratchpad's REAL names (gb_ais_b3.json,
 *      gb_ais_batch3.json, gb_uncontacted.json) and gb_new_contacts.json as
 *      the dict {emails, mobiles, people} it actually is.
 *
 * DRY-RUN by default — prints what WOULD be written, per source. `--write`
 * executes. Idempotent everywhere (X36.3), every fact dated to when it was
 * OBSERVED (X31.1).
 *
 * Usage: npx tsx tools/x36-campaign-backfill.ts [--write] [--scratchpad <dir>]
 */
import { createClient } from "@supabase/supabase-js";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  upsertVessels, insertPositions, upsertContacts, insertCargoOrders,
  insertSuppressionSeeds, channelKey,
  type VesselSeed, type PositionSeed, type ContactSeed, type CargoSeed,
} from "../lib/backfill/x36-writers";

// .env.local, loaded by hand (tools don't get Next's env) — tolerant of
// `KEY = value` spacing and whole-value quoting (bounty #13's edges)
for (const line of readFileSync(new URL("../.env.local", import.meta.url), "utf8").split("\n")) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
  if (m && !process.env[m[1]]) {
    const v = m[2].trim();
    process.env[m[1]] = v.length >= 2 && v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v;
  }
}

const WRITE = process.argv.includes("--write");
const scratchpadIdx = process.argv.indexOf("--scratchpad");
const SCRATCHPAD = scratchpadIdx > 0 ? process.argv[scratchpadIdx + 1] : null;

const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) { console.error("SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY required in .env.local"); process.exit(1); }
const db = createClient(url, key);

const plan: string[] = [];
const errors: string[] = [];
const say = (s: string) => { plan.push(s); };

async function mapCharteringTenant(): Promise<{ id: string; name: string }> {
  const { data, error } = await db.from("tenants").select("id, name").ilike("name", "%map%");
  if (error) throw new Error(`tenant resolve: ${error.message}`);
  // bounty #9: a fallback to (data)[0] seeds the campaign into an ARBITRARY
  // desk. Match or throw — nothing less specific than /map.?chartering/i wins.
  const hits = (data ?? []).filter((t) => /map.?chartering/i.test(t.name as string));
  if (hits.length !== 1) {
    throw new Error(`Map-chartering tenant not found unambiguously (got: ${(data ?? []).map((t) => t.name).join(", ") || "none"}) — refusing to guess which desk a campaign belongs to`);
  }
  return { id: hits[0].id as string, name: hits[0].name as string };
}

async function tableExists(table: string): Promise<boolean> {
  const { error } = await db.from(table).select("*", { count: "exact", head: true }).limit(0);
  return !(error && /does not exist|relation .* not exist/i.test(error.message));
}

async function seedSuppressions(tenantId: string) {
  const n = await insertSuppressionSeeds(db, tenantId, errors);
  say(`suppression seeds: ${n}/5 (23505-tolerant)${WRITE ? " written" : " (dry)"}`);
  // map_contact_suppression — migrate, never fork (X36's table note)
  if (await tableExists("map_contact_suppression")) {
    const { data, error } = await db.from("map_contact_suppression").select("*").limit(100);
    if (!error) {
      let migrated = 0;
      for (const r of data ?? []) {
        const cid = String(r.channel_id ?? r.channel ?? r.address ?? "").trim();
        if (!cid) continue;
        if (WRITE) {
          const { error: iErr } = await db.from("contact_suppression").insert({
            tenant_id: tenantId, channel_id: cid.toLowerCase(),
            scope: cid.includes("@") || cid.includes(".") ? "domain" : "contact",
            reason: String(r.reason ?? "migrated from map_contact_suppression"),
            decided_by: "human", evidence_ref: "map_contact_suppression",
          });
          if (!iErr || iErr.code === "23505") migrated++;
        } else migrated++;
      }
      say(`map_contact_suppression: ${migrated} row(s) migrated${WRITE ? "" : " (dry)"}`);
    }
  } else {
    say("map_contact_suppression: table absent — nothing to migrate");
  }
}

async function seedBayraktar(tenantId: string) {
  // BMI EMPEROR, 6,259 dwt, open Constantza 3/6 Aug — a live tonnage offer
  // heard 2026-07-30, speaker Erhan Bayraktar. NO imo known: the evidence is
  // imo-null and the X35 lane owns the resolution — never invent a number.
  // (vessel_aliases is SHARED-plane, 0001: no tenant_id — bounty #7.)
  if (WRITE) {
    const { data: aliasHit } = await db.from("vessel_aliases").select("id").eq("alias", "BMI EMPEROR").is("imo", null).limit(1).maybeSingle();
    if (!aliasHit) {
      const { error: aErr } = await db.from("vessel_aliases").insert({
        alias: "BMI EMPEROR", source: "campaign_reply", confidence: 0.6,
      });
      if (aErr && aErr.code !== "23505") errors.push(`alias BMI EMPEROR: ${aErr.message}`);
    }
    // bounty #7: the evidence is check-then-insert, or every --write run duplicates it
    const { data: evHit } = await db.from("evidence").select("id")
      .eq("tenant_id", tenantId).eq("fact_type", "open_tonnage")
      .contains("payload", { subject: "BMI EMPEROR", dwt: 6259 }).limit(1).maybeSingle();
    if (!evHit) {
      const { error: eErr } = await db.from("evidence").insert({
        tenant_id: tenantId,
        fact_type: "open_tonnage",
        payload: { subject: "BMI EMPEROR", dwt: 6259, load_port: "Constantza", laycan_from: "2026-08-03", laycan_to: "2026-08-06", speaker: "Erhan Bayraktar" },
        imo: null,
        observed_at: "2026-07-30T12:00:00Z", // the reply's date (X31.1), not insert time
        source_message_id: null,
        extractor_version: "x36-campaign-backfill",
        model_id: "campaign/manual",
        is_own_origin: false,
      });
      if (eErr) errors.push(`evidence BMI EMPEROR: ${eErr.message}`);
    }
  }
  say("Bayraktar offer: alias + imo-null open_tonnage evidence (X35 owns the resolution)" + (WRITE ? " written" : " (dry)"));
}

async function seedDeval(tenantId: string) {
  // The DEVBULK re-resolution (X36's cautionary row): Cuneyd is Chartering
  // Coordinator @ DEVBULK (the group's dry-bulk arm); ZIFONA stays Deval's.
  const contacts: ContactSeed[] = [{
    name: "Cuneyd Buyukkoroglu",
    title: "Chartering Coordinator",
    company: "DEVBULK",
    emails: ["dry@deval.com", "fleet@deval.com"],
    phones: ["+905322920930", "+90 216 651 1666"],
    source: "counterparty_referral",
    confirmation_tier: "user_supplied",
  }];
  if (WRITE) {
    const r = await upsertContacts(db, tenantId, contacts, errors);
    say(`DEVBULK: ${r.companies} companies, ${r.contacts} contacts, ${r.merged} merges written`);
    // the operator link: ZIFONA → Deval (ISM+commercial manager), via the new contact
    const { data: deval } = await db.from("companies").select("id").eq("tenant_id", tenantId).ilike("name", "deval%").limit(1).maybeSingle();
    const { data: cuneyd } = await db.from("contacts").select("id, company_id").eq("tenant_id", tenantId).contains("channel_ids", { wa: [{ v: "+905322920930" }] }).limit(1).maybeSingle();
    if (deval && cuneyd) {
      const { error } = await db.from("vessel_contacts").insert({
        tenant_id: tenantId, imo: null, vessel_name: "ZIFONA",
        contact_id: cuneyd.id, company_id: deval.id,
        relation: "operates", access_kind: "via_broker",
        evidence_source: "web_resolution",
        first_seen_at: "2026-07-31T00:00:00Z", last_seen_at: "2026-07-31T00:00:00Z",
        n_observations: 1,
        speaker: "Cuneyd Buyukkoroglu", artifact_kind: "operator_resolution",
      });
      if (error && error.code !== "23505") errors.push(`ZIFONA link: ${error.message}`);
      else say("ZIFONA→Deval operator link kept (via_broker, web_resolution)");
    } else {
      errors.push("ZIFONA link: Deval company or Cuneyd contact not found after the write");
    }
  } else {
    say("DEVBULK re-resolution: company + Cuneyd + ZIFONA→Deval link (dry)");
  }
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

async function izmailOrders(tenantId: string, root: string) {
  const seeds: CargoSeed[] = [];
  // bounty #5: the FK columns take unlocode or null — free text lives in
  // terms. Resolve Izmail against the ports table when it's there.
  let izmailCode: string | null = null;
  const { data: portHit } = await db.from("ports").select("unlocode").ilike("name", "%zmail%").limit(1).maybeSingle();
  izmailCode = (portHit?.unlocode as string | undefined) ?? null;

  const p1 = join(root, "orders", "izmail_2026-07-30.json");
  if (existsSync(p1)) {
    const doc = readJson(p1) as { source?: { captured_at?: string; speaker?: string }; common_terms?: Record<string, unknown>; orders?: Record<string, unknown>[] };
    const heardAt = doc.source?.captured_at ?? "2026-07-30T09:00:00Z";
    for (const o of doc.orders ?? []) {
      // honest mapping (bounty #5): qty_mt arrives as text ("5000-7000",
      // "UPTO FCC") — verbatim into terms, stem_qty stays null rather than a
      // fabricated number; a per-order laycan wins over common terms;
      // commodity is null when unstated, never "grain" invented
      const ownLaycan = typeof o.laycan === "string" ? o.laycan : null;
      seeds.push({
        ref: `izmail-0730-${String(o.ref ?? seeds.length)}`,
        commodity: typeof o.commodity === "string" ? o.commodity : null,
        quantity_mt: typeof o.quantity_mt === "number" ? o.quantity_mt : null,
        laycan_from: ownLaycan ? null : String(doc.common_terms?.laycan_from ?? "") || null,
        laycan_to: ownLaycan ? null : String(doc.common_terms?.laycan_to ?? "") || null,
        load_port: izmailCode,
        disch_port: null, // "Egypt Med" is a region, not a unlocode — the text rides terms
        terms: { ...o, own_laycan_text: ownLaycan, common_terms: doc.common_terms ?? {} },
        heard_at: heardAt,
      });
    }
  }
  const p2 = join(root, "orders", "izmail_batch2_orders.json");
  if (existsSync(p2)) {
    const rows = readJson(p2) as Record<string, unknown>[];
    for (const o of rows) {
      seeds.push({
        ref: `izmail-batch2-${String(o.id ?? seeds.length)}`,
        commodity: typeof o.cargo === "string" ? o.cargo : null,
        quantity_mt: null,
        laycan_from: null,
        laycan_to: null,
        load_port: izmailCode,
        disch_port: null,
        terms: { ...o },
        heard_at: "2026-07-30T09:00:00Z",
      });
    }
  }
  if (WRITE) {
    const n = await insertCargoOrders(db, tenantId, seeds, errors);
    say(`izmail cargo orders: ${n}/${seeds.length} written (idempotent per campaign_ref)`);
  } else {
    say(`izmail cargo orders: ${seeds.length} parsed (dry)`);
  }
}

async function mapOutbound(tenantId: string) {
  if (!(await tableExists("map_outbound_queue"))) {
    say("map_outbound_queue: table absent — the outbound side stays in the campaign scratchpad");
    return;
  }
  const { data, error } = await db.from("map_outbound_queue").select("*").limit(500);
  if (error) { errors.push(`map_outbound_queue: ${error.message}`); return; }
  say(`map_outbound_queue: ${(data ?? []).length} rows found`);
  let written = 0;
  for (const row of data ?? []) {
    const recipient = String(row.recipient ?? row.to ?? row.address ?? "").trim();
    const sentAt = row.sent_at ?? row.created_at ?? null;
    if (!recipient || !sentAt) continue;
    if (WRITE) {
      // link the counterparty by channel once companies exist (X36's table note)
      const key = channelKey(recipient);
      const { data: contact } = await db.from("contacts").select("id, company_id, channel_ids").eq("tenant_id", tenantId).limit(1000)
        .then((r) => ({ data: (r.data ?? []).find((c) => JSON.stringify(c.channel_ids).toLowerCase().includes(key)) }));
      const { error: iErr } = await db.from("outreach_log").insert({
        tenant_id: tenantId,
        counterparty_id: (contact?.company_id as string | undefined) ?? null,
        contact_id: (contact?.id as string | undefined) ?? null,
        status: "sent",
        sent_at: sentAt,
        meta: {
          campaign: "2026-07-30/31",
          channel: row.channel ?? "whatsapp",
          to: recipient,
          via: row.channel ?? "whatsapp",
          draft: { subject: null, text: String(row.body ?? row.text ?? row.draft ?? "") },
          source_table: "map_outbound_queue",
          source_id: String(row.id ?? ""),
        },
      });
      if (iErr && iErr.code !== "23505") errors.push(`outreach ${recipient}: ${iErr.message}`);
      else written++;
    } else written++;
  }
  say(`map_outbound_queue → outreach_log: ${written}${WRITE ? " written" : " (dry)"}`);
}

async function scratchpad(dir: string, tenantId: string) {
  const read = (name: string) => {
    const p = join(dir, name);
    return existsSync(p) ? readJson(p) : null;
  };
  // vessels: UAPOOL.json (100) + GROUPB.json (824) — X30.5: the July
  // scratchpad's real vessel-pool file is gb_uncontacted.json; all three
  // names are accepted (rows without an imo are skipped either way).
  const vesselSeeds: VesselSeed[] = [];
  for (const f of ["UAPOOL.json", "GROUPB.json", "gb_uncontacted.json"]) {
    const rows = read(f) as Record<string, unknown>[] | null;
    if (!rows) { say(`${f}: absent`); continue; }
    for (const r of rows) {
      const imo = Number(r.imo ?? r.IMO ?? 0);
      if (!imo) continue;
      vesselSeeds.push({
        imo,
        name: (r.name ?? r.vessel ?? null) as string | null,
        dwt: Number(r.deadweight ?? r.dwt ?? 0) || null,
        built_year: Number(r.year_built ?? r.built ?? r.blt ?? 0) || null,
        flag: (r.flag ?? r.country_iso ?? null) as string | null,
        operator_name: (r.operator ?? r.operator_name ?? r.manager ?? null) as string | null,
        operator_source: "web_resolution",
      });
    }
    say(`${f}: ${vesselSeeds.length} vessel seeds parsed`);
  }
  if (WRITE && vesselSeeds.length) {
    const r = await upsertVessels(db, vesselSeeds, errors);
    say(`vessels: ${r.inserted} inserted, ${r.coalesced} coalesced (never overwriting a non-null stored field)`);
  }

  // positions: gb_ais.json / gb_ais_extra.json / ais_state.json — X30.5: the
  // July scratchpad's real AIS files are gb_ais_b3.json / gb_ais_batch3.json.
  const fixes: PositionSeed[] = [];
  for (const f of ["gb_ais.json", "gb_ais_extra.json", "gb_ais_b3.json", "gb_ais_batch3.json", "ais_state.json"]) {
    const rows = read(f);
    if (!rows) continue;
    const list = Array.isArray(rows) ? rows : Object.values(rows as Record<string, unknown>).flat() as Record<string, unknown>[];
    for (const r of list as Record<string, unknown>[]) {
      const imo = Number(r.imo ?? 0);
      const lat = Number(r.lat), lon = Number(r.lon);
      const ts = String(r.observed_at ?? r.ts ?? r.fix_time ?? "");
      if (!imo || !Number.isFinite(lat) || !Number.isFinite(lon) || !ts) continue;
      fixes.push({
        imo, lat, lon, ts,
        nav_status: (r.nav_status ?? r.status ?? null) as string | null,
        speed_kn: Number(r.speed_kn ?? r.speed ?? 0) || null,
        draught_m: Number(r.draught_m ?? r.draught ?? 0) || null,
        destination_text: (r.destination_text ?? r.destination ?? null) as string | null,
        source: "datalastic",
      });
    }
    say(`${f}: ${fixes.length} fixes parsed`);
  }
  if (WRITE && fixes.length) {
    const n = await insertPositions(db, fixes, errors);
    say(`vessel_positions: ${n} fixes written (ts = the FIX time, X31.1)`);
  }

  // companies/contacts: gbres/, bcres/, gb_new_contacts.json — directory reads
  // are out of scope for a tolerant runner; the JSON files carry the bulk
  const contactSeeds: ContactSeed[] = [];
  const nc = read("gb_new_contacts.json");
  // X30.5: the real file is a DICT {emails, mobiles, people}, not the array
  // the first reader parsed. `people` carries the full records; bare
  // emails/mobiles are counted loudly, not folded — a channel-only row has
  // no name/company context (the mine lane materializes those continuously).
  const ncList: Record<string, unknown>[] | null = Array.isArray(nc)
    ? (nc as Record<string, unknown>[])
    : nc && typeof nc === "object" && Array.isArray((nc as Record<string, unknown>).people)
      ? ((nc as Record<string, unknown>).people as Record<string, unknown>[])
      : null;
  if (nc && !Array.isArray(nc)) {
    const d = nc as Record<string, unknown>;
    const len = (k: string) => (Array.isArray(d[k]) ? (d[k] as unknown[]).length : 0);
    say(`gb_new_contacts.json is a dict: ${len("people")} people parsed, ${len("emails")} emails + ${len("mobiles")} mobiles channel-only (counted, not folded)`);
  }
  if (ncList) {
    for (const r of ncList) {
      contactSeeds.push({
        name: (r.name ?? null) as string | null,
        title: (r.title ?? r.role ?? null) as string | null,
        company: (r.company ?? r.company_name ?? null) as string | null,
        emails: (r.emails ?? (r.email ? [r.email] : [])) as string[],
        phones: (r.phones ?? (r.phone ? [r.phone] : [])) as string[],
        source: "campaign_resolution",
      });
    }
    say(`gb_new_contacts.json: ${contactSeeds.length} contacts parsed`);
  }
  if (WRITE && contactSeeds.length) {
    const r = await upsertContacts(db, tenantId, contactSeeds, errors);
    say(`companies/contacts: ${r.companies} companies, ${r.contacts} contacts, ${r.merged} merges (dedupe by channel)`);
  }
}

async function main() {
  const tenant = await mapCharteringTenant();
  console.log(`X36 campaign backfill — tenant: ${tenant.name} (${tenant.id}) — mode: ${WRITE ? "WRITE" : "DRY-RUN"}`);
  await seedSuppressions(tenant.id);
  await seedBayraktar(tenant.id);
  await seedDeval(tenant.id);
  await izmailOrders(tenant.id, fileURLToPath(new URL("../../", import.meta.url))); // bounty #6: orders/ is a sibling of navore-ai/, and .pathname keeps %20 in "Ship Brokerage"
  await mapOutbound(tenant.id);
  if (SCRATCHPAD) await scratchpad(SCRATCHPAD, tenant.id);
  else say("no --scratchpad given: the campaign pool files (UAPOOL/GROUPB/gb_uncontacted, gb_ais*, gbres/bcres) were not loaded — re-run with --scratchpad <dir> when they land");

  console.log("\n— plan —");
  for (const line of plan) console.log(`  ${line}`);
  if (errors.length) {
    console.log("\n— errors —");
    for (const e of errors.slice(0, 40)) console.log(`  ✖ ${e}`);
    process.exitCode = 1;
  } else {
    console.log("\nno errors");
  }
}

void main().catch((e) => { console.error((e as Error).message); process.exit(1); });
