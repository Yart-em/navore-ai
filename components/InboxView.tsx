"use client";

import { useEffect, useState } from "react";
import { Icon, type IconName } from "./Icon";
import { Age, Empty, ErrorBanner } from "./Primitives";
import { api, ApiError } from "@/lib/ui/client";
import { channelLabel, threadTitle, type CommsThread } from "@/lib/ui/format";
import { TAXONOMY_LABELS } from "@/lib/ui/format";

/**
 * Unified Inbox (SOW F12): one row per vessel/negotiation with email + WhatsApp
 * (+ Telegram) merged, channel-tagged, unread badged; an Unassigned lane with
 * one-tap taxonomy labels that feed the golden sets.
 *
 * Grouping is the API's (`lib/inbox/unified.ts` via /api/data/inbox) — this
 * view never re-groups, so the screen and the ledger cannot disagree.
 */

const CHANNEL_ICON: Record<string, IconName> = { email: "mail", whatsapp: "wa", telegram: "send" };

interface InboxResponse { grain_note?: string; threads: CommsThread[]; unassigned: CommsThread[] }

/**
 * Read markers do not exist yet (the API stamps read_at: null on every row), so
 * `unread` is currently a count of INBOUND messages, not of unread ones.
 * Labelling it "new" would invent a fact the ledger does not hold.
 */
const INBOUND_NOT_UNREAD = true;

export function InboxView({ onFlag, initial }: { onFlag: (s: string) => void; initial?: InboxResponse }) {
  const [data, setData] = useState<InboxResponse | null>(initial ?? null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(!initial);

  useEffect(() => {
    if (initial) return;   // caller supplied data (SSR/QA) — do not refetch
    let live = true;
    void (async () => {
      try {
        const r = await api<InboxResponse>("/api/data/inbox?limit=500");
        if (live) setData(r);
      } catch (e) {
        if (live) setErr(e instanceof ApiError ? `${e.status} — ${e.message}` : String(e));
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => { live = false; };
  }, [initial]);

  const threads = data?.threads ?? [];
  const unassigned = data?.unassigned ?? [];

  return (
    <>
      <div className="topbar">
        <span className="eyebrow">Inbox</span>
        <span className="spacer" />
        {data ? <span className="chip">{threads.length} threads · {unassigned.length} unassigned</span> : null}
        {data?.grain_note ? <span className="note" style={{ fontSize: 11 }}>{data.grain_note}</span> : null}
      </div>

      {err ? <ErrorBanner error={err} /> : null}

      <div className="scrollarea">
        <div className="pad">
          <h1>Unified <em>inbox</em></h1>
          <p className="sub">
            One thread per vessel or negotiation, with every channel merged into a single
            chronological story. Nothing is filed by guesswork — anything the ingestion path
            could not attribute waits in Unassigned for a one-tap label.
          </p>

          {loading ? (
            <div className="empty" role="status" aria-live="polite">Loading…</div>
          ) : threads.length === 0 && unassigned.length === 0 ? (
            <Empty title="No messages yet">
              Connect a mailbox or WhatsApp account and the desk’s traffic lands here — the
              backfill brings the history with it, once the extraction contract passes on this
              desk’s own labelled sample.
            </Empty>
          ) : (
            <>
              {threads.map((t) => <ThreadRow key={t.thread_key} t={t} onFlag={onFlag} />)}

              {unassigned.length > 0 ? (
                <div className="card" style={{ marginTop: 18 }}>
                  <div className="card-t">
                    <Icon name="tag" /> Unassigned
                    <span className="r">one tap queues a label (filing endpoint pending)</span>
                  </div>
                  {unassigned.map((t) => <ThreadRow key={t.thread_key} t={t} unassigned onFlag={onFlag} />)}
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>
    </>
  );
}

function ThreadRow({ t, unassigned, onFlag }: { t: CommsThread; unassigned?: boolean; onFlag: (s: string) => void }) {
  const [labelled, setLabelled] = useState<string | null>(null);
  return (
    <div className="msg-row">
      <span className="who">
        {t.channels.map((c) => (
          <span key={c} style={{ marginRight: 4 }}>
            <Icon name={CHANNEL_ICON[c] ?? "mail"} label={channelLabel(c)} />
          </span>
        ))}
      </span>

      <span className="body" title={t.thread_key}>
        {threadTitle(t)}
        {unassigned ? (
          <span style={{ marginLeft: 10, display: "inline-flex", gap: 4, flexWrap: "wrap" }}>
            {labelled ? (
              <span className="chip" title="queued in this session — the filing endpoint is not built yet">
                <Icon name="clock" /> {labelled} · not filed
              </span>
            ) : (
              TAXONOMY_LABELS.map((l) => (
                <button
                  key={l}
                  className="chip"
                  style={{ cursor: "pointer" }}
                  onClick={() => { setLabelled(l); onFlag(`labelled ${t.thread_key} as ${l}`); }}
                >
                  {l.replace(/_/g, " ")}
                </button>
              ))
            )}
          </span>
        ) : null}
      </span>

      <span className="when" style={{ display: "flex", alignItems: "center", gap: 8 }}>
        {t.unread > 0 ? (
          <span className="chip copper" title={INBOUND_NOT_UNREAD ? "inbound messages — read state is not tracked yet" : "unread"}>
            {t.unread} inbound
          </span>
        ) : null}
        <span className="num" style={{ color: "var(--ink-meta)" }}>{t.n_messages} msg</span>
        <Age iso={t.last_at} />
      </span>
    </div>
  );
}
