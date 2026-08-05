/**
 * X42.8 fresh-orders materialization. `cargo_order` evidence exists but
 * nothing turned it into `cargo_orders` status='heard' rows — the
 * fresh-order list never self-produced. This is the writer, invoked inside
 * graph-update's hourly pass (the SOW's named trigger: same cron, same pass,
 * no new lane).
 *
 * Rules enforced at the write:
 *  - X42.5's ≤10-day gate AT WRITE TIME: a replayed June circular produces
 *    vessel⇄contact links (mapping mines ALL history) but never a 'heard'
 *    order — actionable orders come only from fresh messages.
 *  - X42.1 newest-wins on the dedup key (kind, cargo, load, disch, account):
 *    the same stem re-heard UPDATES the row (heard_at, source message,
 *    laycan, qty); an older message arriving late never overwrites newer
 *    state. "account" is the counterparty the stem was heard from — the
 *    desk-side provider account is not recorded on messages, and the same
 *    stem from two counterparties is two distinct hearings.
 *  - load/disch columns are FK'd to ports(unlocode): extraction produces
 *    free TEXT, so the columns stay null and the text rides terms
 *    (the x36-writers convention), never a guessed code.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";

export const FRESH_ORDER_MAX_AGE_DAYS = 10;

/**
 * X42.9 — whether an order reaches us from a BROKER or from the cargo side
 * directly (charterer / cargo owner / operator). Resolution order per the
 * SOW: (1) the DB first — companies.role for the route sender's company;
 * (2) no DB mark → the X29 verdict when it lands (companies.role IS the X29
 * store), never a separate ad-hoc pass. Until then: unknown, stated not
 * guessed. The stated account's own type rides verbatim as source_role.
 */
export type OrderSourceType = "broker" | "direct" | "unknown";
export function sourceTypeForRole(role: string | null): OrderSourceType {
  switch (role) {
    case "charterer":
    case "trader":
    case "shipowner":
    case "operator":
      return "direct";
    case "owners_broker":
    case "cargo_broker":
    case "snp_broker":
    case "agent":
      return "broker";
    default:
      return "unknown"; // null and not_maritime alike — stated, never guessed
  }
}

export interface FreshOrderStats {
  fresh_orders_written: number;
  fresh_orders_refreshed: number;
  fresh_orders_skipped_stale: number;
}

export interface FreshOrderEvidence {
  id: string;
  tenant_id: string;
  fact_type: string;
  payload: Record<string, unknown>;
  observed_at: string;
  source_message_id: string | null;
}

/** The X42.1 dedup key: (kind, cargo, load, disch, account). */
export function freshOrderKey(ev: {
  fact_type: string;
  payload: Record<string, unknown>;
}, sender: string | null): string {
  const p = ev.payload ?? {};
  const cargo = `${String(p.subject ?? "").trim().toLowerCase().replace(/\s+/g, " ")}|${p.value ?? ""}`;
  const load = String(p.load_port ?? "").trim().toLowerCase();
  const disch = String(p.disch_port ?? "").trim().toLowerCase();
  const account = (sender ?? "").trim().toLowerCase();
  return createHash("sha256")
    .update(`${ev.fact_type}|${cargo}|${load}|${disch}|${account}`)
    .digest("hex").slice(0, 24);
}

/** Is this ISO date string a date (not a datetime)? cargo_orders.laycan_* are date columns. */
const asDate = (v: unknown): string | null => {
  if (typeof v !== "string" || !v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? v.slice(0, 10) : null;
};

export async function materializeFreshOrders(
  db: SupabaseClient,
  tenantId: string,
  evidence: FreshOrderEvidence[],
  senderByMessageId: Map<string, { sender: string | null; channel: string; received_at: string }>,
  stats: FreshOrderStats,
  opts: {
    now?: () => Date;
    /** X42.9: sender → companies.role via the tenant's book (the graph's own
     *  maps). Absent → source_type 'unknown' (stated, never guessed). */
    roleForSender?: (sender: string, channel: string) => string | null;
  } = {},
): Promise<void> {
  const now = opts.now ?? (() => new Date());
  const cutoff = now().getTime() - FRESH_ORDER_MAX_AGE_DAYS * 86_400_000;

  for (const ev of evidence) {
    if (ev.fact_type !== "cargo_order") continue;
    // X42.5 at write time — stale evidence maps the graph but never orders.
    if (Date.parse(ev.observed_at) <= cutoff) { stats.fresh_orders_skipped_stale++; continue; }

    const msg = ev.source_message_id ? senderByMessageId.get(ev.source_message_id) : undefined;
    const sender = msg?.sender ?? null;
    const p = ev.payload ?? {};
    const dedupKey = freshOrderKey(ev, sender);
    const heardAt = ev.observed_at; // the MESSAGE date (X31.1), never ingest time
    // X42.9 — the role join (DB first; the X29 verdict lives on companies.role)
    const sourceRole = sender && msg ? (opts.roleForSender?.(sender, msg.channel) ?? null) : null;
    const sourceType = sourceTypeForRole(sourceRole);

    // newest-wins: read the incumbent (the unique index in 0085 backs this
    // against races) — an older message never overwrites a newer hearing.
    const { data: incumbent, error: readErr } = await db
      .from("cargo_orders")
      .select("id, terms")
      .eq("tenant_id", tenantId)
      .eq("status", "heard")
      .eq("terms->>dedup_key", dedupKey)
      .maybeSingle();
    if (readErr) throw new Error(`fresh-order read: ${readErr.message}`);

    const terms = {
      dedup_key: dedupKey,
      kind: ev.fact_type,
      cargo: typeof p.subject === "string" ? p.subject.trim() : null,
      source: "desk_evidence",
      heard_at: heardAt,
      sender,
      source_message_id: ev.source_message_id,
      channel: msg?.channel ?? null,
      account: sender, // the counterparty the stem was heard from (X42.1 key)
      source_type: sourceType, // X42.9: broker | direct | unknown
      source_role: sourceRole, // the stated account's own type, verbatim
      comm_adcom_pct: typeof p.comm_adcom_pct === "number" ? p.comm_adcom_pct : null,
      comm_broker_pct: typeof p.comm_broker_pct === "number" ? p.comm_broker_pct : null,
      comm_total_pct: typeof p.comm_total_pct === "number" ? p.comm_total_pct : null,
      load_text: typeof p.load_port === "string" ? p.load_port.trim() : null,
      disch_text: typeof p.disch_port === "string" ? p.disch_port.trim() : null,
      indicated_rate: typeof p.indicated_rate === "number" ? p.indicated_rate : null,
      indicated_rate_unit: typeof p.indicated_rate_unit === "string" ? p.indicated_rate_unit : null,
    };
    const row = {
      tenant_id: tenantId,
      stem_qty: typeof p.value === "number" && (p.unit == null || /^(mt|mtons?|metric)/i.test(String(p.unit))) ? Math.round(p.value) : null,
      laycan_from: asDate(p.laycan_from),
      laycan_to: asDate(p.laycan_to),
      load_port: null, // FK to ports(unlocode) — free text rides terms, never a guessed code
      disch_port: null,
      terms,
      status: "heard",
    };

    if (incumbent) {
      const incHeard = String((incumbent.terms as Record<string, unknown>)?.heard_at ?? "");
      if (incHeard && incHeard >= heardAt) continue; // X42.1: older never overwrites newer
      const { error: upErr } = await db.from("cargo_orders").update(row).eq("id", incumbent.id as string);
      if (upErr) throw new Error(`fresh-order refresh: ${upErr.message}`);
      stats.fresh_orders_refreshed++;
    } else {
      const { error: insErr } = await db.from("cargo_orders").insert(row);
      if (insErr && insErr.code === "23505") continue; // lost the race — the winner's row stands
      if (insErr) throw new Error(`fresh-order insert: ${insErr.message}`);
      stats.fresh_orders_written++;
    }
  }
}
