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
import { deriveStemTolerance } from "@/lib/engine/matching/stem";
import { inferLaycanFromTerms } from "@/lib/engine/matching/laycan-inference";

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
  /** X42.7: vessel offers (a hull seeking cargo) refused — never minted as orders. */
  fresh_orders_skipped_offer: number;
  /** X42.32(c): every offer-skip NAMES its matched vessel-plane name — the
   *  ghost-alias investigation cost four queries because the gate said
   *  "skipped_offer" and named nothing. Capped; worker_runs carries it. */
  notes?: string[];
  /** 2026-08-09 wedge: rows that failed to write — counted and named, never
   *  a lane abort. One poison row cost two days of graphing; a fresh-order
   *  failure is LOUD (errors below ride worker_runs) and ALONE. */
  fresh_orders_failed?: number;
  errors?: string[];
}

export interface FreshOrderEvidence {
  id: string;
  tenant_id: string;
  fact_type: string;
  payload: Record<string, unknown>;
  observed_at: string;
  source_message_id: string | null;
}

/* ── X42.7: the vessel-offer guard ── */

/** MV-shaped subject prefixes (a vessel convention, not cargo). */
const VESSEL_PREFIX = /^(m\/v|mv|m\.v\.|m\/t|mt|m\.t\.|ss|s\/s|st)\s/i;

/**
 * X42.32(b): the offer-skip's trust floor for UNRESOLVED aliases. An
 * imo-null alias may drive the X35 resolution lane, but a low-confidence one
 * must not VETO an order (the "harmless bulk cargo" ghost did exactly that).
 * Registry-resolved aliases (imo set) and high-confidence ones still veto;
 * vessels.name always does.
 */
export const OFFER_SKIP_ALIAS_CONFIDENCE = 0.6;

/**
 * Which vessel-plane name does this cargo_order subject match, if any?
 * Vessel-shaped by prefix, or the normalized name is on the TRUSTED identity
 * plane (vessels.name, resolved aliases, confident aliases). Returns the
 * matched name (or the prefix) so the skip can NAME it — X42.32(c).
 */
export async function vesselOfferMatch(
  db: SupabaseClient,
  subject: string,
  cache?: Map<string, true>,
): Promise<string | null> {
  const s = subject.trim();
  const prefix = VESSEL_PREFIX.exec(s);
  if (prefix) return `prefix:${prefix[1].toLowerCase()}`;
  const names = cache ?? (await loadVesselNameSet(db));
  const norm = s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return names.has(norm) ? norm : null;
}

/**
 * Is this cargo_order subject actually a VESSEL seeking cargo? Vessel-shaped
 * by prefix, or the normalized name is on the trusted identity plane.
 */
export async function isVesselOfferSubject(
  db: SupabaseClient,
  subject: string,
  cache?: Map<string, true>,
): Promise<boolean> {
  return (await vesselOfferMatch(db, subject, cache)) != null;
}

/** The normalized-name set of every hull the TRUSTED identity plane knows
 *  (X42.32(b): unresolved aliases only above the confidence floor). */
export async function loadVesselNameSet(db: SupabaseClient): Promise<Map<string, true>> {
  const names = new Map<string, true>();
  const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const [{ data: vs, error: vErr }, { data: al, error: aErr }] = await Promise.all([
    db.from("vessels").select("name").limit(5000),
    db.from("vessel_aliases").select("alias, imo, confidence").limit(5000),
  ]);
  if (vErr) throw new Error(`vessel-name set (vessels): ${vErr.message}`);
  if (aErr) throw new Error(`vessel-name set (aliases): ${aErr.message}`);
  for (const v of vs ?? []) { const n = norm(v.name); if (n) names.set(n, true); }
  for (const a of al ?? []) {
    // X42.32(b): imo-null below the floor may drive resolution, never veto an order
    if (a.imo == null && !((a.confidence as number | null) != null && (a.confidence as number) >= OFFER_SKIP_ALIAS_CONFIDENCE)) continue;
    const n = norm(a.alias); if (n) names.set(n, true);
  }
  return names;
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

/** ISO date/datetime → "YYYY-MM-DD", everything else → null. cargo_orders.laycan_*
 *  are DATE columns, and this gate is ISO-SHAPED ONLY by hard lesson: the old
 *  Date.parse() check accepted "05 September" (V8 parses it) and the slice(0,10)
 *  returned "05 Septemb" — an invalid date literal that wedged graph-update for
 *  two days (2026-08-06..09; earlier victims "22 August", "08-10"). Non-ISO text
 *  must FALL THROUGH to the broker-format parser below, which reads it correctly. */
const asDate = (v: unknown): string | null => {
  if (typeof v !== "string" || !v) return null;
  const m = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]|\s*$)/.exec(v);
  if (!m) return null;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  // real calendar dates only — "2026-02-29"/"2026-13-01" are the same crash class
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
};

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

/**
 * X42.7 — the broker laycan formats, parsed DETERMINISTICALLY (no LLM in
 * date math, the doctrine): ISO first ("2026-08-10"), then "8 AUG [2026]" /
 * "8-11 AUG [2026]" day-ranges. A bare month/day completes against the
 * MESSAGE date: the laycan is future-looking, so a month already past rolls
 * to next year — never a guessed year from a model, a rule you can read.
 * Returns ISO "YYYY-MM-DD" or null.
 */
export function parseLaycanDate(v: unknown, messageDate: string): string | null {
  const iso = asDate(v);
  if (iso) return iso;
  if (typeof v !== "string" || !v.trim()) return null;
  const m = /(\d{1,2})(?:\s*[-–]\s*(\d{1,2}))?\s*([A-Za-z]{3,})\.?(?:\s*,?\s*(\d{4}))?/.exec(v.trim());
  if (!m) return null;
  const month = MONTHS[m[3].slice(0, 3).toLowerCase()];
  if (!month) return null;
  const day = Number(m[2] ?? m[1]); // a range takes its LAST date
  if (day < 1 || day > 31) return null;
  const baseYear = Number(m[4]) || null;
  let year = baseYear ?? new Date(messageDate).getUTCFullYear();
  if (!baseYear) {
    // bare month/day: future-looking from the message date — a month already
    // past rolls forward a year (heard in March, laycan "5-9 JAN" → next Jan)
    const msgMonth = new Date(messageDate).getUTCMonth() + 1;
    if (month < msgMonth || (month === msgMonth && day < new Date(messageDate).getUTCDate())) year += 1;
  }
  // "31 SEP"/"30 FEB" mean month-end, and an invalid literal must never reach
  // the date column (the "05 Septemb" wedge class) — clamp to the real last day
  const monthEnd = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, "0")}-${String(Math.min(day, monthEnd)).padStart(2, "0")}`;
}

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
  // X42.7's vessel-name plane, loaded lazily on the first cargo_order fact.
  let vesselNames: Map<string, true> | null = null;
  const names = async () => (vesselNames ??= await loadVesselNameSet(db));

  const materializeOne = async (ev: FreshOrderEvidence): Promise<void> => {
    // X42.7: order-vs-offer discrimination. "ANTARI vessel deadweight" rows
    // are a hull SEEKING cargo — a tonnage offer, never an order (the desk's
    // own verify pass caught 30 of these). The rule rides the identity layer:
    // the subject is vessel-shaped (an MV/M.T./SS prefix) or names a vessel
    // the registry/alias plane already knows.
    {
      const subj = typeof ev.payload?.subject === "string" ? ev.payload.subject : null;
      const matched = subj ? await vesselOfferMatch(db, subj, await names()) : null;
      if (subj && matched) {
        stats.fresh_orders_skipped_offer++;
        // X42.32(c): the skip NAMES its match — the next investigation reads
        // the reason off the run, never four queries into the identity plane
        const notes = (stats.notes ??= []);
        if (notes.length < 25) notes.push(`offer-skip: "${subj.slice(0, 80)}" matched vessel-plane "${matched}"`);
        return;
      }
    }

    const msg = ev.source_message_id ? senderByMessageId.get(ev.source_message_id) : undefined;
    const sender = msg?.sender ?? null;
    const p = ev.payload ?? {};
    const dedupKey = freshOrderKey(ev, sender);
    const heardAt = ev.observed_at; // the MESSAGE date (X31.1), never ingest time
    // X42.9 — the role join (DB first; the X29 verdict lives on companies.role)
    const sourceRole = sender && msg ? (opts.roleForSender?.(sender, msg.channel) ?? null) : null;
    const sourceType = sourceTypeForRole(sourceRole);

    // X42.33(a): THE TOLERANCE PRODUCER. An explicit tolerance_pct wins; a
    // ranged stem (qty_max > value) converts to midpoint stem + tolerance;
    // option_direction and a stated SF populate COLUMNS — the terms jsonb
    // keeps the verbatim, the columns carry the arithmetic (the band's
    // tolerance branch never fired because no writer populated it).
    const qtyMin = typeof p.value === "number" && (p.unit == null || /^(mt|mtons?|metric)/i.test(String(p.unit))) ? p.value : null;
    const qtyMax = typeof p.qty_max === "number" && p.qty_max > 0 ? p.qty_max : null;
    const range = qtyMin != null && qtyMax != null && qtyMax > qtyMin ? deriveStemTolerance(qtyMin, qtyMax) : null;
    const tolPct = typeof p.tolerance_pct === "number" && p.tolerance_pct > 0 && p.tolerance_pct <= 50 ? p.tolerance_pct : null;
    const tolerance = tolPct != null ? tolPct / 100 : range?.tolerance ?? null;
    const optionDirection = p.option_direction === "owners" || p.option_direction === "charterers" ? p.option_direction : null;
    const sfStated = typeof p.sf_cft === "number" && p.sf_cft > 0 ? p.sf_cft : null;
    const stemNote = tolPct != null
      ? `stated tolerance ${tolPct}% ${optionDirection ?? "direction unconfirmed"} → tolerance column ${(tolPct / 100).toFixed(4)} (X42.33a)`
      : range?.note ?? null;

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

    // X42.33(o): a laycan the parser can't read ("SPOT", "ppt", "early SEP")
    // → the doctrine inference, LABELLED on terms — never silently null,
    // never looking stated
    let laycanFrom = parseLaycanDate(p.laycan_from, heardAt);
    let laycanTo = parseLaycanDate(p.laycan_to, heardAt);
    let laycanInferred: { rule: string; from: string; to: string } | null = null;
    if (laycanFrom == null && laycanTo == null) {
      const laycanText = [p.laycan_from, p.laycan_to, p.subject].filter((x): x is string => typeof x === "string" && !!x).join(" ");
      const inf = await inferLaycanFromTerms(db, laycanText, new Date(heardAt));
      if (inf) {
        laycanFrom = inf.from;
        laycanTo = inf.to;
        laycanInferred = { rule: inf.rule, from: inf.from, to: inf.to };
      }
    }

    // Belt over BOTH parsers (the "05 Septemb" wedge class): laycan_* are DATE
    // columns — anything non-ISO at this point becomes null + a named label on
    // terms (X42.33(o): never silently null), never an insert error.
    const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
    const laycanParseFailed: string[] = [];
    if (laycanFrom != null && !ISO_DATE.test(laycanFrom)) {
      laycanParseFailed.push(`from:"${String(p.laycan_from ?? "").slice(0, 40)}"→"${laycanFrom}"`);
      laycanFrom = null;
    }
    if (laycanTo != null && !ISO_DATE.test(laycanTo)) {
      laycanParseFailed.push(`to:"${String(p.laycan_to ?? "").slice(0, 40)}"→"${laycanTo}"`);
      laycanTo = null;
    }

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
      qty_max: typeof p.qty_max === "number" ? p.qty_max : null, // X42.7: the range's upper bound
      gear_required: typeof p.gear_required === "boolean" ? p.gear_required : null,
      load_text: typeof p.load_port === "string" ? p.load_port.trim() : null,
      disch_text: typeof p.disch_port === "string" ? p.disch_port.trim() : null,
      indicated_rate: typeof p.indicated_rate === "number" ? p.indicated_rate : null,
      indicated_rate_unit: typeof p.indicated_rate_unit === "string" ? p.indicated_rate_unit : null,
      stem_note: stemNote, // X42.33(a): the range→stem+tolerance conversion, named
      laycan_inferred: laycanInferred, // X42.33(o): the inference's rule, never silent
      laycan_parse_failed: laycanParseFailed.length ? laycanParseFailed.join(" ") : null, // the belt, named
      // The VERBATIM laycan text always rides the row (Artem, 2026-08-09): a
      // term neither parser nor doctrine reads today ("first half Oct subject
      // stem") stays actionable — a later LLM pass (or a doctrine addition)
      // reprocesses from HERE, not from a two-join dig through evidence.
      laycan_text_from: typeof p.laycan_from === "string" && p.laycan_from.trim() ? p.laycan_from.trim() : null,
      laycan_text_to: typeof p.laycan_to === "string" && p.laycan_to.trim() ? p.laycan_to.trim() : null,
      // Artem 2026-08-09: the order row holds the ORDER'S OWN WORDS — the
      // full message text (capped at the extractor) rides terms, so the desk
      // and any later LLM re-read work from the row, not a two-join dig.
      source_text: typeof p.source_text === "string" && p.source_text.trim() ? p.source_text : null,
      // …and the two clocks are named apart: heard_at above is the MESSAGE
      // date (X42.1, the truth date); materialized_at is when THIS lane
      // resolved it into an order row.
      materialized_at: now().toISOString(),
    };
    const row = {
      tenant_id: tenantId,
      // X42.33(a): a ranged stem registers as its MIDPOINT + tolerance column
      stem_qty: range ? range.stem : qtyMin != null ? Math.round(qtyMin) : null,
      tolerance,                    // X42.33(a): the producer the band always lacked
      option_direction: optionDirection,
      sf: sfStated,                 // X42.33(m)(i): stated SF, verbatim (cft convention)
      laycan_from: laycanFrom,
      laycan_to: laycanTo,
      load_port: null, // FK to ports(unlocode) — free text rides terms, never a guessed code
      disch_port: null,
      terms,
      status: "heard",
    };

    if (incumbent) {
      const incHeard = String((incumbent.terms as Record<string, unknown>)?.heard_at ?? "");
      if (incHeard && incHeard >= heardAt) return; // X42.1: older never overwrites newer
      const { error: upErr } = await db.from("cargo_orders").update(row).eq("id", incumbent.id as string);
      if (upErr) throw new Error(`fresh-order refresh: ${upErr.message}`);
      stats.fresh_orders_refreshed++;
    } else {
      const { error: insErr } = await db.from("cargo_orders").insert(row);
      if (insErr && insErr.code === "23505") return; // lost the race — the winner's row stands
      if (insErr) throw new Error(`fresh-order insert: ${insErr.message}`);
      stats.fresh_orders_written++;
    }
  };

  for (const ev of evidence) {
    if (ev.fact_type !== "cargo_order") continue;
    // X42.5 at write time — stale evidence maps the graph but never orders.
    if (Date.parse(ev.observed_at) <= cutoff) { stats.fresh_orders_skipped_stale++; continue; }
    // 2026-08-09 wedge: one poison row ("05 Septemb" into a date column)
    // aborted the whole batch — and with it the graph pass and its cursor —
    // on every run for two days. A row now fails ALONE and LOUDLY: counted,
    // named on the run, skipped; the rest of the batch lands.
    try {
      await materializeOne(ev);
    } catch (e) {
      stats.fresh_orders_failed = (stats.fresh_orders_failed ?? 0) + 1;
      const errs = (stats.errors ??= []);
      if (errs.length < 25) errs.push(`fresh-order ${ev.id}: ${(e as Error).message.slice(0, 200)}`);
    }
  }
}
