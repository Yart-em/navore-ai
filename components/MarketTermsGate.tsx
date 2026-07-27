"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/ui/client";
import { Icon } from "@/components/Icon";
import { MARKET_TERMS, MARKET_TERMS_VERSION, CAUTION_HEADING } from "@/lib/market/terms";

type TermsSection = (typeof MARKET_TERMS)[number];

/** Exported so the test can assert it still matches something. */
/**
 * Re-exported for callers that already import from this component. The pattern
 * itself lives in `lib/market/terms.ts`, next to the text it classifies —
 * there were two hand-synced copies of it, and they drifted.
 */
export { CAUTION_HEADING } from "@/lib/market/terms";

/**
 * X8.1 — the participation agreement, as a gate.
 *
 * The SOW's wording is the spec: "This is a signup gate, not a buried clause."
 * So three things are deliberate and should survive any redesign:
 *
 * 1. **The risk section is rendered in the same type size as the benefits**, in
 *    the caution treatment, above the button. X8.3 accepts a real residual risk
 *    — a thin route plus a known ship can de-anonymise a negotiation — and a
 *    firm that would decline after understanding that must be able to decline
 *    BEFORE signing it.
 * 2. **Accept is not reachable until the terms have been scrolled to the end.**
 *    Not a dark pattern in reverse — the button is visible and explains itself
 *    the whole time. It is the smallest honest guarantee that the text was in
 *    front of the person who accepted it.
 * 3. **The version is submitted with the acceptance.** The route 409s a stale
 *    one, so a tab left open across a terms change cannot accept text nobody
 *    is showing any more.
 */

interface ConsentState {
  accepted_at: string | null;
  terms_version: string;
  /** Shape from `lib/market/participation.ts` — the module returns facts and
   *  this surface writes the copy, so the rule has one home and the wording
   *  has another. */
  market_access: { allowed: boolean; inbox_connected: boolean; terms_accepted: boolean };
}

/** The unmet half, in the order a firm can act on it: sign, then connect. */
function accessGap(a: ConsentState["market_access"]): string | null {
  if (a.allowed) return null;
  if (!a.terms_accepted) return "The participation agreement has not been accepted yet.";
  if (!a.inbox_connected) {
    return "The market plane is give-to-get: connect an ingesting inbox and it opens. There is no volume quota.";
  }
  return "The market plane is not readable yet.";
}

export function MarketTermsGate({ isOwner, onAccepted }: { isOwner: boolean; onAccepted?: () => void }) {
  const [state, setState] = useState<ConsentState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [readToEnd, setReadToEnd] = useState(false);
  const live = useRef(true);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  /* True on mount, not only false on cleanup. StrictMode double-invokes and
     PRESERVES refs, so a cleanup-only guard latches false and every response is
     discarded — this page rendered "Loading…" forever in dev. Six other
     components in this tree already had the correct form. */
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const load = useCallback(async () => {
    try {
      const r = await api<ConsentState>("/api/market/consent");
      if (live.current) { setState(r); setError(null); }
    } catch (e) {
      if (live.current) setError(e instanceof ApiError ? `${e.status} — ${e.message}` : String(e));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  /* Also fires when the terms are short enough not to scroll — otherwise a
     large screen would leave Accept permanently unreachable. */
  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 24) setReadToEnd(true);
  }, []);
  useEffect(() => {
    const el = scrollRef.current;
    if (el && el.scrollHeight <= el.clientHeight + 24) setReadToEnd(true);
  }, [state]);

  const accept = useCallback(async () => {
    setBusy(true);
    try {
      await api("/api/market/consent", {
        method: "POST",
        body: JSON.stringify({ accept: true, terms_version: MARKET_TERMS_VERSION }),
      });
      await load();
      onAccepted?.();
    } catch (e) {
      if (live.current) {
        setError(
          e instanceof ApiError && e.status === 409
            ? "The agreement changed while this page was open. Reload and read the current version before accepting."
            : e instanceof ApiError ? `${e.status} — ${e.message}` : String(e),
        );
      }
    } finally {
      if (live.current) setBusy(false);
    }
  }, [load, onAccepted]);

  if (!state) {
    // A failed load must not look like "no agreement to sign". This is the
    // gate's own instance of the class it exists to prevent: an empty state
    // asserting absence when it means failure.
    if (error) {
      return (
        <div className="card" style={{ maxWidth: 760 }}>
          <div className="card-t">
            <Icon name="shield" />
            <span>Market participation agreement</span>
            <span className="chip warn">Could not load</span>
          </div>
          <div className="note" role="alert" style={{ marginTop: 10, color: "var(--ink-err)" }}>
            {error}
          </div>
          <div style={{ marginTop: 12 }}>
            <button className="btn ghost" onClick={() => void load()}>Try again</button>
          </div>
        </div>
      );
    }
    return null;
  }

  /* Accepted, but to WHICH text? `market_access.terms_accepted` is
     version-pinned server-side, so when it is false while `accepted_at` is set,
     the firm signed a superseded version. Showing "Accepted" there — beside a
     red "not accepted yet" — asserted a signature on text nobody has seen, and
     hid the only control that could fix it. */
  const supersededConsent = Boolean(state.accepted_at) && !state.market_access.terms_accepted;

  if (state.accepted_at && !supersededConsent) {
    return (
      <div className="card" style={{ maxWidth: 760 }}>
        <div className="card-t">
          <Icon name="check" />
          <span>Market participation</span>
          <span className="chip good">Accepted</span>
          <span className="r">{state.terms_version}</span>
        </div>
        <div className="note" style={{ marginTop: 10 }}>
          Accepted {new Date(state.accepted_at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}.
          {state.market_access.allowed ? (
            <> Your firm reads the shared market plane.</>
          ) : (
            <> <span style={{ color: "var(--ink-err)" }}>{accessGap(state.market_access)}</span></>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="card" style={{ maxWidth: 760 }}>
      <div className="card-t">
        <Icon name="shield" />
        <span>Market participation agreement</span>
        <span className="chip warn">{supersededConsent ? "Updated — needs re-accepting" : "Not accepted"}</span>
        <span className="r">{MARKET_TERMS_VERSION}</span>
      </div>

      {supersededConsent ? (
        <div className="note" style={{ marginTop: 10, color: "var(--ink-err)" }}>
          Your firm accepted an earlier version of this agreement. Market-plane access is
          paused until an owner accepts the current one — what changed is in the text below.
        </div>
      ) : null}

      <p className="sub" style={{ marginTop: 10, marginBottom: 12 }}>
        Navore pools what your desks hear into a shared market picture. Your firm reads it
        because your firm feeds it. Who contributed a given datum is never shared — the
        trade information itself is, on the ladder below.
      </p>

      <div
        ref={scrollRef}
        onScroll={onScroll}
        tabIndex={0}
        role="region"
        aria-label="Participation agreement"
        style={{
          maxHeight: 340, overflowY: "auto", padding: "4px 14px 4px 0",
          borderTop: "1px solid var(--graphite)", borderBottom: "1px solid var(--graphite)",
        }}
      >
        {MARKET_TERMS.map((sec: TermsSection) => {
          // The sections describing what a firm GIVES UP get the caution
          // colour. Same size, same weight — only the hue differs, because
          // what is surrendered must never read quieter than what is gained.
          //
          // Matched on the heading because `TermsSection` carries no flag and
          // that file is being co-edited right now. It is fragile: rename a
          // heading and the caution styling silently disappears. So
          // `tests/market-terms.test.ts` asserts the match still finds them —
          // a rename fails the suite instead of quietly flattening the risk
          // disclosure into the same grey as the benefits.
          const caution = CAUTION_HEADING.test(sec.heading);
          return (
            <section key={sec.heading} style={{ margin: "14px 0" }}>
              <div className="eyebrow" style={{ color: caution ? "var(--ink-err)" : undefined }}>
                {sec.heading}
              </div>
              {sec.body.map((line, i) => (
                <p key={i} className="note" style={{ margin: "6px 0" }}>{line}</p>
              ))}
            </section>
          );
        })}
      </div>

      {error ? (
        <div className="note" role="alert" style={{ marginTop: 10, color: "var(--ink-err)" }}>{error}</div>
      ) : null}

      <div style={{ marginTop: 14, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <button
          className="btn ghost"
          aria-disabled={!isOwner || !readToEnd || busy}
          aria-describedby="terms-accept-why"
          style={!isOwner || !readToEnd || busy ? { opacity: 0.55, cursor: "not-allowed" } : undefined}
          onClick={() => { if (isOwner && readToEnd && !busy) void accept(); }}
        >
          {busy ? "Recording…" : supersededConsent ? "Accept the updated agreement" : "Accept on behalf of the firm"}
        </button>
        <span id="terms-accept-why" className="note" role="status" aria-live="polite">
          {!isOwner
            ? "An owner of the firm must accept this."
            : !readToEnd
              ? "Read to the end of the agreement first."
              : "Recorded against your firm, with your name and this version."}
        </span>
      </div>
    </div>
  );
}
