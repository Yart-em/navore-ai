"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/ui/client";
import { Icon } from "@/components/Icon";
import { SEATS, SEAT_MEANING, type Seat } from "@/lib/ui/seats";

/**
 * First run: which side of the table, and will you connect a mailbox.
 *
 * Grounded in real products rather than invented — see `docs/onboarding-design.md`
 * for the references. Three decisions from that document are load-bearing and
 * should survive any redesign:
 *
 * **Multi-select, because a desk is often several.** Artem's constraint
 * verbatim: "sometimes they could be all three or two". VSCO's "What best
 * describes you?" and Rox's chip picker both do this; a radio list would force
 * a broker who also charters to lie on the first screen.
 *
 * **The panel beside it shows what each seat OPENS**, live, as they pick (Rox).
 * The ask was that "capabilities open for you" be visible — and every line in
 * `SEAT_MEANING` is a capability that already exists, because a promise made
 * here is the one they remember when it turns out to be false.
 *
 * **It does not block.** Mapbox gates behind a modal with Submit disabled; we
 * do not. The one thing a broker must be able to do on day one is look around.
 * A seat we guessed wrong is recoverable in ten seconds; a broker who bounced
 * at a modal is not. Skip is offered, and recorded — `onboarded_at` set with an
 * empty array is "asked and declined", which is a different state from "never
 * asked" and only the second gets prompted again.
 */

interface OnboardingState {
  known: boolean;
  /** The authenticated user id, so a local "asked and declined" can be scoped. */
  user_id: string | null;
  seats: Seat[];
  onboarded_at: string | null;
  desk_id: string | null;
  market_access: { allowed: boolean; inbox_connected: boolean; terms_accepted: boolean; determined?: boolean };
}

/**
 * Local record of "asked and declined", for a user the SERVER cannot record.
 *
 * Scoped per user id. A single browser-wide key meant broker A (no roster row)
 * skipping suppressed the screen for broker B on the same machine — and with it
 * the "your user record is not in this firm's roster — ask an owner to
 * re-invite you" banner, which is the only place that sentence appears. B would
 * have been dropped into a product that silently cannot save anything for them.
 */
export const skipKey = (userId: string) => `navore.onboarding.skipped.${userId}`;

export function Onboarding({ onDone }: { onDone: () => void }) {
  const [state, setState] = useState<OnboardingState | null>(null);
  const [picked, setPicked] = useState<Seat[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const known = state?.known ?? false;
  const userId = state?.user_id ?? null;
  const live = useRef(true);
  /*
   * `onDone` in a ref, NOT in `load`'s dependency array.
   *
   * `app/page.tsx` passes `onDone={() => setNeedsOnboarding(false)}` — a fresh
   * arrow on every Page render. With `onDone` as a dependency, `load` was a new
   * function on every Page render, the effect re-ran, and `setPicked(r.seats)`
   * WIPED whatever the broker had ticked. Concretely: they tick Owner and
   * Charterer, the thread list or the unread-badge fetch resolves, Page
   * re-renders, and their selection reverts to what the server had — plus a
   * duplicate GET. Not an infinite loop today only because Onboarding's own
   * state does not re-render Page; it is one render-source away from being one.
   */
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const load = useCallback(async () => {
    try {
      const r = await api<OnboardingState>("/api/onboarding");
      if (!live.current) return;
      // A user we already asked, whose answer the roster cannot hold.
      if (!r.known && r.user_id) {
        let skipped = false;
        try { skipped = window.localStorage.getItem(skipKey(r.user_id)) === "1"; } catch { skipped = false; }
        if (skipped) { doneRef.current(); return; }
      }
      setState(r);
      setPicked(r.seats ?? []);
      setError(null);
    } catch (e) {
      if (!live.current) return;
      // A failed load must not silently skip onboarding — but it must not trap
      // the user either. Show the error and let them continue.
      setError(e instanceof ApiError ? `${e.status} — ${e.message}` : String(e));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const save = useCallback(async (seats: Seat[]) => {
    /*
     * Skipping with nothing to save does not need the server's permission.
     *
     * This route used to POST regardless, take the 404 that a user with no
     * roster row always gets, set `error`, and never call `onDone()` — with
     * Continue already disabled for the same reason. Both buttons dead-ended
     * and a reload replayed it, so the one user who most needs to look around
     * before finding an owner was the one permanently locked out of the
     * product. There is no state to persist for an empty selection by a user
     * we cannot write to, so we let them in.
     */
    if (seats.length === 0 && !known) {
      /*
       * Remembered LOCALLY, because the server cannot remember it: the POST
       * 404s for a user with no roster row, so `onboarded_at` can never be
       * written and the page gate (`onboarded_at == null`) re-asks on every
       * reload — forever. The docstring above calls that state "asked and
       * declined" and says only "never asked" gets prompted again; without
       * this, the one user who cannot be recorded was the one asked every
       * single time. It is scoped to the browser, which is the right scope
       * for a preference we are not allowed to persist.
       */
      // No user id means we cannot scope the record, and an unscoped one would
      // suppress the screen for the next person on this machine. Ask again.
      if (userId) {
        try { window.localStorage.setItem(skipKey(userId), "1"); } catch { /* private mode: ask again, do not crash */ }
      }
      onDone();
      return;
    }
    setBusy(true);
    try {
      await api("/api/onboarding", { method: "POST", body: JSON.stringify({ seats }) });
      // The server can remember from here on; drop the local stand-in so it
      // cannot outlive its reason.
      if (userId) {
        try { window.localStorage.removeItem(skipKey(userId)); } catch { /* nothing to clean up */ }
      }
      onDone();
    } catch (e) {
      if (live.current) setError(e instanceof ApiError ? `${e.status} — ${e.message}` : String(e));
    } finally {
      if (live.current) setBusy(false);
    }
  }, [known, userId]);

  if (!state) {
    return error ? (
      <div className="pad" style={{ maxWidth: 760 }}>
        <div className="banner err" role="alert" style={{ borderRadius: 10, display: "block" }}>
          {error}{" "}
          <button className="btn quiet" onClick={onDone}>Continue anyway</button>
        </div>
      </div>
    ) : null;
  }

  return (
    <OnboardingScreen
      state={state}
      picked={picked}
      busy={busy}
      error={error}
      onToggle={(s) => setPicked((p) => (p.includes(s) ? p.filter((x) => x !== s) : [...p, s]))}
      onSave={(seats) => void save(seats)}
      onSkip={onDone}
    />
  );
}

/**
 * The screen, as a pure function of its state — split for the same reason as
 * `UpdateCard`, `NegotiationResult`, `PrecisionPanel`, `RevisionList` and
 * `OpsPayload`: `api()` throws 401 before it fetches, so a container can only
 * ever be rendered in its error state for a visual check, and every state worth
 * looking at is a different one.
 */
export function OnboardingScreen({
  state, picked, busy, error, onToggle, onSave, onSkip,
}: {
  state: OnboardingState;
  picked: Seat[];
  busy: boolean;
  error: string | null;
  onToggle: (s: Seat) => void;
  onSave: (seats: Seat[]) => void;
  onSkip: () => void;
}) {
  const toggle = onToggle;
  const opens = [...new Set(picked.flatMap((s) => SEAT_MEANING[s].opens))];

  return (
    <div className="scrollarea">
      <div className="pad">
        <div className="eyebrow">First run</div>
        <h1 className="wordmark" style={{ fontSize: 27, margin: "6px 0 4px" }}>
          Which side of the table are you on?
        </h1>
        <p className="sub">
          Pick every one that applies — most desks are more than one. It sets which way we
          frame a rate by <i>default</i>: whether walk-away is a floor or a ceiling. You
          change it per deal on the negotiation card, and if you pick more than one side we
          ask there rather than guessing. <b>It does not change what you are allowed to
          see.</b>
        </p>

        {!state.known ? (
          <div className="banner err" role="alert" style={{ borderRadius: 10, display: "block", maxWidth: 820 }}>
            You are signed in, but your user record is not in this firm&apos;s roster, so this
            cannot be saved. Ask an owner to re-invite you.
          </div>
        ) : null}

        <div style={{ display: "flex", gap: 20, flexWrap: "wrap", marginTop: 18, maxWidth: 980 }}>
          {/* ── the picker ─────────────────────────────────────────────── */}
          <div style={{ flex: "1 1 380px", display: "flex", flexDirection: "column", gap: 10 }}>
            {SEATS.map((s) => {
              const on = picked.includes(s);
              const m = SEAT_MEANING[s];
              return (
                <button
                  key={s}
                  className="card"
                  aria-pressed={on}
                  onClick={() => toggle(s)}
                  style={{
                    textAlign: "left", cursor: "pointer", margin: 0,
                    borderColor: on ? "var(--copper)" : undefined,
                  }}
                >
                  <div className="card-t">
                    {/* Fixed-width so selecting does not reflow the row — the
                        same shift the QA loop caught on the seat chips. */}
                    <span aria-hidden="true" style={{ display: "inline-block", width: "1.1em", color: "var(--copper)" }}>
                      {on ? "✓" : ""}
                    </span>
                    <span style={{ fontSize: 14, letterSpacing: "normal", textTransform: "none", color: on ? "var(--bone)" : "var(--silver)" }}>
                      {m.label}
                    </span>
                  </div>
                  <div className="note" style={{ marginTop: 6 }}>{m.blurb}</div>
                </button>
              );
            })}
          </div>

          {/* ── what it opens, live ────────────────────────────────────── */}
          <div style={{ flex: "1 1 320px" }}>
            <div className="card" style={{ margin: 0 }}>
              <div className="card-t"><Icon name="spark" /><span>What that opens</span></div>
              {opens.length === 0 ? (
                <div className="note" style={{ marginTop: 10, color: "var(--ink-meta)" }}>
                  Pick a seat and this fills in. Everything listed here is reachable from
                  the product today — nothing on this panel is a roadmap.
                </div>
              ) : (
                <ul style={{ margin: "10px 0 0 18px", padding: 0 }}>
                  {opens.map((o) => (
                    <li key={o} className="note" style={{ margin: "5px 0" }}>{o}</li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>

        {error ? (
          <div className="banner err" role="alert" style={{ borderRadius: 10, display: "block", marginTop: 14, maxWidth: 820 }}>
            {error}{" "}
            {/* The escape hatch existed only on the pre-load failure branch,
                which is unreachable once the GET has succeeded — so every
                save failure was a dead end on a screen whose own docstring
                says "it does not block". */}
            <button className="btn quiet" onClick={onSkip}>Continue anyway</button>
          </div>
        ) : null}

        <div style={{ marginTop: 20, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <button
            className="btn ghost"
            disabled={busy || picked.length === 0 || !state.known}
            onClick={() => onSave(picked)}
          >
            {busy ? "Saving…" : "Continue"}
          </button>
          {/* Skipping is allowed and RECORDED. An empty array with onboarded_at
              set is "asked and declined", which we must not mistake for "never
              asked" and prompt again forever. */}
          <button className="btn quiet" disabled={busy} onClick={() => onSave([])}>
            Skip — I&apos;ll set this later
          </button>
        </div>

        <ConnectStep access={state.market_access} />
      </div>
    </div>
  );
}

/**
 * The activation step that actually matters.
 *
 * Rendered from `lib/market/participation.ts` — the SAME predicate 0044's RLS
 * enforces — so this checklist and the database cannot tell the user different
 * things. Mercury's onboarding checklist is the reference: visible progress,
 * and the product reachable throughout rather than walled behind it.
 *
 * The consequence of skipping is NAMED. Without a connected inbox there is no
 * ingest, so there is no product; and under X1.7 there is no market-plane read
 * either, because it is give-to-get. A checklist that does not say what the
 * unticked box costs is decoration.
 */
function ConnectStep({ access }: { access: OnboardingState["market_access"] }) {
  const steps = [
    {
      done: access.terms_accepted,
      label: "Accept the market participation agreement",
      why: "An owner signs it once. It sets out what your inboxes contribute and when each kind of record releases.",
      href: "/admin",
      cta: "Open firm settings",
    },
    {
      done: access.inbox_connected,
      label: "Connect an inbox",
      why: "Nothing is ingested until one is connected — no shortlists, no estimates, no market read. There is no volume quota; the requirement is that the pipe is open.",
      href: "/connect",
      cta: "Connect a channel",
    },
  ];

  // `determined === false` means the check FAILED, which is not the same as
  // "not done yet" and must not be rendered as it — telling a firm with a
  // connected inbox to connect one is how a checklist loses its authority.
  const undetermined = access.determined === false;

  return (
    <div style={{ marginTop: 30, maxWidth: 820 }}>
      <div className="eyebrow" style={{ marginBottom: 10 }}>
        Two things before the product does anything
      </div>
      {undetermined ? (
        <div className="banner err" role="alert" style={{ borderRadius: 10, display: "block", marginBottom: 12 }}>
          We could not check the status of these two — the read failed. What you see below is
          not a report on your firm, so if you have already done one of them, it is still done.
        </div>
      ) : null}
      {steps.map((s) => (
        <div key={s.label} className="card">
          <div className="card-t">
            <Icon name={s.done ? "check" : "clock"} />
            <span style={{ fontSize: 14, letterSpacing: "normal", textTransform: "none", color: "var(--bone)" }}>
              {s.label}
            </span>
            <span className={undetermined ? "chip" : s.done ? "chip good" : "chip warn"}>
              {undetermined ? "unknown" : s.done ? "done" : "not yet"}
            </span>
          </div>
          <div className="note" style={{ marginTop: 8 }}>{s.why}</div>
          {!s.done ? (
            <div style={{ marginTop: 10 }}>
              <a className="btn ghost" href={s.href}>{s.cta}</a>
            </div>
          ) : null}
        </div>
      ))}
      {access.allowed ? (
        <div className="note" style={{ color: "var(--sage)" }}>
          Both done — your firm reads the shared market plane.
        </div>
      ) : null}
    </div>
  );
}
