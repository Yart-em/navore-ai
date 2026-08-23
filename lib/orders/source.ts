/**
 * X53 — the click-through: one order → the WHOLE original text it was
 * decoded from. The chain the extraction already records, walked on demand
 * (click), never in bulk (X53.2 — R2 reads stay off the list path):
 *
 *   cargo_orders → producing evidence row(s) (source_message_id)
 *                → messages → raw_ref → the R2 verbatim.
 *
 * Provenance is always NAMED, never blank (X53.1): an order the desk keyed by
 * hand (MCP register_order / desk chat — terms.source "mcp_desk") says
 * "desk-entered" and shows the free-text input instead of a message.
 *
 * Scope: the order read is RLS tenant-scoped, and a `private` order answers
 * only to its own desk — another desk gets NOT FOUND (absent, not redacted;
 * the feed never shows it, so the panel must not either).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { getRawObject } from "@/lib/r2";
import { extractText } from "@/lib/pipeline/extract";
import { freshnessVerdict, orderProvenance, type CargoOrderRow } from "@/lib/orders/feed";

/** The evidence row the extraction wrote — "the machine's reading", labelled
 *  as such wherever it renders. */
export interface OrderSourceEvidence {
  id: string;
  observed_at: string | null;
  extractor_version: string | null;
  model_id: string | null;
  payload: Record<string, unknown>;
}

export interface OrderSource {
  order_id: string;
  /** inbox = decoded from a message; desk_entered = keyed by hand;
   *  unknown = the row records neither — stated, never blank. */
  provenance: "inbox" | "desk_entered" | "unknown";
  order: {
    status: string;
    heard_at: string | null;
    cargo: string | null;
    stem_qty: number | null;
    laycan_from: string | null;
    laycan_to: string | null;
    verdict: "valid" | "stale";
    stale_reason: string | null;
  };
  /** The decoded fields, per producing evidence row (newest first). */
  evidence: OrderSourceEvidence[];
  /** The carrying message: sender + channel + received_at (X53.1). */
  message: { id: string; channel: string | null; sender: string | null; received_at: string | null } | null;
  /** The VERBATIM source text from the R2 raw. */
  source_text: string | null;
  /** Why source_text is empty, or what it actually is (the capped on-row copy)
   *  — a named gap, never a silent blank. */
  source_text_note: string | null;
  /** desk-entered only: the free text the desk keyed. */
  input_text: string | null;
}

export type OrderSourceResult =
  | { ok: true; source: OrderSource }
  | { ok: false; status: number; error: string };

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

export async function loadOrderSource(
  db: SupabaseClient,
  opts: {
    orderId: string;
    deskId: string | null;
    /** R2 verbatim reader — injected in tests; the real one in the route. */
    getRaw?: (ref: string) => Promise<unknown>;
    now?: Date;
  },
): Promise<OrderSourceResult> {
  const getRaw = opts.getRaw ?? getRawObject;

  const { data: orderData, error: oErr } = await db
    .from("cargo_orders")
    .select("id, status, private, desk_id, heard_at, stem_qty, tolerance, option_direction, sf, laycan_from, laycan_to, load_port, disch_port, terms")
    .eq("id", opts.orderId)
    .maybeSingle();
  if (oErr) throw new Error(`order-source order read: ${oErr.message}`);
  const order = (orderData as unknown as CargoOrderRow | null) ?? null;
  // Absent, not redacted: a cross-desk private row answers EXACTLY like a row
  // that does not exist — the 404 wording is the same either way (X53.4).
  if (!order) return { ok: false, status: 404, error: "order not found" };
  if (order.private === true && order.desk_id !== opts.deskId) {
    return { ok: false, status: 404, error: "order not found" };
  }

  const t = order.terms ?? {};
  const prov = orderProvenance(order.terms);
  const v = freshnessVerdict(order.laycan_to, opts.now ?? new Date());
  const base: OrderSource = {
    order_id: order.id,
    provenance: prov === "unknown" ? "unknown" : "inbox",
    order: {
      status: order.status,
      heard_at: order.heard_at,
      cargo: str(t.cargo),
      stem_qty: order.stem_qty,
      laycan_from: order.laycan_from,
      laycan_to: order.laycan_to,
      verdict: v.verdict,
      stale_reason: v.stale_reason,
    },
    evidence: [],
    message: null,
    source_text: null,
    source_text_note: null,
    input_text: null,
  };

  const messageId = str(t.source_message_id);
  if (prov === "desk_entered") {
    // Hand-entered (register_order / desk chat): the panel says so and shows
    // the free-text input — provenance named, never blank (X53.1).
    base.provenance = "desk_entered";
    base.input_text = str(t.raw) ?? str(t.source_text);
    if (!base.input_text) {
      base.source_text_note = "desk-entered, but no input text was recorded on the row";
    }
    return { ok: true, source: base };
  }
  if (!messageId) {
    base.source_text_note = prov === "unknown"
      ? "the row records no provenance — no source message linked, no desk input text stored"
      : "the producing message is not linked on the row (no source_message_id)";
    return { ok: true, source: base };
  }

  // The producing evidence row(s): the graph-update lane stamps the dedup key
  // on the order; the evidence row carries source_message_id (X53.1). One
  // message can decode to several orders, so this is a LIST, newest first.
  const { data: evData, error: eErr } = await db
    .from("evidence")
    .select("id, fact_type, payload, observed_at, extractor_version, model_id")
    .eq("fact_type", "cargo_order")
    .eq("source_message_id", messageId)
    .order("observed_at", { ascending: false })
    .limit(5);
  if (eErr) throw new Error(`order-source evidence read: ${eErr.message}`);
  base.evidence = ((evData ?? []) as Record<string, unknown>[]).map((e) => ({
    id: String(e.id),
    observed_at: str(e.observed_at),
    extractor_version: str(e.extractor_version),
    model_id: str(e.model_id),
    payload: (e.payload as Record<string, unknown>) ?? {},
  }));

  const { data: msgData, error: mErr } = await db
    .from("messages")
    .select("id, channel, sender, received_at, direction, raw_ref")
    .eq("id", messageId)
    .maybeSingle();
  if (mErr) throw new Error(`order-source message read: ${mErr.message}`);
  const msg = (msgData as Record<string, unknown> | null) ?? null;
  if (!msg) {
    base.source_text_note = `the producing message (${messageId}) is not in this tenant's ledger`;
    return { ok: true, source: base };
  }
  base.message = {
    id: String(msg.id),
    channel: str(msg.channel),
    sender: str(msg.sender),
    received_at: str(msg.received_at),
  };

  const rawRef = str(msg.raw_ref);
  if (!rawRef) {
    base.source_text_note = "the message carries no raw_ref — the verbatim was never stored";
    return { ok: true, source: base };
  }
  try {
    const raw = await getRaw(rawRef);
    base.source_text = extractText(raw);
  } catch (e) {
    // The order row holds the order's own words (capped at the extractor) —
    // shown LABELLED as the on-row copy when the verbatim cannot be read.
    const capped = str(t.source_text);
    base.source_text = capped;
    base.source_text_note = capped
      ? `the R2 verbatim could not be read (${(e as Error).message.slice(0, 160)}); this is the order row's capped copy of the source text`
      : `the R2 verbatim could not be read: ${(e as Error).message.slice(0, 160)}`;
  }
  return { ok: true, source: base };
}
