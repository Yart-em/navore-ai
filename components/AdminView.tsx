"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, currentSession } from "@/lib/ui/client";
import { Age, Empty, ErrorBanner, useToast } from "@/components/Primitives";
import { Icon } from "@/components/Icon";
import { MarketTermsGate } from "@/components/MarketTermsGate";
import type { Role } from "@/lib/admin/roles";

/**
 * /admin — the desk roster and the desk-visibility boundary (SOW F13).
 *
 * The screen exists because 0027 shipped a confidentiality gate that nothing
 * could open, and a gate whose state only a DBA can read is a gate nobody
 * trusts. The one question this page has to answer, at a glance, is: **which
 * of our desks can currently see anything derived from the others?**
 *
 * So the visibility list is not a settings sub-page. It leads, it names every
 * desk (including the ones that are off — absence of a row is a real state and
 * must be shown as one), and it prints the recorded reason next to every desk
 * that is on. A reason recorded in a database and never surfaced is the same
 * as no reason at all.
 */

export interface DeskRow { id: string; name: string; created_at: string }
export interface UserRow { id: string; desk_id: string | null; role: Role; created_at: string }
export interface VisRow {
  desk_id: string;
  sibling_layer: boolean;
  min_rows: number;
  enabled_by: string | null;
  /** Resolved server-side for owners only. A user UUID nobody can resolve six
   *  months later is the same failure as a reason nobody recorded. */
  enabled_by_email?: string | null;
  enabled_reason: string | null;
  updated_at: string | null;
}
export interface AdminPayload {
  users: UserRow[];
  desks: DeskRow[];
  desk_visibility?: VisRow[];
}

/** Turning the layer ON is a confidentiality decision; the API rejects it
 *  without a reason of this length, so the form must ask for one BEFORE the
 *  request rather than surfacing a 400 the user cannot act on. */
const MIN_REASON = 8;

/**
 * The container: auth, fetching, and the write. Split from the list below so
 * the list is a pure function of its props — which is the only way it can be
 * rendered in isolation for a visual check, and the only way its states (no
 * desks, one desk, layer on with a reason, layer on with the reason missing)
 * can be looked at without standing up a tenant.
 */
export function AdminView() {
  const [data, setData] = useState<AdminPayload | null>(null);
  const [meId, setMeId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Desk id whose enable-form is open. Only one at a time: this is a decision,
   *  not a bulk edit, and a screen full of half-filled reasons invites paste. */
  const [opening, setOpening] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const { toast, node: toastNode } = useToast();

  /**
   * Monotonic sequence + liveness, the same guard ConnectView carries.
   *
   * Two writes in flight is not hypothetical here: `busy` is per-desk, so
   * before this a second desk's button stayed live during the first request.
   * The reads that follow each write then raced, and a read issued BEFORE a
   * write could land after it — repainting the card with the pre-change state.
   * The resurrected value is a confidentiality setting, so a stale "Own desk
   * only" would be the UI asserting the boundary is shut when it is open.
   */
  const seq = useRef(0);
  const live = useRef(true);
  /* True on mount, not only false on cleanup. StrictMode double-invokes and
     PRESERVES refs, so a cleanup-only guard latches false and every response is
     discarded — this page rendered "Loading…" forever in dev. Six other
     components in this tree already had the correct form. */
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const r = await api<AdminPayload>("/api/admin");
      if (!live.current || mine !== seq.current) return;   // superseded
      setData(r);
      setError(null);
    } catch (e) {
      if (!live.current || mine !== seq.current) return;
      setError(e instanceof ApiError ? `${e.status} — ${e.message}` : String(e));
    }
  }, []);

  useEffect(() => {
    void currentSession().then((s) => { if (live.current) setMeId(s?.user.id ?? null); });
    void load();
  }, [load]);

  const me = useMemo(
    () => (meId ? data?.users.find((u) => u.id === meId) ?? null : null),
    [data, meId],
  );
  /**
   * The GET endpoint has no role check — every member can read the roster
   * through RLS, and that is intentional. So this flag governs what the page
   * OFFERS, never what it protects: the server re-checks `owner` on every
   * write. Hiding a button is a courtesy, not a boundary.
   */
  const isOwner = me?.role === "owner";
  /** Signed in, but not in this firm's roster — distinct from "no desk yet". */
  const unidentified = meId !== null && data !== null && me === null;

  const visByDesk = useMemo(() => {
    const m = new Map<string, VisRow>();
    for (const v of data?.desk_visibility ?? []) m.set(v.desk_id, v);
    return m;
  }, [data]);

  const nameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const d of data?.desks ?? []) m.set(d.id, d.name);
    return m;
  }, [data]);

  const setVisibility = useCallback(
    async (deskId: string, on: boolean, why?: string) => {
      setBusy(deskId);
      try {
        await api("/api/admin", {
          method: "POST",
          body: JSON.stringify({
            action: "set_desk_visibility",
            desk_id: deskId,
            sibling_layer: on,
            ...(on ? { reason: why } : {}),
          }),
        });
        setOpening(null);
        setReason("");
        // Re-read rather than patching local state: `enabled_by` and
        // `updated_at` are written by the server, and a row that shows a
        // reason the server never stored would be worse than a slower page.
        await load();
        toast(on ? `Sibling layer ON for ${nameById.get(deskId) ?? "desk"}` : `Sibling layer OFF for ${nameById.get(deskId) ?? "desk"}`);
      } catch (e) {
        toast(e instanceof ApiError ? `Could not save: ${e.status} — ${e.message}` : String(e));
      } finally {
        if (live.current) setBusy(null);
      }
    },
    [load, nameById, toast],
  );

  if (error) {
    return <div className="pad"><ErrorBanner error={error} /></div>;
  }
  if (!data) return <div className="pad" style={{ color: "var(--ink-meta)" }}>Loading…</div>;

  return (
    <>
      <DeskVisibilityList
        desks={data.desks}
        users={data.users}
        visByDesk={visByDesk}
        isOwner={isOwner}
        myDeskId={me?.desk_id ?? null}
        unidentified={unidentified}
        busy={busy}
        opening={opening}
        reason={reason}
        onReason={setReason}
        onOpen={(id) => { setOpening(id); setReason(""); }}
        onSet={(id, on, why) => void setVisibility(id, on, why)}
      />
      {toastNode}
    </>
  );
}

export function DeskVisibilityList({
  desks, users, visByDesk, isOwner, myDeskId, unidentified, busy, opening, reason,
  onReason, onOpen, onSet,
}: {
  desks: DeskRow[];
  users: UserRow[];
  visByDesk: Map<string, VisRow>;
  isOwner: boolean;
  /** The viewer's own desk. Non-owners see only this one — see below. */
  myDeskId: string | null;
  /** Signed in, but absent from the roster: we know neither their desk nor
   *  their role, so nothing on this page is safe to assert. */
  unidentified: boolean;
  busy: string | null;
  opening: string | null;
  reason: string;
  onReason: (s: string) => void;
  onOpen: (deskId: string | null) => void;
  onSet: (deskId: string, on: boolean, reason?: string) => void;
}) {
  /**
   * A non-owner CANNOT read another desk's visibility row (0031), so an absent
   * row means "not visible to you", not "off". Rendering every desk to them
   * would print "Own desk only" beside desks that are actually on — the page
   * would state, confidently, something it has no way to know. Show them the
   * one row they are entitled to and say plainly that the rest is not theirs.
   */
  const shown = unidentified ? [] : isOwner ? desks : desks.filter((d) => d.id === myDeskId);
  /* The form appears below the button that opened it; without this a keyboard
     user has to tab back through every preceding card to reach the field they
     just asked for. */
  const fieldRef = useRef<HTMLTextAreaElement | null>(null);
  /** The card whose form was last open, so focus can go back to the control
   *  that opened it rather than falling to <body> when the form unmounts. */
  const returnRef = useRef<string | null>(null);
  useEffect(() => {
    if (opening) {
      returnRef.current = opening;
      fieldRef.current?.focus();
      return;
    }
    // Closing (Cancel, or a successful save): the focused element is being
    // removed, and a keyboard user would otherwise be returned to the top of
    // the document with no indication of where they were.
    const back = returnRef.current;
    returnRef.current = null;
    if (back) document.getElementById(`desk-action-${back}`)?.focus();
  }, [opening]);
  const onCount = shown.filter((d) => visByDesk.get(d.id)?.sibling_layer).length;

  return (
    /* No `.scrollarea` here: it is `flex: 1` and only works inside `.main`'s
       fixed-height flex column. /admin renders standalone under <body>, so the
       page scrolls on the body — correct for a settings page, and the class
       would have been decoration implying otherwise. */
    <div>
      <div className="pad">
        <a href="/app" className="btn quiet" style={{ marginLeft: -10, marginBottom: 8, display: "inline-flex", gap: 6 }}>
          <Icon name="chev" className="ic back-chev" />
          <span>Back to threads</span>
        </a>
        <div className="eyebrow">Firm settings</div>
        <h1 className="wordmark" style={{ fontSize: 27, margin: "6px 0 4px" }}>Desks &amp; market</h1>
        <p className="sub">
          Desks inside one firm often compete for the same cargo. By default a desk sees
          only its own book. Where that is not the intent, a desk can be given a{" "}
          <b style={{ color: "var(--bone)", fontWeight: 500 }}>sibling layer</b>:
          de-identified, coarsened signals derived from the firm&apos;s other desks —
          used for reasoning and pointers, never quotable and never attributed to a
          named desk, counterparty or fixture.
        </p>

        {/* An owner setting this today is recording an intention, not changing
            what the assistant says: the gate and its rules are live, the
            retrieval that consults them is not. Saying so is the whole point —
            an owner who believes they have made an effective disclosure
            decision, and has not, has been misled in the direction that
            matters. Delete this banner when retrieval reads the gate. */}
        <div className="banner" role="note" style={{ marginBottom: 16, display: "block", maxWidth: 760 }}>
          <b style={{ color: "var(--bone)" }}>Not in effect yet.</b>{" "}
          <span className="note">
            The setting is recorded and enforced at the database, but nothing reads it
            yet — no sibling signal reaches any answer today, on any desk, whichever way
            this is set. Set it now if you want the intention on record; it takes effect
            when cross-desk retrieval ships.
          </span>
        </div>

        <div style={{ margin: "18px 0 26px" }}>
          {/* X8.1 leads the page. Desk-to-desk visibility is a question about
              walls INSIDE the firm; this one is about what leaves it at all,
              and answering the inner question first would be backwards. */}
          <MarketTermsGate isOwner={isOwner} />
        </div>

        {unidentified ? (
          /* `me` missing from the roster is NOT the same as "you have no desk".
             An owner whose users row is absent (created outside the invite path,
             or a tenant_id mismatch) would otherwise be told, falsely and with
             no way forward, that nobody has assigned them a desk. */
          <Empty title="We could not identify your account">
            <span className="note">
              You are signed in, but your user record is not in this firm&apos;s roster, so
              we cannot tell which desk you are on or whether you own the firm. Nothing
              here is safe to show until that is fixed — ask an owner to re-invite you.
            </span>
          </Empty>
        ) : shown.length === 0 ? (
          <Empty title={isOwner ? "No desks yet" : "You are not on a desk yet"}>
            <span className="note">
              {isOwner
                ? "An owner creates the first desk. Until then there are no siblings and nothing to decide."
                : "An owner assigns you to one. Until then there is no desk setting to show you."}
            </span>
          </Empty>
        ) : null}

        {shown.length > 0 && isOwner && !unidentified ? (
          <div className="note" style={{ marginBottom: 14 }}>
            <b className="num">{onCount}</b> of <b className="num">{shown.length}</b>{" "}
            {shown.length === 1 ? "desk has" : "desks have"} the sibling layer on.
            {shown.length === 1 ? (
              <> With a single desk it changes nothing — there are no siblings to draw from.</>
            ) : null}
          </div>
        ) : null}
        {!isOwner && !unidentified ? (
          <div className="note" style={{ marginBottom: 14 }}>
            This is your desk&apos;s setting. How the firm&apos;s other desks are configured
            is not shown to you — that is the same boundary, applied to this page.
          </div>
        ) : null}

        <div style={{ maxWidth: 760 }}>
          {shown.map((d, i) => {
            const v = visByDesk.get(d.id);
            const on = Boolean(v?.sibling_layer);
            const enabler = v?.enabled_by ? users.find((u) => u.id === v.enabled_by) : null;
            const working = busy === d.id;
            /* Any write freezes every control, not just its own card: two
               concurrent changes to the same boundary is not a thing a user
               means to do, and the reads behind them raced. */
            const anyWrite = busy !== null;
            const formOpen = opening === d.id;
            const reasonOk = reason.trim().length >= MIN_REASON;

            return (
              <div key={d.id} className={["card", "rise", i < 3 ? `d${i + 1}` : ""].filter(Boolean).join(" ")}>
                <div className="card-t">
                  <Icon name="shield" />
                  {/* The desk name is what an owner scans for, so it is not left
                      in `.card-t`'s 10px uppercase meta style — that slot is a
                      section label, and using it here put the title BELOW the
                      body copy in the visual hierarchy. */}
                  <span style={{ fontSize: 14.5, letterSpacing: "normal", textTransform: "none", color: "var(--bone)", fontWeight: 400 }}>
                    {d.name}
                  </span>
                  {/* ON is not an achievement, so it does not get the brand
                      accent. Copper reads as the desirable/attained state; the
                      state that wants an auditor's eye here is the open one. */}
                  <span className={on ? "chip warn" : "chip"}>
                    {on ? "Sibling layer on" : "Own desk only"}
                  </span>
                  <span className="r">
                    {v?.updated_at ? <>changed <Age iso={v.updated_at} /></> : "never changed"}
                  </span>
                </div>

                {on && v ? (
                  <div className="note" style={{ marginTop: 10 }}>
                    <b>Reason given:</b> {v.enabled_reason || <span style={{ color: "var(--ink-err)" }}>none recorded</span>}
                    <br />
                    <b>Turned on by:</b>{" "}
                    {v.enabled_by_email ?? (enabler ? `${enabler.role} · ${enabler.id.slice(0, 8)}` : v.enabled_by?.slice(0, 8) ?? "unknown")}
                    {" · "}
                    <b>Withheld below</b> <span className="num">{v.min_rows}</span> underlying rows
                  </div>
                ) : (
                  <div className="note" style={{ marginTop: 10 }}>
                    This desk sees only what it owns. Nothing from the firm&apos;s other
                    desks reaches its answers, in any form.
                  </div>
                )}

                {/* Enabling asks for a reason first; disabling does not ask at all.
                    The safe state must never be harder to reach than the unsafe one. */}
                {isOwner && !formOpen ? (
                  <div style={{ marginTop: 12, display: "flex", gap: 8 }}>
                    {on ? (
                      <button
                        id={`desk-action-${d.id}`}
                        className="btn ghost"
                        disabled={anyWrite}
                        onClick={() => onSet(d.id, false)}
                      >
                        {working ? "Turning off…" : "Turn off"}
                      </button>
                    ) : (
                      <button
                        id={`desk-action-${d.id}`}
                        className="btn ghost"
                        disabled={anyWrite}
                        onClick={() => onOpen(d.id)}
                      >
                        Turn on sibling layer…
                      </button>
                    )}
                  </div>
                ) : null}

                {isOwner && formOpen ? (
                  <div style={{ marginTop: 12 }}>
                    <label
                      htmlFor={`reason-${d.id}`}
                      className="eyebrow"
                      style={{ display: "block", marginBottom: 6 }}
                    >
                      Why is this desk allowed to see the others?
                    </label>
                    <div className="composer" style={{ padding: 10 }}>
                      <textarea
                        ref={fieldRef}
                        id={`reason-${d.id}`}
                        rows={2}
                        value={reason}
                        onChange={(e) => onReason(e.target.value)}
                        placeholder="e.g. Handysize and supramax desks share a book under one head — agreed with both desk heads 26 Jul"
                        aria-describedby={`reason-help-${d.id} reason-err-${d.id}`}
                      />
                    </div>
                    <div id={`reason-help-${d.id}`} className="note" style={{ marginTop: 6 }}>
                      Recorded against the desk and the audit log. Six months from now this
                      is the only thing that distinguishes a decision from an accident.
                    </div>
                    {/* A live region, not part of aria-describedby's static text:
                        changing the contents of a described-by element announces
                        nothing, so a screen-reader user typing five characters
                        heard silence and then met a button that `disabled` had
                        removed from the tab order — no error, and no way to
                        discover why they were stuck. */}
                    <div
                      id={`reason-err-${d.id}`}
                      className="note"
                      role="status"
                      aria-live="polite"
                      style={{ marginTop: 4, minHeight: "1.2em", color: "var(--ink-err)" }}
                    >
                      {reason.length > 0 && !reasonOk
                        ? `Say a little more — at least ${MIN_REASON} characters.`
                        : ""}
                    </div>
                    <div style={{ marginTop: 10, display: "flex", gap: 8 }}>
                      {/* aria-disabled, not disabled: the button stays in the tab
                          order so the reason it cannot be pressed is reachable.
                          Also .btn ghost, not .btn primary — white is reserved
                          for the one primary action on a screen, and the primary
                          action of this screen is not "open the boundary". */}
                      <button
                        className="btn ghost"
                        aria-disabled={!reasonOk || anyWrite}
                        aria-describedby={`reason-err-${d.id}`}
                        style={!reasonOk || anyWrite ? { opacity: 0.55, cursor: "not-allowed" } : undefined}
                        onClick={() => { if (reasonOk && !anyWrite) onSet(d.id, true, reason.trim()); }}
                      >
                        {working ? "Saving…" : "Turn on"}
                      </button>
                      <button
                        className="btn quiet"
                        disabled={anyWrite}
                        onClick={() => onOpen(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : null}

                {!isOwner ? (
                  <div className="note" style={{ marginTop: 12, color: "var(--ink-meta)" }}>
                    Only an owner of the firm can change this.
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
