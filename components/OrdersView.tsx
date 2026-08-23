"use client";

import { useCallback, useEffect, useState } from "react";
import { Icon } from "./Icon";
import { Age, Empty, ErrorBanner, WrongTap } from "./Primitives";
import { api, ApiError } from "@/lib/ui/client";
import { channelLabel, fmtNum, freshnessStep } from "@/lib/ui/format";

/**
 * X53 — the orders feed: "what cargo has the inbox brought us?" without a
 * chat turn. Every heard/active order on the desk's ledger, newest first,
 * and on click the WHOLE original text it was decoded from.
 *
 * The read-path rules the SOW paid for, visible in the render:
 *  - stale orders are SHOWN greyed with their verdict, never filtered
 *    (the feed is the record of what arrived; the boards gate validity);
 *  - the window is stated ("showing the last N; older on scroll") — keyset
 *    pages, no OFFSET, no silent 1,000-row cap;
 *  - a row with no laycan says "laycan: not stated", never a guess (X53.3);
 *  - the source panel names its provenance always: decoded-from-message, or
 *    "desk-entered" with the free-text input.
 */

export interface OrderFeedRow {
  id: string;
  status: string;
  heard_at: string | null;
  private: boolean;
  cargo: string | null;
  stem_qty: number | null;
  tolerance: number | null;
  option_direction: string | null;
  sf: number | null;
  laycan_from: string | null;
  laycan_to: string | null;
  laycan_text: string | null;
  laycan_inferred: string | null;
  load_code: string | null;
  load_name: string | null;
  load_text: string | null;
  disch_code: string | null;
  disch_name: string | null;
  disch_text: string | null;
  channel: string | null;
  sender: string | null;
  source_type: string | null;
  provenance: "inbox" | "desk_entered" | "unknown";
  verdict: "valid" | "stale";
  valid_until: string | null;
  stale_reason: string | null;
}

export interface OrdersFeedResponse {
  grain_note?: string;
  count: number;
  limit: number;
  next_cursor: string | null;
  rows: OrderFeedRow[];
}

interface OrderSourceResponse {
  order_id: string;
  provenance: "inbox" | "desk_entered" | "unknown";
  order: {
    status: string; heard_at: string | null; cargo: string | null; stem_qty: number | null;
    laycan_from: string | null; laycan_to: string | null; verdict: "valid" | "stale"; stale_reason: string | null;
  };
  evidence: { id: string; observed_at: string | null; extractor_version: string | null; model_id: string | null; payload: Record<string, unknown> }[];
  message: { id: string; channel: string | null; sender: string | null; received_at: string | null } | null;
  source_text: string | null;
  source_text_note: string | null;
  input_text: string | null;
}

/** The row's headline: cargo + stem, with tolerance/option direction where
 *  the writer produced them (X53.1). */
function stemLabel(r: OrderFeedRow): string {
  const qty = r.stem_qty != null ? `${fmtNum(r.stem_qty)} MT` : null;
  const tol = r.tolerance != null ? ` ±${Math.round(r.tolerance * 1000) / 10}%` : "";
  const dir = r.option_direction === "owners" ? " MOLOO" : r.option_direction === "charterers" ? " MOLCHOPT" : "";
  return [qty ? `${qty}${tol}${dir}` : null].filter(Boolean).join("") ?? "";
}

function portLabel(name: string | null, text: string | null): string | null {
  return name ?? text ?? null;
}

function laycanLabel(r: OrderFeedRow): string {
  if (r.laycan_from || r.laycan_to) {
    const a = r.laycan_from ?? "?";
    const b = r.laycan_to ?? "?";
    return a === b ? a : `${a} → ${b}`;
  }
  return "not stated";
}

export function OrdersView({ onFlag, initial }: { onFlag: (s: string) => void; initial?: OrdersFeedResponse }) {
  const [data, setData] = useState<OrdersFeedResponse | null>(initial ?? null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(!initial);
  const [rows, setRows] = useState<OrderFeedRow[]>(initial?.rows ?? []);
  const [nextCursor, setNextCursor] = useState<string | null>(initial?.next_cursor ?? null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    if (initial) return;   // caller supplied data (SSR/QA) — do not refetch
    let live = true;
    void (async () => {
      try {
        const r = await api<OrdersFeedResponse>("/api/data/orders-feed");
        if (!live) return;
        setData(r);
        setRows(r.rows ?? []);
        setNextCursor(r.next_cursor ?? null);
      } catch (e) {
        if (live) setErr(e instanceof ApiError ? `${e.status} — ${e.message}` : String(e));
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => { live = false; };
  }, [initial]);

  const loadOlder = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const r = await api<OrdersFeedResponse>(`/api/data/orders-feed?cursor=${encodeURIComponent(nextCursor)}`);
      // Keyset, not append-and-pray: the cursor guarantees no overlap, and a
      // duplicate id here would mean the server clause regressed — say so.
      setRows((prev) => {
        const seen = new Set(prev.map((r) => r.id));
        const fresh = (r.rows ?? []).filter((row) => !seen.has(row.id));
        if (fresh.length !== (r.rows ?? []).length) {
          setErr("older page overlapped rows already shown — the feed's cursor regressed; refetch before trusting this list");
        }
        return [...prev, ...fresh];
      });
      setNextCursor(r.next_cursor ?? null);
    } catch (e) {
      setErr(e instanceof ApiError ? `${e.status} — ${e.message}` : String(e));
    } finally {
      setLoadingMore(false);
    }
  }, [nextCursor, loadingMore]);

  return (
    <>
      <div className="topbar">
        <span className="eyebrow">Orders</span>
        <span className="spacer" />
        {data ? <span className="chip">{fmtNum(rows.length)} shown</span> : null}
        {data ? <span className="note" style={{ fontSize: 11 }}>{`showing the last ${rows.length}${nextCursor ? "; older on scroll" : ""}`}</span> : null}
      </div>

      {err ? <ErrorBanner error={err} /> : null}

      <div className="scrollarea">
        <div className="pad">
          <h1>Orders <em>heard</em></h1>
          <p className="sub">
            Every order the inbox brought the desk, newest first. Stale rows stay on the record,
            greyed, with their verdict — a position past its window is history, not a live stem.
            Click any row for the verbatim text it was decoded from.
          </p>

          {loading ? (
            <div className="empty" role="status" aria-live="polite">Loading…</div>
          ) : rows.length === 0 ? (
            <Empty title="No orders heard yet">
              Orders land here as the extraction decodes them from incoming mail and WhatsApp —
              one extract cycle after the message arrives. A desk-entered order (register_order)
              appears here too, marked as such.
            </Empty>
          ) : (
            <>
              {selected ? (
                <SourcePanel orderId={selected} onClose={() => setSelected(null)} />
              ) : null}

              <div className="card">
                <div className="card-t">
                  <Icon name="brief" /> Heard orders
                  <span className="r">{data?.grain_note ?? "heard + active, newest first"}</span>
                </div>
                {rows.map((r) => (
                  <OrderRow key={r.id} row={r} onOpen={() => setSelected(r.id)} onFlag={onFlag} />
                ))}
                {nextCursor ? (
                  <div style={{ padding: "10px 12px" }}>
                    <button className="btn ghost" onClick={() => void loadOlder()} disabled={loadingMore}>
                      {loadingMore ? "Loading…" : "Older orders"}
                    </button>
                  </div>
                ) : null}
              </div>

              <p className="note" style={{ marginTop: 12 }}>
                <b>Verdict</b> is computed when the page is read, never stored: a stated laycan end
                holds for 3 days past its window (X42.3/4), then the row reads stale. Nothing here
                is filtered by freshness — the boards gate validity, the feed records what arrived.
              </p>
            </>
          )}
        </div>
      </div>
    </>
  );
}

function OrderRow({ row: r, onOpen, onFlag }: { row: OrderFeedRow; onOpen: () => void; onFlag: (s: string) => void }) {
  const stale = r.verdict === "stale";
  const step = freshnessStep(r.heard_at);
  const load = portLabel(r.load_name, r.load_text);
  const disch = portLabel(r.disch_name, r.disch_text);
  const subject = `order ${r.cargo ?? "?"} ${load ?? "?"} → ${disch ?? "?"}`;
  return (
    <div
      className="msg-row"
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(); } }}
      style={{ cursor: "pointer", gridTemplateColumns: "minmax(0, 1fr) auto" }}
      title={stale ? (r.stale_reason ?? "stale") : "click for the source text this was decoded from"}
    >
      <span className="body" style={{ whiteSpace: "normal", color: stale ? "var(--ink-meta)" : undefined }}>
        <span className={stale ? "fresh-5" : `fresh-${step}`} style={{ fontSize: 14 }}>
          {r.cargo ?? "cargo not stated"}
          {stemLabel(r) ? ` · ${stemLabel(r)}` : ""}
        </span>
        <span style={{ display: "block", fontSize: 12.5, color: stale ? "var(--ink-meta)" : "var(--fog)", marginTop: 2 }}>
          {load ?? "load not stated"} → {disch ?? "discharge not stated"}
          {" · laycan: "}{laycanLabel(r)}
          {r.laycan_inferred ? (
            <span className="chip" style={{ marginLeft: 6 }} title={`window inferred by rule: ${r.laycan_inferred} — labelled, never silent`}>
              inferred
            </span>
          ) : null}
        </span>
        <span style={{ display: "inline-flex", gap: 4, marginTop: 4, flexWrap: "wrap" }}>
          {stale ? (
            <span className="chip" title={r.stale_reason ?? "past its validity window"}>stale</span>
          ) : (
            <span className="chip good" title={r.valid_until ? `valid until ${r.valid_until.slice(0, 10)}` : "no stated window end — never expires"}>valid</span>
          )}
          {r.private ? (
            <span className="chip copper" title="P&C: private to your desk — never leaves it">
              <Icon name="shield" /> private
            </span>
          ) : null}
          {r.source_type && r.source_type !== "unknown" ? (
            <span className="chip" title="who brought the stem (X42.9)">{r.source_type}</span>
          ) : null}
          {r.provenance === "desk_entered" ? (
            <span className="chip" title="keyed by the desk, not decoded from a message">desk-entered</span>
          ) : null}
          {r.sender ? <span className="chip" title={r.channel ? channelLabel(r.channel) : undefined}>{r.sender}</span> : null}
        </span>
      </span>
      <span className="when" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
        <Age iso={r.heard_at} />
        <WrongTap subject={subject} onFlag={onFlag} />
      </span>
    </div>
  );
}

/**
 * The click-through (X53.1): the decoded fields (the machine's reading,
 * labelled), sender + channel + received_at, and the VERBATIM source text —
 * fetched on click, never in bulk. A hand-entered order says so and shows
 * its input text.
 */
function SourcePanel({ orderId, onClose }: { orderId: string; onClose: () => void }) {
  const [src, setSrc] = useState<OrderSourceResponse | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const r = await api<OrderSourceResponse>(`/api/data/order-source?order_id=${encodeURIComponent(orderId)}`);
        if (live) setSrc(r);
      } catch (e) {
        if (live) setErr(e instanceof ApiError ? `${e.status} — ${e.message}` : String(e));
      }
    })();
    return () => { live = false; };
  }, [orderId]);

  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="card-t">
        <Icon name="doc" /> Source
        <span className="r">
          {src?.provenance === "desk_entered" ? "desk-entered" : src?.provenance === "unknown" ? "provenance not recorded" : "decoded from the inbox"}
          <button className="btn quiet" style={{ marginLeft: 10, fontSize: 11 }} onClick={onClose}>close</button>
        </span>
      </div>
      <div style={{ padding: "4px 14px 14px" }}>
        {err ? <ErrorBanner error={err} /> : null}
        {!src && !err ? <div className="empty" role="status">Reading the source…</div> : null}
        {src ? (
          <>
            {src.provenance === "desk_entered" ? (
              <>
                <p className="note">
                  This order was <b>keyed by the desk</b> (register_order / desk chat), not decoded
                  from a message. The input text, verbatim:
                </p>
                <p className="turn-ai" style={{ fontSize: 13.5, background: "var(--carbon)", border: "1px solid var(--graphite)", borderRadius: 10, padding: "10px 12px" }}>
                  {src.input_text ?? <i style={{ color: "var(--ink-meta)" }}>{src.source_text_note ?? "no input text recorded"}</i>}
                </p>
              </>
            ) : (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: 14 }}>
                <div>
                  <div className="eyebrow" style={{ marginBottom: 6 }}>The machine's reading</div>
                  {src.message ? (
                    <p className="note" style={{ marginBottom: 8 }}>
                      from <b>{src.message.sender ?? "unknown sender"}</b>
                      {src.message.channel ? ` · ${channelLabel(src.message.channel)}` : ""}
                      {src.message.received_at ? <> · <Age iso={src.message.received_at} /></> : null}
                    </p>
                  ) : (
                    <p className="note" style={{ marginBottom: 8 }}>{src.source_text_note ?? "the producing message is not on the ledger"}</p>
                  )}
                  {src.evidence.length === 0 ? (
                    <p className="note">No evidence payload found for this message on the ledger.</p>
                  ) : (
                    <table className="tbl">
                      <tbody>
                        {src.evidence.map((e) => (
                          <EvidenceRows key={e.id} ev={e} />
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
                <div>
                  <div className="eyebrow" style={{ marginBottom: 6 }}>The original text, verbatim</div>
                  {src.source_text ? (
                    <p className="turn-ai" style={{ fontSize: 13.5, background: "var(--carbon)", border: "1px solid var(--graphite)", borderRadius: 10, padding: "10px 12px", maxHeight: 320, overflowY: "auto" }}>
                      {src.source_text}
                    </p>
                  ) : null}
                  {src.source_text_note ? <p className="note" style={{ marginTop: 6 }}>{src.source_text_note}</p> : null}
                </div>
              </div>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
}

/** The evidence payload as labelled key rows — decoded by the extractor, and
 *  the row says which extractor and model did the reading. */
function EvidenceRows({ ev }: { ev: OrderSourceResponse["evidence"][number] }) {
  const p = ev.payload ?? {};
  const show = (k: string) => (p[k] == null || p[k] === "" ? null : String(p[k]));
  const rows: [string, string][] = [
    ["cargo", show("subject")],
    ["qty", show("value") != null ? `${show("value")} ${show("unit") ?? ""}`.trim() : null],
    ["load", show("load_port")],
    ["discharge", show("disch_port")],
    ["laycan", show("laycan_from") || show("laycan_to") ? `${show("laycan_from") ?? "?"} → ${show("laycan_to") ?? "?"}` : null],
    ["tolerance", show("tolerance_pct") != null ? `${show("tolerance_pct")}%${show("option_direction") ? ` ${show("option_direction")}` : ""}` : null],
    ["rate", show("indicated_rate") != null ? `${show("indicated_rate")} ${show("indicated_rate_unit") ?? ""}`.trim() : null],
  ].filter((r): r is [string, string] => r[1] != null);
  return (
    <>
      {rows.map(([k, v]) => (
        <tr key={`${ev.id}-${k}`}>
          <td style={{ color: "var(--ink-meta)", width: 90 }}>{k}</td>
          <td>{v}</td>
        </tr>
      ))}
      <tr key={`${ev.id}-meta`}>
        <td style={{ color: "var(--ink-meta)" }}>read by</td>
        <td style={{ color: "var(--ink-meta)", fontSize: 11 }}>
          {[ev.extractor_version, ev.model_id].filter(Boolean).join(" · ") || "extractor not recorded"}
        </td>
      </tr>
    </>
  );
}
