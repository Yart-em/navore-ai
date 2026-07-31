"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "@/lib/ui/client";

/**
 * The /comms folder (X26): "with whom we communicated, how we communicated,
 * and whether it was actually opened." Three levels — company → person →
 * thread — the follow-up queue as the operational output, and the
 * deliverability lane as a visible hygiene task. The honesty rules (X25.5)
 * are rendered, not implied: untracked steps are greyed with the reason, an
 * open is "opened ×N" and never "interested", and the tracked-vs-recorded
 * distinction is on every thread.
 */

interface StripStep { step: string; at: string | null; greyed: string | null; count?: number }
interface ThreadMsg { id: string; direction: string; channel: string; at: string; edited_by_human: boolean; strip: StripStep[] | null }
interface CommsThread {
  outreach_id: string | null; thread_ref?: string; imo: number | null; state: string; wave: number | null;
  why_not_sent: string | null; conversation_open?: boolean; tracked: boolean; last_touch: string | null;
  receipts_rollup: { opens: number; clicks: number; reads: number; deliveries: number };
  messages: ThreadMsg[];
}
interface Person { id: string; name: string; title: string | null; seniority: string | null; channels: Record<string, number>; dead_channels: { channel: string; value: string }[]; state: string; reply_status: string | null; conversation_open: boolean }
interface Company {
  id: string; name: string; last_touch: string | null; channel_mix: Record<string, number>;
  persons: Person[]; threads: CommsThread[];
}
interface QueueItem {
  outreach_id: string; company: string; person: string | null; situation: "warmed" | "seen_once" | "never_seen";
  sent_at: string; opens: number; suggested_action: string; reason: string;
}
interface DeadAddress { contact_id: string; company_id: string; name: string; channel: string; address: string; marked_at: string | null; source: string | null }
interface CommsData {
  honesty: string;
  queue: QueueItem[];
  deliverability: DeadAddress[];
  companies: Company[];
}

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");

function Strip({ steps }: { steps: StripStep[] }) {
  // drafted → approved → sent → delivered → opened ×N → clicked → replied,
  // with the untracked steps visibly greyed rather than absent (X25.5)
  return (
    <span className="note" style={{ display: "inline-flex", flexWrap: "wrap", gap: "2px 6px", fontSize: 11 }}>
      {steps.map((s, i) => (
        <span key={s.step} style={{ opacity: s.at ? 1 : 0.55 }}>
          {i > 0 ? "→ " : ""}
          {s.step}{s.count && s.count > 1 ? ` ×${s.count}` : ""}{s.at ? ` ${fmt(s.at)}` : s.greyed ? ` · ${s.greyed}` : " · —"}
        </span>
      ))}
    </span>
  );
}

function ThreadCard({ t }: { t: CommsThread }) {
  const [open, setOpen] = useState(false);
  const r = t.receipts_rollup;
  return (
    <div className="card" style={{ marginTop: 10 }}>
      <div className="card-t" style={{ cursor: "pointer" }} onClick={() => setOpen(!open)} role="button" aria-expanded={open}>
        <span>
          {t.imo ? `IMO ${t.imo} · ` : ""}{t.state}{t.wave ? ` · wave ${t.wave}` : ""}
          {t.conversation_open ? <span className="chip" style={{ marginLeft: 6 }} title="The thread ends on THEIR message — the desk owes the next turn">answer owed</span> : null}
          {!t.tracked ? <span className="note" title="Recorded, not tracked — absence of receipts here is not absence of interest (X25.5)"> · recorded, not tracked</span> : null}
        </span>
        <span className="r">
          {r.opens ? `opened ×${r.opens} ` : ""}{r.clicks ? `clicked ×${r.clicks} ` : ""}
          {r.reads ? `read ×${r.reads} ` : ""}{r.deliveries ? `delivered ×${r.deliveries} ` : ""}
          {t.last_touch ? fmt(t.last_touch) : ""} {open ? "▴" : "▾"}
        </span>
      </div>
      {t.why_not_sent ? <p className="sub" style={{ margin: "6px 0 0" }}>{t.why_not_sent}</p> : null}
      {open ? (
        <div style={{ marginTop: 8 }}>
          {t.messages.map((m) => (
            <div className="msg-row" key={m.id} style={{ alignItems: "flex-start" }}>
              <span className="who">{m.direction === "outbound" ? "→" : "←"} {m.channel}</span>
              <span className="body">
                {fmt(m.at)}{m.edited_by_human ? " · edited by a human before sending" : ""}
                {m.strip ? <><br /><Strip steps={m.strip} /></> : null}
              </span>
            </div>
          ))}
          {t.messages.length === 0 ? <p className="sub">No recorded messages on this thread yet.</p> : null}
        </div>
      ) : null}
    </div>
  );
}

export function CommsView() {
  const [data, setData] = useState<CommsData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const pull = useCallback(async () => {
    try {
      setData(await api<CommsData>("/api/comms"));
      setErr(null);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : String(e));
    }
  }, []);
  useEffect(() => { void pull(); }, [pull]);

  return (
    <div>
      <div className="topbar">
        <span className="eyebrow">Comms</span>
        <span className="spacer" />
        {data ? <span className="chip">{data.companies.length} companies · {data.queue.length} follow-ups due · {data.deliverability.length} dead addresses</span> : null}
        <button className="btn quiet" onClick={() => void pull()}>Refresh</button>
      </div>
      <div className="scrollarea">
        <div className="pad">
          {err ? <div className="banner" role="alert"><span className="note">{err}</span></div> : null}
          {data ? <p className="sub" style={{ maxWidth: 860 }}>{data.honesty}</p> : null}
          {!data && !err ? <div className="empty" role="status" aria-live="polite">Loading…</div> : null}

          {data && data.queue.length > 0 ? (
            <>
              <h2 style={{ marginTop: 18 }}>Follow-up queue</h2>
              <p className="sub">Ordered by receipts alone — never by price, willingness, or any relationship score (X25.5).</p>
              {data.queue.map((q) => (
                <div className="card" key={q.outreach_id} style={{ marginTop: 10 }}>
                  <div className="card-t">
                    <span>{q.company}{q.person ? ` · ${q.person}` : ""}</span>
                    <span className="r">{q.situation.replace("_", " ")} · sent {fmt(q.sent_at)}{q.opens ? ` · opened ×${q.opens}` : ""}</span>
                  </div>
                  <p className="sub" style={{ margin: "6px 0 0" }}>{q.reason}</p>
                  <p style={{ margin: "6px 0 0" }}><strong>{q.suggested_action}</strong></p>
                </div>
              ))}
            </>
          ) : null}

          {data && data.deliverability.length > 0 ? (
            <>
              <h2 style={{ marginTop: 22 }}>Deliverability lane</h2>
              <p className="sub">Bounced and undeliverable addresses — the send worker no longer picks these (X25 #6). Fix them in the contact graph.</p>
              {data.deliverability.map((d, i) => (
                <div className="msg-row" key={`${d.contact_id}-${i}`}>
                  <span className="who">{d.channel}</span>
                  <span className="body">{d.address} — {d.name}{d.marked_at ? ` · marked ${fmt(d.marked_at)}` : ""}{d.source ? ` · ${d.source}` : ""}</span>
                </div>
              ))}
            </>
          ) : null}

          {data && data.companies.length > 0 ? <h2 style={{ marginTop: 22 }}>Companies</h2> : null}
          {data?.companies.map((c) => (
            <details key={c.id} style={{ marginTop: 10 }} className="card">
              <summary className="card-t" style={{ cursor: "pointer" }}>
                <span>{c.name}</span>
                <span className="r">
                  {Object.entries(c.channel_mix).map(([k, n]) => `${k} ${n}`).join(" · ")}
                  {c.last_touch ? ` · ${fmt(c.last_touch)}` : ""}
                </span>
              </summary>
              <div style={{ padding: "0 12px 12px" }}>
                {c.persons.length > 0 ? (
                  <>
                    <h3 style={{ marginTop: 10 }}>People</h3>
                    {c.persons.map((p) => (
                      <div className="msg-row" key={p.id}>
                        <span className="who">
                          {p.name}{p.title ? ` · ${p.title}` : ""}
                          {p.reply_status ? (
                            <span className="chip" style={{ marginLeft: 6 }} title={
                              p.reply_status === "confirmed" ? "Replied with business content — the chip (X37)"
                              : p.reply_status === "unresponsive" ? "We wrote, nothing came back — never auto-primary again"
                              : p.reply_status === "wrong_contact" ? "Replied 'wrong contact' — removed, tombstoned"
                              : p.reply_status === "redirected" ? "Replied with a referral"
                              : "Contacted, too early to judge"
                            }>{p.reply_status}</span>
                          ) : null}
                          {p.conversation_open ? <span className="chip" style={{ marginLeft: 4 }} title="The desk owes the next turn">answer owed</span> : null}
                        </span>
                        <span className="body">
                          {Object.entries(p.channels).map(([k, n]) => `${k}×${n}`).join(" ") || "no channels"}
                          {p.dead_channels.length > 0 ? <span style={{ color: "var(--err, #c00)" }}> · {p.dead_channels.map((d) => d.value).join(", ")} undeliverable</span> : null}
                        </span>
                      </div>
                    ))}
                  </>
                ) : null}
                <h3 style={{ marginTop: 10 }}>Threads</h3>
                {c.threads.map((t, i) => <ThreadCard key={t.outreach_id ?? t.thread_ref ?? i} t={t} />)}
              </div>
            </details>
          ))}
          {data && data.companies.length === 0 ? (
            <div className="empty">Nothing here yet — the folder fills as outreach is proposed, sent, and answered.</div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
