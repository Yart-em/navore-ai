"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "./Icon";
import { RevisionRibbon } from "./RevisionRibbon";
import { Empty, ErrorBanner, Figure, WrongTap } from "./Primitives";
import { api, ApiError, currentSession } from "@/lib/ui/client";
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
/**
 * X8.2 — the P&C escape hatch, at the thread.
 *
 * `PATCH /api/chat/threads` sets `chat_threads.private` and cascades to the
 * linked `evidence` / `fixtures` / `negotiations` rows through the audited
 * path. Three things this control must never soften:
 *
 * - **It is one-way, and it says so before you commit.** 0037 enforces that in
 *   a trigger; the confirm text states it, because a desk discovering the
 *   irreversibility from a 400 afterwards is a desk we misled.
 * - **It withholds; it does not recall.** If any linked row already released,
 *   the response says `already_released` and so does this UI. An unqualified
 *   "private" would overstate what the flag achieved, which on a contractual
 *   obligation is the worst thing to overstate.
 * - **The cascade is re-runnable and the button stays available**, because
 *   `linked_refs` grows: a fixture linked after the claim is not covered until
 *   the claim is re-applied. The label changes rather than disappearing.
 */
function PrivacyControl({
  threadId, isPrivate, onPrivate, onNote,
}: {
  threadId: string | null;
  isPrivate: boolean;
  onPrivate?: (threadId: string) => void;
  onNote: (s: string) => void;
}) {
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  /* True on mount, not only false on cleanup — StrictMode preserves refs
     across its simulated remount, so a cleanup-only guard latches false and
     every later response is silently discarded. */
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const claim = useCallback(async () => {
    if (!threadId) return;
    setBusy(true);
    try {
      const r = await api<{ cascaded_to?: unknown[]; already_released?: string[]; warnings?: string[] }>(
        "/api/chat/threads",
        {
          method: "PATCH",
          body: JSON.stringify({ thread_id: threadId, private: true, reason: reason.trim() || undefined }),
        },
      );
      onPrivate?.(threadId);
      const n = Array.isArray(r.cascaded_to) ? r.cascaded_to.length : 0;
      const leaked = Array.isArray(r.already_released) ? r.already_released.length : 0;
      // Warnings carry "could not check whether it had already released" and
      // "<table> <id> was not marked". Dropping them let the clean sentence
      // print over a row nobody verified.
      // Fragments like "actor could not be established" arrive lowercase and
      // unpunctuated; pasted onto a finished sentence they read as corruption.
      const warn = Array.isArray(r.warnings) && r.warnings.length > 0
        ? ` Note: ${r.warnings.map((w) => w.replace(/[.\s]+$/, "")).join("; ")}.`
        : "";
      onNote(
        (leaked > 0
          ? `Marked private — ${n} linked record${n === 1 ? "" : "s"} withheld from here on. ${leaked} had already released and cannot be recalled.`
          : `Marked private — ${n} linked record${n === 1 ? "" : "s"} will not be released.`) + warn,
      );
      if (live.current) { setAsking(false); setReason(""); }
    } catch (e) {
      onNote(e instanceof ApiError ? `Could not mark private: ${e.status} — ${e.message}` : String(e));
    } finally {
      if (live.current) setBusy(false);
    }
  }, [threadId, reason, onPrivate, onNote]);

  if (!threadId) return null;

  if (isPrivate && !asking) {
    return (
      <button
        className="chip warn"
        title="This thread is private. Re-apply to cover records linked since."
        onClick={() => setAsking(true)}
      >
        <Icon name="shield" /> Private — re-apply
      </button>
    );
  }

  if (!asking) {
    return (
      <button className="chip" onClick={() => setAsking(true)}>
        <Icon name="shield" /> Mark private (P&amp;C)
      </button>
    );
  }

  return (
    <span style={{ display: "inline-flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
      <label htmlFor="pc-reason" className="eyebrow">P&amp;C reason</label>
      <input
        id="pc-reason"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        placeholder="e.g. CP clause 28 — charterer's name not to circulate"
        style={{
          background: "var(--carbon)", border: "1px solid var(--ink-icon)", color: "var(--bone)",
          borderRadius: 8, padding: "5px 9px", fontSize: 12, minWidth: 260,
        }}
      />
      <button className="btn ghost" disabled={busy} onClick={() => void claim()}>
        {busy ? "Marking…" : isPrivate ? "Re-apply" : "Mark private — cannot be undone"}
      </button>
      <button className="btn quiet" disabled={busy} onClick={() => { setAsking(false); setReason(""); }}>
        Cancel
      </button>
    </span>
  );
}

export function ThreadView({
  threadId, title, onFlag, turns, onTurns, isPrivate = false, onPrivate, estimateId = null,
}: {
  threadId: string | null;
  title: string;
  onFlag: (s: string) => void;
  turns: Turn[];
  onTurns: (threadId: string, update: (prev: Turn[]) => Turn[]) => void;
  /** X8.2: this thread and its linked deal rows never release. One-way. */
  isPrivate?: boolean;
  onPrivate?: (threadId: string) => void;
  /** From the thread's `linked_refs.estimate_id`. Null on threads that are not
   *  about an estimate — the ribbon renders nothing rather than an empty box. */
  estimateId?: string | null;
}) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  /** Persisted turns, distinct from `turns` (this session's, held above the
   *  remount). Kept separate so an in-flight send is never clobbered by a
   *  history refetch. */
  /** Confirmations from the P&C control. Separate from `onFlag`, which is the
   *  corrections queue and says so in its own toast. */
  const [notice, setNotice] = useState<string | null>(null);
  /** the file-drop's own status line (processing → report) */
  const [dropNote, setDropNote] = useState<string | null>(null);
  /** per-drop sequence — with two drops in flight only the latest writes the
   *  note, so a slow upload never clobbers a faster one's report */
  const dropSeq = useRef(0);
  /** Message ids this session persisted, so history does not re-render them. */
  const sentThisSession = useMemo(() => {
    const ids = new Set<string>();
    for (const t of turns) {
      // BOTH ids. `message_id` is the user's row; the assistant reply is a
      // separate row returned as `assistant_message_id`, and collecting only
      // the first left every reply double-rendered.
      const r = (t as { result?: { message_id?: string; assistant_message_id?: string } }).result;
      if (typeof r?.message_id === "string") ids.add(r.message_id);
      if (typeof r?.assistant_message_id === "string") ids.add(r.assistant_message_id);
    }
    return ids;
  }, [turns]);
  const [history, setHistory] = useState<{ id: string; role: string; content: string; created_at: string }[] | null>(null);
  /** True when the thread has more turns than were fetched. Stated, never
   *  silently dropped — the store orders ASCENDING, so what is missing is the
   *  RECENT end, which is the half that matters. */
  const [historyTruncated, setHistoryTruncated] = useState(false);
  /** X20.1: the thread's server-side pending-turn marker — "answer in
   *  progress" is a property of the THREAD, never of a tab. A reload reads
   *  it here and keeps watching until the reply lands. X42.18: the chained
   *  turn's hop + label ride it. */
  const [marker, setMarker] = useState<{ status?: string; started_at?: string; finished_at?: string; hop?: string; label?: string; turn_id?: string; narration?: string; feed?: { step: number; kind: string; line: string; at: string }[] } | null>(null);
  /** X42.18: the running chain's hop trail (history's turn_progress) —
   *  "plan done · matching 2/3 · composing", not silence. */
  const [progress, setProgress] = useState<{ kind: string; created_at: string; summary: string }[]>([]);
  /** the history pull, reachable from send() — a 202 "accepted" starts
   *  watching immediately, not only on the next mount (X20.1/5a) */
  const pullRef = useRef<(() => Promise<void>) | null>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  /** Alive only while THIS mount is on screen — see the guard in send(). */
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  /**
   * Load what was said before this session.
   *
   * `/api/chat/history` has existed since copilot shipped it; this pane never
   * called it, and told the user so in copy that said the endpoint "is not
   * built yet". Both halves correct, join dead — the fourth instance of that
   * shape this session, and the reason the empty-state text above changed.
   *
   * Failure is NOT rendered as an empty thread. An empty stream and a failed
   * fetch look identical to a broker, and "there is nothing here" is the more
   * damaging of the two to assert wrongly.
   */
  useEffect(() => {
    if (!threadId) { setHistory([]); setMarker(null); return; }
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const pull = async () => {
      try {
        const r = await api<{
          thread?: { turn_marker?: { status?: string; started_at?: string; finished_at?: string; hop?: string; label?: string; turn_id?: string; narration?: string; feed?: { step: number; kind: string; line: string; at: string }[] } | null };
          messages: { id: string; role: string; content: string; created_at: string }[];
          truncated?: boolean;
          turn_progress?: { kind: string; created_at: string; summary: string }[] | null;
        }>(`/api/chat/history?thread_id=${encodeURIComponent(threadId)}&limit=200`);
        if (!live) return;
        setHistory(r.messages ?? []);
        setHistoryTruncated(Boolean(r.truncated));
        const m = r.thread?.turn_marker ?? null;
        setMarker(m);
        setProgress(r.turn_progress ?? []);
        // X20.1b: poll-until-arrival — while the worker's marker says running,
        // re-read the thread every ~4 s; the reply appears when it lands,
        // no resend, no orphaned "assembling" ghost. A stale marker (>300 s)
        // STOPS the poll — the honesty line renders, the fetching ends.
        if (m?.status === "running" && m.started_at && Date.now() - Date.parse(m.started_at) <= 300_000) {
          timer = setTimeout(pull, 4000);
        } else if (m?.status === "parked") {
          // X51.2: a parked resolution is ALIVE — it wakes on its own timer or
          // on a worker completion, minutes or hours later. The 4 s cadence is
          // for a turn that is working; this one is for a run that is waiting,
          // and stopping the poll here (as the running-only rule did) froze the
          // feed at the park: every step after the wake landed in the database
          // and none of it reached the desk until they navigated away and back.
          timer = setTimeout(pull, 30_000);
        } else if (m != null) {
          // the worker resolved: the accepted cards are superseded by the
          // persisted rows now in history (5b — the 202's promise fulfilled,
          // not duplicated)
          onTurns(threadId, (t) => t.filter((x) => (x.result as { status?: string } | undefined)?.status !== "accepted"));
        }
      } catch (e) {
        if (!live) return;
        setHistory([]);
        setErr(e instanceof ApiError ? `Earlier turns could not be loaded (${e.status}) — this pane shows only this session.` : String(e));
      }
    };
    void pull();
    pullRef.current = pull;
    return () => { live = false; pullRef.current = null; if (timer) clearTimeout(timer); };
  }, [threadId]);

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
      // X20.1/5a: an accepted (202) turn starts watching HERE, now — the
      // reply lands into this mount, not only into the next reload
      if ((result as { status?: string }).status === "accepted") void pullRef.current?.();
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
        {/* X8.2 lives in the topbar, not in a menu. A desk under a P&C clause
            has to be able to claim it DURING the conversation that is creating
            the obligation — a control two clicks deep is one a broker reaches
            after the embargo has already run. */}
        <PrivacyControl
          threadId={threadId}
          isPrivate={isPrivate}
          onPrivate={onPrivate}
          /* NOT onFlag: page.tsx renders that as "Flagged: … correction queue
             lands with the supersede endpoint", so a confirmed irreversible
             P&C claim was announced to the desk as an unrouted correction. */
          onNote={setNotice}
        />
        <span className="chip">memory: artifacts, not transcript</span>
      </div>

      {err ? <ErrorBanner error={err} /> : null}
      {notice ? (
        <div className="banner" role="status" style={{ display: "block", borderRadius: 0 }}>
          <span className="note">{notice}</span>{" "}
          <button className="btn quiet" onClick={() => setNotice(null)}>Dismiss</button>
        </div>
      ) : null}

      <div className="scrollarea"
        // The thread file-drop: drag a list onto the pane — it is processed
        // (screen → triage → extraction → evidence) and lands in context via
        // the thread's own message + ledger, never just stored
        onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; }}
        onDrop={async (e) => {
          e.preventDefault();
          const f = e.dataTransfer.files?.[0];
          if (!f || !threadId) return;
          const seq = ++dropSeq.current;
          const note = (s: string | null) => { if (seq === dropSeq.current) setDropNote(s); };
          note(`processing ${f.name}…`);
          try {
            const fd = new FormData();
            fd.append("file", f, f.name);
            const res = await fetch(`/api/chat/threads/${encodeURIComponent(threadId)}/files`, {
              method: "POST",
              headers: { authorization: `Bearer ${(await currentSession())?.access_token ?? ""}` },
              body: fd,
              // the route's own ceiling is 120 s — a hung fetch must not pin
              // "processing…" forever (N3); the catch names the timeout
              signal: AbortSignal.timeout(150_000),
            });
            const body = await res.json().catch(() => ({}));
            note(res.ok
              ? (body.quarantined ? `⛔ ${f.name} quarantined by the injection screen — nothing entered the ledger` : `📎 ${f.name}: ${body.facts_written ?? 0} facts extracted — the next asks see them`)
              : `✖ ${f.name}: ${body.error ?? `HTTP ${res.status}`}`);
          } catch (err) {
            note(`✖ ${f.name}: upload failed (${String(err)})`);
          }
          setTimeout(() => note(null), 6000); // a terminal note never lingers
          void pullRef.current?.(); // the server's message lands in history
        }}
      >
        {dropNote ? <div className="note" style={{ margin: "8px 12px 0", color: "var(--ink-meta)" }}>{dropNote}</div> : null}
        <div className="stream">
          {/* The ribbon owns its own frame: it returns null while loading and
              on 404 (no chain yet), so drawing the card here produced a titled
              empty box — which the estimateId prop explicitly promises not to
              do. */}
          {estimateId ? <RevisionRibbon estimateId={estimateId} framed /> : null}

          {/* Persisted turns that this session did NOT send.
              `turnsByThread` is held above the per-thread remount on purpose,
              and history now returns the same messages the turn route
              persisted — so a thread switch and back rendered each one twice,
              once plain and once with its provenance card. The local turn is
              the richer of the two, so history yields to it. */}
          {historyTruncated ? (
            <div className="note" style={{ color: "var(--ink-meta)" }}>
              This thread is longer than what is shown — the earliest turns are here, later
              ones are not loaded.
            </div>
          ) : null}

          {history && history.length > 0 ? (
            history.filter((m) => !sentThisSession.has(m.id)).map((m) => (
              <div
                key={m.id}
                className={m.role === "user" ? "turn-user" : "turn-ai"}
                /* Persisted turns are dimmed one step: they are context, not the
                   live exchange. The provenance chips that ride a fresh reply
                   are not reconstructed here, so this deliberately does not
                   imitate one — a citation-less line styled as a cited one
                   would be the worst possible borrow of authority. */
                style={m.role === "user" ? undefined : { color: "var(--fog)" }}
              >
                {m.content}
              </div>
            ))
          ) : null}

          {(() => {
            // X20.1c: a running marker older than the 300 s ceiling is the
            // stale-failure case — named, never a spinner forever
            const running = marker?.status === "running";
            const stale = running && marker?.started_at != null && Date.now() - Date.parse(marker.started_at) > 300_000;
            // X51.4: a resolution loop narrates one broker line per step, and
            // the feed IS the run. It rides the same marker, so the desk sees
            // sentences ("swept the Marmara circle: 214 hulls, 31 in band")
            // instead of hop labels. Rendered for a PARKED loop too: parking
            // is correct behaviour on slow work, and a parked run that showed
            // nothing would read exactly like a dead one.
            const feed = Array.isArray(marker?.feed) ? marker!.feed! : [];
            const parked = marker?.status === "parked";
            if (parked) {
              return (
                <div className="note" style={{ marginBottom: 10 }}>
                  <div>waiting — this resolution parked on slow work and resumes itself; nothing needs to be re-asked</div>
                  {feed.length > 0 && (
                    <div style={{ marginTop: 4, opacity: 0.85, fontSize: 12 }}>
                      {feed.slice(-4).map((f, i) => <div key={`${f.at}-${i}`}>· {f.line}</div>)}
                    </div>
                  )}
                </div>
              );
            }
            if (marker?.status === "failed") {
              // A failed marker used to render NOTHING — the run died in the
              // database and the thread stayed empty, which reads as "the app
              // ignored me". The reply itself is persisted as a message; this
              // is the banner above it so the failure is visible even before
              // the history re-read lands.
              return (
                <div className="note" style={{ marginBottom: 10, color: "var(--ink-err)" }}>
                  <div>{marker?.narration ?? "this run failed — the work already gathered is saved; re-ask to continue from it"}</div>
                  {feed.length > 0 && (
                    <div style={{ marginTop: 4, opacity: 0.75, fontSize: 12 }}>
                      {feed.slice(-4).map((f, i) => <div key={`${f.at}-${i}`}>· {f.line}</div>)}
                    </div>
                  )}
                </div>
              );
            }
            if (stale) {
              return <div className="note" style={{ marginBottom: 10, color: "var(--ink-err)" }}>the answer may have failed in the background — the memory work is saved; re-ask to retry (a fast re-ask reuses the turn, it does not duplicate it)</div>;
            }
            if (running && feed.length > 0) {
              return (
                <div className="note" style={{ marginBottom: 10 }}>
                  <div>{marker?.narration ?? marker?.label} — the board lands here when the run finishes; nothing needs to be resent</div>
                  <div style={{ marginTop: 4, opacity: 0.75, fontSize: 12 }}>
                    {feed.slice(-6).map((f, i) => <div key={`${f.at}-${i}`}>· {f.line}</div>)}
                  </div>
                </div>
              );
            }
            if (running) {
              // X42.18: the chained turn speaks per hop — the marker's label
              // ("sourcing: run_matching…") and the outcome trail behind it
              // ("plan: tonnage_screening · 2 call(s) · Fireworks"), so a desk
              // watching four minutes of work sees progress, not silence
              const trail = progress.slice(-3);
              return (
                <div className="note" style={{ marginBottom: 10 }}>
                  <div>{marker?.label ?? "answer in progress"}{marker?.started_at ? ` (started ${marker.started_at.slice(11, 19)} UTC)` : ""} — it lands here when ready; nothing needs to be resent</div>
                  {trail.length > 0 && (
                    <div style={{ marginTop: 4, opacity: 0.75, fontSize: 12 }}>
                      {trail.map((p, i) => <div key={`${p.created_at}-${i}`}>· {p.summary}</div>)}
                    </div>
                  )}
                </div>
              );
            }
            return null;
          })()}
          {turns.length === 0 && (!history || history.length === 0) && !err ? (
            <Empty title="No turns in this session">
              Ask for an estimate, a candidate list, or a market read. Every number that comes
              back carries its source and a one-tap “this is wrong”.
              <div className="note" style={{ marginTop: 10 }}>
                Nothing has been said in this thread yet.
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
                    {/* the 202 "accepted" shape has no context card — the turn
                        is still running detached; say so, never dereference it */}
                    {t.result.status === "accepted" || !t.result.context ? (
                      <div className="turn-ai" style={{ color: "var(--ink-meta)" }}>
                        {(t.result as { note?: string }).note ?? "the turn is processing detached — the reply lands here when ready. Nothing needs to be resent."}
                      </div>
                    ) : (
                      <AssemblyCard result={t.result} onFlag={onFlag} />
                    )}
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
          replies cite what they used.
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
