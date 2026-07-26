"use client";

import { useEffect, useRef, useState } from "react";
import { Icon } from "./Icon";
import { Empty, ErrorBanner, Figure, WrongTap } from "./Primitives";
import { api, ApiError } from "@/lib/ui/client";
import { fmtNum } from "@/lib/ui/format";

/**
 * The chat surface (SOW F12).
 *
 * `POST /api/chat/turn` now returns BOTH an assistant reply and the assembled
 * memory, so a turn renders as two things: the answer, and — beneath it — what
 * the system actually had in hand when it answered (what was admitted, what was
 * elided, the constraints it is holding). The card is not debug output; on a
 * surface that promises every number carries its provenance, the desk should be
 * able to see the material behind the prose without leaving the thread.
 *
 * `reply` is nullable by contract: when generation is unavailable the card
 * alone renders, so the surface degrades instead of breaking. That was the only
 * state this view could show before the model call shipped.
 */

interface Layer { name: string; cap_tokens: number; used_tokens: number; admitted: number; elided: number }

/**
 * The assistant turn. Null when generation was unavailable — the assembly card
 * is the fallback, so a missing reply degrades the surface instead of breaking
 * it (`lib/chat/turn.ts` states the same contract from the other side).
 */
interface Reply {
  text: string;
  cited_ids: string[];
  asked: string | null;
  model_id: string;
  latency_ms: number;
  /** Figures the model stated that were NOT in its context — invented. */
  unverified_numbers: string[];
  /** Digits present in context but as a different KIND of number. */
  unit_mismatched_numbers: string[];
}

interface TurnResult {
  status: string;
  message_id: string;
  reply: Reply | null;
  assistant_message_id: string | null;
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

export interface Turn { id: string; role: "user"; text: string; result?: TurnResult; error?: string }

/**
 * Turns are OWNED BY THE PAGE, keyed by thread. They used to live here, and
 * because the view is remounted per thread (so a draft can't follow you), an
 * in-flight reply was dropped deterministically: switch away and back and the
 * turn was gone from the screen with no history endpoint to recover it. Held
 * above the remount, a reply that lands while you're elsewhere is still there
 * when you return — and `sentFor` becomes a real guard rather than dead code.
 */
export function ThreadView({
  threadId, title, onFlag, turns, onTurns,
}: {
  threadId: string | null;
  title: string;
  onFlag: (s: string) => void;
  turns: Turn[];
  onTurns: (threadId: string, update: (prev: Turn[]) => Turn[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  /** Alive only while THIS mount is on screen — see the guard in send(). */
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  async function send() {
    const text = draft.trim();
    if (!text || !threadId || busy) return;
    setBusy(true); setErr(null);
    // A collision-free id. The old `local-${turns.length}-${text.length}` could
    // repeat once turns are reset or non-user turns appear, and two turns
    // sharing a React key silently staple one turn's card to another's text.
    const localId = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `local-${Date.now()}-${Math.random()}`;
    // Pin the thread this send belongs to: a reply that lands after the user
    // has moved on must not attach its numbers to a different thread.
    const sentFor = threadId;
    onTurns(sentFor, (t) => [...t, { id: localId, role: "user", text }]);
    setDraft("");
    try {
      const result = await api<TurnResult>("/api/chat/turn", {
        method: "POST",
        body: JSON.stringify({ thread_id: sentFor, message: text }),
      });
      // Always record the result against the thread it belongs to, even if the
      // user has moved on — the page owns it, so it survives this unmount.
      onTurns(sentFor, (t) => t.map((x) => (x.id === localId ? { ...x, result } : x)));
    } catch (e) {
      const msg = e instanceof ApiError ? `${e.status} — ${e.message}` : String(e);
      onTurns(sentFor, (t) => t.map((x) => (x.id === localId ? { ...x, error: msg } : x)));
      if (mounted.current) setErr(msg);
    } finally {
      if (mounted.current) { setBusy(false); taRef.current?.focus(); }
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
            <Empty title="No turns in this session">
              Ask for an estimate, a candidate list, or a market read. Every number that comes
              back carries its source and a one-tap “this is wrong”.
              <div className="note" style={{ marginTop: 10 }}>
                Earlier turns in this thread are persisted but not shown — the read endpoint for
                thread history is not built yet, so this pane only lists what you sent in this
                session. It is not a claim that the thread is empty.
              </div>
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
                  <>
                    {t.result.reply ? <ReplyTurn reply={t.result.reply} onFlag={onFlag} /> : null}
                    <AssemblyCard result={t.result} onFlag={onFlag} />
                  </>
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
              // An IME commit also fires Enter — sending here would ship a
              // half-composed CJK buffer.
              if (e.nativeEvent.isComposing) return;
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
 * The assistant's answer.
 *
 * The two number arrays are the reason this is not just `<p>{text}</p>`. The
 * backend checks every figure in the prose against the context it was given:
 * `unverified_numbers` are figures that were NOT there — invented — and
 * `unit_mismatched_numbers` are digits that appear in context as a different
 * kind of number (a distance quoted as a day rate). Both are computed server
 * side and would otherwise reach the desk buried in `warnings`. On a surface
 * whose entire promise is that every number carries its provenance, an
 * unsourced figure has to be marked ON the answer, not footnoted.
 */
function ReplyTurn({ reply, onFlag }: { reply: Reply; onFlag: (s: string) => void }) {
  const invented = reply.unverified_numbers ?? [];
  const mismatched = reply.unit_mismatched_numbers ?? [];
  return (
    <div className="turn-ai rise">
      {reply.text}
      {reply.asked ? (
        <div className="note" style={{ marginTop: 10 }}>
          <b>Asked:</b> {reply.asked}
        </div>
      ) : null}

      {invented.length > 0 || mismatched.length > 0 ? (
        <div className="banner err" role="alert" style={{ borderRadius: 10, marginTop: 12, display: "block" }}>
          {invented.length > 0 ? (
            <div>
              <b>{invented.length} figure{invented.length === 1 ? "" : "s"} not in the source material:</b>{" "}
              <span className="num">{invented.join(", ")}</span> — treat as unsourced, do not quote onward.
            </div>
          ) : null}
          {mismatched.length > 0 ? (
            <div style={{ marginTop: invented.length ? 6 : 0 }}>
              <b>{mismatched.length} figure{mismatched.length === 1 ? "" : "s"} may be the wrong kind of number:</b>{" "}
              <span className="num">{mismatched.join(", ")}</span> — the digits appear in context, but as something else.
            </div>
          ) : null}
        </div>
      ) : null}

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10, alignItems: "center" }}>
        <span className="chip" title="the typed rows this answer was built from">
          {reply.cited_ids.length} cited
        </span>
        <span className="chip">{reply.model_id}</span>
        <span className="chip">{fmtNum(reply.latency_ms)} ms</span>
        <WrongTap subject="this answer" onFlag={onFlag} />
      </div>
    </div>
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
        <span className="meter" title={`${Math.round(pctUsed * 100)}% of budget`} aria-hidden="true">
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
        <table className="tbl" id="ctx-layers" style={{ marginTop: 8 }}>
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
