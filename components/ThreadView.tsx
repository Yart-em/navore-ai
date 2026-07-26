"use client";

import { useRef, useState } from "react";
import { Icon } from "./Icon";
import { Empty, ErrorBanner, Figure } from "./Primitives";
import { api, ApiError } from "@/lib/ui/client";
import { fmtNum } from "@/lib/ui/format";

/**
 * The chat surface (SOW F12). One honest constraint drives its shape:
 * `POST /api/chat/turn` appends the user's message and returns the ASSEMBLED
 * CONTEXT + memory state — it does not generate an assistant reply (no model
 * call exists in `lib/chat/turn.ts` yet). So this view renders what the system
 * actually did: the memory it assembled, what it kept, what it elided, and the
 * constraints it is holding. It does NOT fabricate an answer.
 *
 * When the backend starts returning an assistant message, `renderTurn` gains a
 * branch — nothing else here changes.
 */

interface Layer { name: string; cap_tokens: number; used_tokens: number; admitted: number; elided: number }
interface TurnResult {
  status: string;
  message_id: string;
  context: {
    assembler_version: string;
    budget_tokens: number;
    used_tokens: number;
    prompt: string;
    layers: Layer[];
    elisions: unknown[];
  };
  state: {
    constraints: number; decisions: number; commitments: number;
    open_questions: number; compacted_through_message_id: string | null;
  };
  conservation: { compactor_version: string; folded: number; kept_verbatim: number; unaccounted_tokens: number };
  warnings: string[];
}

interface Turn { id: string; role: "user"; text: string; result?: TurnResult; error?: string }

export function ThreadView({ threadId, title, onFlag }: { threadId: string | null; title: string; onFlag: (s: string) => void }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);

  async function send() {
    const text = draft.trim();
    if (!text || !threadId || busy) return;
    setBusy(true); setErr(null);
    const localId = `local-${turns.length}-${text.length}`;
    setTurns((t) => [...t, { id: localId, role: "user", text }]);
    setDraft("");
    try {
      const result = await api<TurnResult>("/api/chat/turn", {
        method: "POST",
        body: JSON.stringify({ thread_id: threadId, message: text }),
      });
      setTurns((t) => t.map((x) => (x.id === localId ? { ...x, result } : x)));
    } catch (e) {
      const msg = e instanceof ApiError ? `${e.status} — ${e.message}` : String(e);
      setTurns((t) => t.map((x) => (x.id === localId ? { ...x, error: msg } : x)));
      setErr(msg);
    } finally {
      setBusy(false);
      taRef.current?.focus();
    }
  }

  if (!threadId) {
    return (
      <>
        <div className="topbar"><span className="eyebrow">Thread</span></div>
        <div className="scrollarea"><div className="pad">
          <Empty title="No thread open">
            Start a thread for a vessel, a negotiation, or a job. Matching, estimates and
            negotiation all live <i>inside</i> threads — their results arrive as cards in the
            conversation, not as separate screens.
          </Empty>
        </div></div>
      </>
    );
  }

  return (
    <>
      <div className="topbar">
        <span className="eyebrow">Thread</span>
        <span style={{ fontSize: 13, color: "var(--bone)" }}>{title}</span>
        <span className="spacer" />
        <span className="chip">memory: artifacts, not transcript</span>
      </div>

      {err ? <ErrorBanner error={err} /> : null}

      <div className="scrollarea">
        <div className="stream">
          {turns.length === 0 ? (
            <Empty title="Nothing said yet">
              Ask for an estimate, a candidate list, or a market read. Every number that comes
              back carries its source and a one-tap “this is wrong”.
            </Empty>
          ) : (
            turns.map((t) => (
              <div key={t.id} style={{ display: "contents" }}>
                <div className="turn-user rise">{t.text}</div>
                {t.error ? (
                  <div className="banner err" role="alert" style={{ borderRadius: 10 }}>
                    <Icon name="shield" /> <span>{t.error}</span>
                  </div>
                ) : t.result ? (
                  <AssemblyCard result={t.result} onFlag={onFlag} />
                ) : (
                  <div className="turn-ai" style={{ color: "var(--ink-meta)" }}>assembling context…</div>
                )}
              </div>
            ))
          )}
        </div>
      </div>

      <div className="composer-wrap">
        <div className="composer">
          <textarea
            ref={taRef}
            rows={1}
            value={draft}
            placeholder="Ask the desk copilot…"
            aria-label="Message"
            onChange={(e) => {
              setDraft(e.target.value);
              e.target.style.height = "auto";
              e.target.style.height = `${Math.min(e.target.scrollHeight, 180)}px`;
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); }
            }}
          />
          <button className="btn primary" disabled={busy || !draft.trim()} onClick={() => void send()}>
            <Icon name="send" /> {busy ? "Sending" : "Send"}
          </button>
        </div>
        <div className="note" style={{ maxWidth: 860, marginTop: 8 }}>
          Enter sends · Shift+Enter for a new line. The backend assembles memory and returns it;
          assistant replies arrive once the model call ships.
        </div>
      </div>
    </>
  );
}

/**
 * The in-stream artifact card. This is the memory made visible: what was
 * admitted, what was elided (and where the full set lives), and the typed
 * constraints the thread is holding.
 */
function AssemblyCard({ result, onFlag }: { result: TurnResult; onFlag: (s: string) => void }) {
  const [open, setOpen] = useState(false);
  const c = result.context;
  const pctUsed = c.budget_tokens > 0 ? c.used_tokens / c.budget_tokens : 0;
  const over = c.used_tokens > c.budget_tokens;

  return (
    <div className="card rise" style={{ marginBottom: 0 }}>
      <div className="card-t">
        <Icon name="spark" /> Context assembled
        <span className="r">{c.assembler_version}</span>
      </div>

      <div style={{ display: "flex", gap: 18, flexWrap: "wrap", alignItems: "center" }}>
        <span className="note">
          Budget{" "}
          <Figure
            value={`${fmtNum(c.used_tokens)} / ${fmtNum(c.budget_tokens)}`}
            pv="src" subject="context budget" onFlag={onFlag}
          />{" "}
          tokens
        </span>
        <span className="conf" title={`${Math.round(pctUsed * 100)}% of budget`}>
          <span className="track"><span className="fill" style={{ width: `${Math.min(pctUsed, 1) * 100}%` }} /></span>
        </span>
        {over ? <span className="chip warn">over budget</span> : null}
        {c.elisions.length > 0 ? (
          <span className="chip">{c.elisions.length} elision{c.elisions.length === 1 ? "" : "s"} — full set one call away</span>
        ) : null}
      </div>

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 12 }}>
        <Stat label="constraints" n={result.state.constraints} />
        <Stat label="decisions" n={result.state.decisions} />
        <Stat label="commitments" n={result.state.commitments} />
        <Stat label="open questions" n={result.state.open_questions} />
      </div>

      {result.warnings.length > 0 ? (
        <div className="note" style={{ marginTop: 10, color: "var(--ink-err)" }}>
          {result.warnings.join(" · ")}
        </div>
      ) : null}

      <button className="btn quiet" style={{ marginTop: 8, paddingLeft: 0 }} onClick={() => setOpen((o) => !o)}>
        <span style={{ display: "inline-flex", transform: open ? "rotate(90deg)" : "none", transition: "transform .16s var(--out)" }}>
          <Icon name="chev" />
        </span>
        {open ? "Hide layers" : "Show layers"}
      </button>

      {open ? (
        <table className="tbl" style={{ marginTop: 8 }}>
          <thead>
            <tr><th>Layer</th><th>Admitted</th><th>Elided</th><th>Used</th><th>Cap</th></tr>
          </thead>
          <tbody>
            {c.layers.map((l) => (
              <tr key={l.name}>
                <td>{l.name}</td>
                <td>{fmtNum(l.admitted)}</td>
                <td>{fmtNum(l.elided)}</td>
                <td>{fmtNum(l.used_tokens)}</td>
                <td>{fmtNum(l.cap_tokens)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}

function Stat({ label, n }: { label: string; n: number }) {
  return (
    <span className="chip">
      <b className="num" style={{ color: "var(--bone)", fontWeight: 500 }}>{fmtNum(n)}</b> {label}
    </span>
  );
}
