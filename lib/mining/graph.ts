import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { materializeFreshOrders } from "@/lib/mining/fresh-orders";
import { createHash } from "node:crypto";

/**
 * X30.1/X30.3 — the vessel⇄contact graph writer. Every NEW piece of
 * evidence (the extraction cron's output) with a vessel in it updates the
 * graph: fresh position, dates, cargo, rate — a living view of what the
 * desk can reach, never a one-off harvest.
 *
 * The X29.2 provenance rules are enforced at the write:
 *   - speaker: only messages the counterparty SENT (desk-inbound, not
 *     own-origin) — our own words in their thread say nothing about what
 *     they hold;
 *   - artifact_kind: a vessel named in a CARGO ORDER is seeks_cargo_for — a
 *     target, not inventory;
 *   - role_evidence: owns/operates only when the counterparty's company
 *     resolved to shipowner/operator (X29) — a broker offering tonnage is an
 *     intermediary until proven otherwise, which is exactly what
 *     access_kind = via_broker means (X32.1). registry_only rows are never
 *     published (X32.4).
 *
 * Also X31.2: logical_sources gets USED here — the common-root signature
 * (subject + day + value) groups five brokers forwarding one circular into
 * one logical source, and evidence.logical_source_id is backfilled.
 */

export interface GraphStats {
  tenant_id: string;
  evidence_scanned: number;
  links_written: number;
  links_refreshed: number;
  /** X46.7: name-only sightings — company-grade links written to
   *  company_contacts, counted SEPARATELY so the hull graph's coverage is
   *  never overstated. */
  company_links_written?: number;
  company_links_refreshed?: number;
  direct_owner: number;
  via_broker: number;
  registry_only: number;
  unattributed: number;   // evidence whose message has no counterparty we know
  logical_sources_written: number;
  /** X42.8: cargo_order evidence → cargo_orders 'heard' rows (≤10d at write). */
  fresh_orders_written?: number;
  fresh_orders_refreshed?: number;
  fresh_orders_skipped_stale?: number;
  /** X42.7: vessel offers refused at the materializer (never minted as orders). */
  fresh_orders_skipped_offer?: number;
  /** 2026-08-09 wedge: per-row write failures — loud, never a lane abort. */
  fresh_orders_failed?: number;
  model_calls: 0;         // this worker is deterministic — it spends nothing
  errors: string[];
}

const GRAPHABLE = new Set(["open_tonnage", "quote", "cargo_order", "fixture_report", "sale_listing"]);
/** Per-page size. The per-row cost is ~4 sequential queries, so the page is
 *  what must fit comfortably inside the phase budget — the loop around it
 *  keeps up with any backlog. */
const GRAPH_PAGE = 100;

interface EvidenceRow {
  id: string;
  tenant_id: string;
  fact_type: string;
  payload: Record<string, unknown>;
  imo: number | null;
  source_message_id: string | null;
  observed_at: string;
  extracted_at: string;
}

function accessFor(relation: string): "direct_owner" | "via_broker" | "registry_only" {
  if (relation === "operates") return "direct_owner"; // role shipowner/operator was required upstream
  if (relation === "commercial_operator") return "via_broker"; // X39.9: they operate, not own — the route is through them
  if (relation === "brokers") return "via_broker";
  return "registry_only"; // seeks_cargo_for / mentioned — never a route (X32.4)
}

function artifactFor(factType: string): string {
  switch (factType) {
    case "open_tonnage": return "tonnage_circular";
    case "cargo_order": return "cargo_order";
    case "quote": return "quote";
    case "fixture_report": return "fixture_recap";
    case "sale_listing": return "sale_listing";
    default: return factType;
  }
}

/** X31.2: the common-root signature — five brokers forwarding one circular
 *  are ONE logical source (subject + the day + the number). */
export function logicalSignature(payload: Record<string, unknown>, observedAt: string): string | null {
  const subject = String(payload.subject ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!subject) return null;
  const day = observedAt.slice(0, 10);
  const value = payload.value ?? payload.dwt ?? "";
  return createHash("sha256").update(`${subject}|${day}|${value}`).digest("hex").slice(0, 24);
}

export async function runGraphUpdate(
  tenantId: string,
  dbOverride?: SupabaseClient,
  opts: { deadlineMs?: number; pageSize?: number; now?: () => Date } = {},
): Promise<GraphStats> {
  const db = dbOverride ?? supabaseAdmin();
  const pageSize = Math.max(opts.pageSize ?? GRAPH_PAGE, 1);
  const deadline = opts.deadlineMs != null ? Date.now() + opts.deadlineMs : Infinity;
  const stats: GraphStats = {
    tenant_id: tenantId, evidence_scanned: 0, links_written: 0, links_refreshed: 0,
    direct_owner: 0, via_broker: 0, registry_only: 0, unattributed: 0,
    logical_sources_written: 0, model_calls: 0, errors: [],
  };

  const { data: cur } = await db.from("mining_cursor").select("mined_before, graphed_before, graphed_last_id").eq("tenant_id", tenantId).maybeSingle();
  let graphedBefore = (cur?.graphed_before as string | undefined) ?? "1970-01-01T00:00:00.000Z";
  let graphedLastId = (cur?.graphed_last_id as string | undefined) ?? null;
  const minedBeforeExisting = (cur?.mined_before as string | undefined) ?? null;

  // contacts + companies ONCE per tenant (desk scale) — attribution is
  // deterministic, and reloading them per page is the cost that scales.
  const [{ data: contacts }, { data: companies }] = await Promise.all([
    // ordered: two contacts sharing one phone collapse to one map key, and an
    // unordered read made attribution Postgres-order luck (verify NEW-2)
    db.from("contacts").select("id, company_id, channel_ids").eq("tenant_id", tenantId).order("id", { ascending: true }).limit(1000),
    db.from("companies").select("id, role").eq("tenant_id", tenantId).limit(1000),
  ]);
  const roleByCompany = new Map((companies ?? []).map((c) => [c.id as string, (c.role as string | null) ?? null]));
  const contactByAddress = new Map<string, { id: string; company_id: string | null }>();
  for (const c of contacts ?? []) {
    const ids = (c.channel_ids ?? {}) as Record<string, (string | { v: string })[]>;
    for (const [kind, list] of Object.entries(ids)) {
      for (const e of list ?? []) {
        // Bounty #4: the key must survive format divergence. wa/tg entries are
        // stored RAW (CSV import writes "+90 532 616 55 63") while vendor
        // senders are digit strings — byte-comparison made the whole chat
        // half of the graph silently dark. Phones key on DIGITS ONLY (≥7,
        // or it's not a phone); anything else falls back to its lowercase
        // form so a non-phone handle still matches byte-for-byte.
        const raw = (typeof e === "string" ? e : e.v).trim();
        const digits = raw.replace(/[^\d]/g, "");
        const key = kind === "email" ? raw.toLowerCase() : digits.length >= 7 ? digits : raw.toLowerCase();
        if (key) contactByAddress.set(key, { id: c.id as string, company_id: (c.company_id as string | null) ?? null });
      }
    }
  }

  /*
   * The keep-up loop (X30.3-followup, copilot measured 10/10 consecutive
   * FUNCTION_INVOCATION_TIMEOUTs 2026-08-05): the watermark used to advance
   * only at COMPLETION, so a timeout restarted the same 300-row batch from
   * the same mark — forever. Now the cursor is a (extracted_at, id) keyset
   * persisted PER COMPLETED PAGE: a hard kill resumes exactly, no tie row
   * lost, no row processed twice. Pages only ever break BETWEEN pages — a
   * mid-page stop would re-walk rows and double-count n_observations.
   */
  for (;;) {
    if (Date.now() >= deadline) break;

    let q = db
      .from("evidence")
      .select("id, tenant_id, fact_type, payload, imo, source_message_id, observed_at, extracted_at")
      .eq("tenant_id", tenantId)
      .order("extracted_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(pageSize);
    if (graphedLastId) q = q.or(`extracted_at.gt.${graphedBefore},and(extracted_at.eq.${graphedBefore},id.gt.${graphedLastId})`);
    else q = q.gt("extracted_at", graphedBefore);
    const { data: evRows, error } = await q;
    if (error) throw new Error(`graph evidence fetch: ${error.message}`);
    const rows = (evRows ?? []) as EvidenceRow[];
    if (rows.length === 0) break;
    stats.evidence_scanned += rows.length;
    const evidence = rows.filter((e) => GRAPHABLE.has(e.fact_type) && e.source_message_id);

    // the source messages (chunked .in — M4's lesson)
    const msgIds = [...new Set(evidence.map((e) => e.source_message_id!))];
    const msgById = new Map<string, { sender: string | null; channel: string; is_own_origin: boolean; received_at: string }>();
    for (let i = 0; i < msgIds.length; i += 200) {
      const { data: msgs, error: mErr } = await db
        .from("messages")
        .select("id, sender, channel, is_own_origin, received_at")
        .in("id", msgIds.slice(i, i + 200));
      if (mErr) { stats.errors.push(`messages read: ${mErr.message}`); continue; }
      for (const m of msgs ?? []) msgById.set(m.id as string, m as never);
    }

    for (const ev of rows) {
      if (!GRAPHABLE.has(ev.fact_type) || !ev.source_message_id) continue;
      const msg = msgById.get(ev.source_message_id);
      // X29.2 speaker: only what the counterparty SENT — own-origin and
      // unattributable messages build no relationship rows
      if (!msg || msg.is_own_origin || !msg.sender) { stats.unattributed++; continue; }
      // Bounty #4: the lookup normalizes like the map — phones to digits (≥7),
      // everything else to its lowercase form
      const senderDigits = msg.sender.replace(/[^\d]/g, "");
      const senderKey = msg.channel === "email"
        ? msg.sender.trim().toLowerCase()
        : senderDigits.length >= 7 ? senderDigits : msg.sender.trim().toLowerCase();
      const contact = contactByAddress.get(senderKey);
      if (!contact) { stats.unattributed++; continue; }
      const role = contact.company_id ? (roleByCompany.get(contact.company_id) ?? null) : null;

      /*
       * X39.9 — first-person versus third-party is the entire game. The graph
       * only ever links messages the counterparty SENT (X29.2), so an
       * open_tonnage/quote here is the counterparty's OWN offer in their OWN
       * voice — first-person inventory. Two lanes, kept distinct:
       *   - a company whose role resolved shipowner/operator gets X29's
       *     ownership-grade link: `operates` → direct_owner (the registry of
       *     record CAN know them — the role resolution already did);
       *   - everyone else climbs X39.9's behavioural ladder: the SECOND
       *     observation upgrades brokers → commercial_operator (no registry
       *     will ever know a TC operator; the market IS the registry — but one
       *     message never confers operatorship).
       * Third-party circulation would earn brokers and NEVER operatorship —
       * and a cargo-order vessel stays a target, not inventory (X29.2).
       */
      const firstPersonOffer = ev.fact_type === "open_tonnage" || ev.fact_type === "quote";
      const vesselName = typeof ev.payload.subject === "string" ? ev.payload.subject : null;
      if (ev.imo == null && !vesselName) { stats.unattributed++; continue; }
      const vesselKey = ev.imo != null ? String(ev.imo) : `name:${vesselName!.trim().toLowerCase()}`;

      // X46.7: a name-only sighting is a COMPANY-grade link — with
      // vessel_contacts.imo NOT NULL it can no longer enter the hull graph.
      // It lands in company_contacts carrying the vessel name it claims,
      // promotable by the resolver (tools/resolve-vessel-contact-imos.ts)
      // when the name resolves. The observation ladder below runs on the
      // company table for these, same rules.
      const companyGrade = ev.imo == null;

      // the ladder needs the prior observation count before deciding — and only
      // POSITIVE rows count: a denial (X39.5) is not a sighting to build on, and
      // the re-climb after a denial starts from zero by design
      const { data: prior } = firstPersonOffer
        ? companyGrade
          ? await db
              .from("company_contacts")
              .select("id, relation, n_observations, last_seen_at, contact_id")
              .eq("tenant_id", tenantId)
              .eq("vessel_name", vesselName!.trim()) // as stored by this lane (trimmed at write)
              .eq("contact_id", contact.id)
              .in("relation", ["brokers", "commercial_operator", "operates"])
              .gt("sign", 0)
              .limit(1)
              .maybeSingle()
          : await db
              .from("vessel_contacts")
              .select("id, relation, n_observations, last_seen_at, contact_id")
              .eq("tenant_id", tenantId)
              .eq("vessel_key", vesselKey)
              .eq("contact_id", contact.id)
              .in("relation", ["brokers", "commercial_operator", "operates"])
              .gt("sign", 0)
              .limit(1)
              .maybeSingle()
        : { data: null };

      let relation: string;
      if (ev.fact_type === "cargo_order") {
        relation = "seeks_cargo_for"; // a target, not inventory (X29.2)
      } else if (firstPersonOffer) {
        const priorObs = (prior?.n_observations as number | undefined) ?? 0;
        const ownerRole = role === "shipowner" || role === "operator";
        relation = ownerRole ? "operates" : priorObs >= 1 ? "commercial_operator" : "brokers";
      } else {
        relation = "mentioned"; // fixture/sale context
      }
      const access = accessFor(relation);
      const sourceTier = "counterparty_said"; // the graph only writes what the counterparty SAID (X29.2)

      const seenAt = msg.received_at ?? ev.observed_at; // the MESSAGE date (X31.1), never ingest time
      const row = {
        tenant_id: tenantId,
        imo: ev.imo,
        vessel_name: vesselName?.trim() ?? null, // trimmed — the generated vessel_key btrims (0071), so does the stored name
        contact_id: contact.id,
        company_id: contact.company_id,
        relation,
        access_kind: access,
        source_tier: sourceTier,
        as_of: seenAt, // X39.2: the date the claim was TRUE — the message date
        evidence_source: msg.channel === "email" ? "desk_email" : "desk_chat",
        first_seen_at: seenAt,
        last_seen_at: seenAt,
        // the count is of (vessel, contact) SIGHTINGS, not of this rung — a
        // brokers→commercial_operator upgrade carries the earlier sightings
        // forward instead of restarting the graph's own weight metric at 1
        n_observations: ((prior?.n_observations as number | undefined) ?? 0) + 1,
        source_message_id: ev.source_message_id,
        speaker: msg.sender,
        artifact_kind: artifactFor(ev.fact_type),
      };

      // X39.9.5 churn: a SECOND first-person claimant for this vessel inside
      // the decay window — both kept, flagged disputed, never silently merged.
      // sign>0: a NEGATIVE row is a denial on record, not a rival claim —
      // flagging it "disputed" would mislabel the denial and flag-noise every
      // legitimate claim made within 90 days of one (bounty)
      // X46.7: churn is a hull-graph concept (it keys on vessel_key) — a
      // company-grade link skips it.
      if (!companyGrade && relation === "commercial_operator") {
        const { data: rivals } = await db
          .from("vessel_contacts")
          .select("id, contact_id, last_seen_at")
          .eq("tenant_id", tenantId)
          .eq("vessel_key", vesselKey)
          .eq("relation", "commercial_operator")
          .neq("contact_id", contact.id)
          .gt("sign", 0)
          .limit(5);
        for (const rival of rivals ?? []) {
          const ageMs = Date.parse(seenAt) - Date.parse(rival.last_seen_at as string);
          if (ageMs < 90 * 86_400_000) {
            await db.from("vessel_contacts").update({ disputed: true }).eq("id", rival.id);
            (row as Record<string, unknown>).disputed = true;
          }
        }
      }

      // X46.7: the company-grade write — same sighting bookkeeping, on the
      // honest table, keyed by the vessel NAME it claims
      if (companyGrade) {
        const { imo: _imo, ...companyRow } = row; // company_contacts carries no imo column
        const { data: existingCo } = await db
          .from("company_contacts")
          .select("id, n_observations, last_seen_at")
          .eq("tenant_id", tenantId)
          .eq("vessel_name", companyRow.vessel_name as string)
          .eq("contact_id", contact.id)
          .eq("relation", relation)
          .gt("sign", 0)
          .limit(1)
          .maybeSingle();
        if (existingCo) {
          const { error: upErr } = await db
            .from("company_contacts")
            .update({
              last_seen_at: Date.parse(seenAt) > Date.parse(existingCo.last_seen_at as string) ? seenAt : existingCo.last_seen_at,
              as_of: Date.parse(seenAt) > Date.parse(existingCo.last_seen_at as string) ? seenAt : existingCo.last_seen_at,
              n_observations: (existingCo.n_observations as number) + 1,
            })
            .eq("id", existingCo.id);
          if (upErr) { stats.errors.push(`company-link refresh ${ev.id}: ${upErr.message}`); continue; }
          stats.company_links_refreshed = (stats.company_links_refreshed ?? 0) + 1;
        } else {
          const { error: coErr } = await db.from("company_contacts").insert(companyRow);
          if (coErr) { stats.errors.push(`company-link ${ev.id}: ${coErr.message}`); continue; }
          stats.company_links_written = (stats.company_links_written ?? 0) + 1;
        }
        // the access profile of the sighting is counted either way — the
        // table differs, the desk's reach question does not
        if (access === "direct_owner") stats.direct_owner++;
        else if (access === "via_broker") stats.via_broker++;
        else stats.registry_only++;
        continue;
      }

      const { error: insErr } = await db.from("vessel_contacts").insert(row);
      if (insErr && insErr.code === "23505") {
        // seen before: refresh recency + weight (X30.3 the living graph) —
        // read-then-write (PostgREST has no n+1, and the unique key is the
        // GENERATED vessel_key, so the imo filter would miss name-keyed rows)
        const { data: existing } = await db
          .from("vessel_contacts")
          .select("id, n_observations, last_seen_at")
          .eq("tenant_id", tenantId)
          .eq("vessel_key", vesselKey)
          .eq("contact_id", contact.id)
          .eq("relation", relation)
          .gt("sign", 0) // a NEGATIVE row is a dated denial — the 23505 must not refresh it back to life (bounty)
          .maybeSingle();
        if (existing) {
          const { error: upErr } = await db
            .from("vessel_contacts")
            .update({
              last_seen_at: Date.parse(seenAt) > Date.parse(existing.last_seen_at as string) ? seenAt : existing.last_seen_at,
              as_of: Date.parse(seenAt) > Date.parse(existing.last_seen_at as string) ? seenAt : existing.last_seen_at,
              n_observations: (existing.n_observations as number) + 1,
              // never touch sign/source_tier here — a refresh must not soften a
              // denial, and a denial is never refreshed (its writers date it)
            })
            .eq("id", existing.id);
          if (upErr) { stats.errors.push(`refresh ${ev.id}: ${upErr.message}`); continue; }
          stats.links_refreshed++;
        }
      } else if (insErr) {
        stats.errors.push(`link ${ev.id}: ${insErr.message}`);
        continue;
      } else {
        stats.links_written++;
      }

      // X39.9.6 — the AIS witness: the claimed operator's stated intention
      // matched subsequently observed movement. Free evidence the counterparty
      // cannot fake retroactively. Bounty fixes: the window is BOUNDED both
      // ways (destinations are set up to ~2 days ahead of the claim; the
      // corroborating movement lives in the fortnight after — a fix from
      // three weeks later says nothing about THIS claim); up to 5 fixes are
      // scanned, not just the latest (a newer "AT SEA" fix must not hide the
      // corroborating one); and a load_port under 3 chars is noise, never a
      // match (a whitespace payload matched every destination with a space).
      const loadPortRaw = typeof ev.payload.load_port === "string" ? ev.payload.load_port.trim() : null;
      if (ev.imo != null && loadPortRaw && loadPortRaw.length >= 3) {
        const { data: fixes } = await db
          .from("vessel_positions")
          .select("destination_text, ts")
          .eq("imo", ev.imo)
          .gte("ts", new Date(Date.parse(seenAt) - 2 * 86_400_000).toISOString())
          .lte("ts", new Date(Date.parse(seenAt) + 14 * 86_400_000).toISOString())
          .order("ts", { ascending: false })
          .limit(5);
        const needle = loadPortRaw.toLowerCase().slice(0, 6);
        const witnessed = (fixes ?? []).some((f) =>
          ((f.destination_text as string | null) ?? "").toLowerCase().includes(needle));
        if (witnessed) {
          await db.from("vessel_contacts").update({ ais_witness: true })
            .eq("tenant_id", tenantId).eq("vessel_key", vesselKey).eq("contact_id", contact.id).eq("relation", relation);
        }
      }

      if (access === "direct_owner") stats.direct_owner++;
      else if (access === "via_broker") stats.via_broker++;
      else stats.registry_only++;
    }

    // X42.8 fresh-orders materialization, same hourly trigger, same pass:
    // cargo_order evidence → cargo_orders 'heard' rows (≤10-day gate at
    // write, X42.1 newest-wins on the dedup key). The stats counters ride
    // the GraphStats the heartbeat already ships. X42.9's source_type joins
    // the sender's role through the SAME maps the graph built (DB first —
    // companies.role is the X29 verdict store; no separate pass).
    const roleForSender = (sender: string, channel: string): string | null => {
      const digits = sender.replace(/[^\d]/g, "");
      const key = channel === "email" ? sender.trim().toLowerCase() : digits.length >= 7 ? digits : sender.trim().toLowerCase();
      const contact = contactByAddress.get(key);
      return contact?.company_id ? (roleByCompany.get(contact.company_id) ?? null) : null;
    };
    const foStats = {
      fresh_orders_written: stats.fresh_orders_written ?? 0,
      fresh_orders_refreshed: stats.fresh_orders_refreshed ?? 0,
      fresh_orders_skipped_stale: stats.fresh_orders_skipped_stale ?? 0,
      fresh_orders_skipped_offer: stats.fresh_orders_skipped_offer ?? 0,
      fresh_orders_failed: stats.fresh_orders_failed ?? 0,
      errors: [] as string[],
    };
    // 2026-08-09 wedge: a fresh-orders failure must NEVER abort the graph pass
    // — the materializer is per-row tolerant now, and this catch is the second
    // wall for anything batch-level (a table read, a schema drift). Evidence
    // graphing and the cursor advance are the lane's job; orders are a rider.
    try {
      // the clock rides opts (tests pin it; production defaults to the real
      // clock inside materializeFreshOrders) — a fixed fixture date must not
      // time-bomb the 10-day freshness cutoff
      await materializeFreshOrders(db, tenantId, rows, msgById, foStats, { roleForSender, ...(opts.now ? { now: opts.now } : {}) });
    } catch (e) {
      stats.errors.push(`fresh-orders pass: ${(e as Error).message.slice(0, 200)}`);
    }
    for (const err of foStats.errors) stats.errors.push(err);
    stats.fresh_orders_written = foStats.fresh_orders_written;
    stats.fresh_orders_refreshed = foStats.fresh_orders_refreshed;
    stats.fresh_orders_skipped_stale = foStats.fresh_orders_skipped_stale;
    stats.fresh_orders_skipped_offer = foStats.fresh_orders_skipped_offer;
    stats.fresh_orders_failed = foStats.fresh_orders_failed;

    // X31.2 — logical_sources gets USED: group THIS PAGE's evidence by the
    // common-root signature and backfill evidence.logical_source_id. The
    // backfill is ONE update per group (was one per evidence row — that
    // per-id write loop alone was ~300 sequential round trips a batch).
    const bySignature = new Map<string, { signature: string; root: string; ids: string[] }>();
    for (const ev of rows) {
      if (!ev.source_message_id) continue;
      const sig = logicalSignature(ev.payload ?? {}, ev.observed_at);
      if (!sig) continue;
      const group = bySignature.get(sig) ?? { signature: sig, root: ev.source_message_id, ids: [] as string[] };
      group.ids.push(ev.id);
      bySignature.set(sig, group);
    }
    for (const g of bySignature.values()) {
      const { data: existing } = await db
        .from("logical_sources")
        .select("id")
        .eq("tenant_id", tenantId)
        .eq("signature", g.signature)
        .maybeSingle();
      let sourceId = existing?.id as string | undefined;
      if (!sourceId) {
        const { data: created, error: lsErr } = await db
          .from("logical_sources")
          .insert({ tenant_id: tenantId, root_message_id: g.root, signature: g.signature })
          .select("id")
          .single();
        if (lsErr) { stats.errors.push(`logical_source: ${lsErr.message}`); continue; }
        sourceId = created.id as string;
        stats.logical_sources_written++;
      }
      if (g.ids.length) {
        await db.from("evidence").update({ logical_source_id: sourceId }).in("id", g.ids).is("logical_source_id", null);
      }
    }

    // The watermark persists PER COMPLETED PAGE — a hard kill between pages
    // resumes exactly here. The pair is the MAX (extracted_at, id) over the
    // page, never "the last row returned": the query orders by both (so in
    // production the max IS the last row), but a fake or a future query
    // change that breaks ordering must not rewind the graph.
    let last = rows[0];
    for (const r of rows) {
      if (r.extracted_at > last.extracted_at || (r.extracted_at === last.extracted_at && r.id > last.id)) last = r;
    }
    await db.from("mining_cursor").upsert({
      tenant_id: tenantId,
      // never rewind the MINING watermark — and a fresh tenant gets EPOCH,
      // never this run's newest (bounty #3's clobber class: a reply-time
      // watermark would skip all of history)
      mined_before: minedBeforeExisting ?? "1970-01-01T00:00:00.000Z",
      graphed_before: last.extracted_at,
      graphed_last_id: last.id,
      updated_at: new Date().toISOString(),
    });
    graphedBefore = last.extracted_at;
    graphedLastId = last.id;
    if (rows.length < pageSize) break; // the queue is read to its end
  }

  await appendAuditLog(db, "worker:graph-update", { tenant_id: tenantId, stats });
  return stats;
}

export async function runGraphUpdateAll(
  limit: number,
  dbOverride?: SupabaseClient,
  opts: { deadlineMs?: number; pageSize?: number } = {},
): Promise<GraphStats[]> {
  const db = dbOverride ?? supabaseAdmin();
  const { data, error } = await db.from("channel_accounts").select("tenant_id").limit(200);
  if (error) throw new Error(`tenant scan: ${error.message}`);
  const tenants = [...new Set((data ?? []).map((r) => r.tenant_id as string))].slice(0, Math.max(1, limit));
  const out: GraphStats[] = [];
  for (const t of tenants) {
    try {
      out.push(await runGraphUpdate(t, db, opts));
    } catch (e) {
      out.push({
        tenant_id: t, evidence_scanned: 0, links_written: 0, links_refreshed: 0,
        direct_owner: 0, via_broker: 0, registry_only: 0, unattributed: 0,
        logical_sources_written: 0, model_calls: 0, errors: [(e as Error).message],
      });
    }
  }
  return out;
}
