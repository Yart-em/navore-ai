"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { api, ApiError, currentSession } from "@/lib/ui/client";
import { Age, Empty, ErrorBanner, useToast } from "@/components/Primitives";
import { Icon } from "@/components/Icon";
import { HARD_MIN_ROWS } from "@/lib/desk/coarsen";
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

  const load = useCallback(async () => {
    try {
      const r = await api<AdminPayload>("/api/admin");
      setData(r);
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? `${e.status} — ${e.message}` : String(e));
    }
  }, []);

  useEffect(() => {
    void currentSession().then((s) => setMeId(s?.user.id ?? null));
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
        setBusy(null);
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
  desks, users, visByDesk, isOwner, myDeskId, busy, opening, reason,
  onReason, onOpen, onSet,
}: {
  desks: DeskRow[];
  users: UserRow[];
  visByDesk: Map<string, VisRow>;
  isOwner: boolean;
  /** The viewer's own desk. Non-owners see only this one — see below. */
  myDeskId: string | null;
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
  const shown = isOwner ? desks : desks.filter((d) => d.id === myDeskId);
  const onCount = shown.filter((d) => visByDesk.get(d.id)?.sibling_layer).length;

  return (
    <div className="scrollarea">
      <div className="pad">
        <a href="/" className="btn quiet" style={{ marginLeft: -10, marginBottom: 8, display: "inline-flex", gap: 6 }}>
          <Icon name="chev" className="ic back-chev" />
          <span>Back to threads</span>
        </a>
        <div className="eyebrow">Firm settings</div>
        <h1 className="wordmark" style={{ fontSize: 27, margin: "6px 0 4px" }}>Desks</h1>
        <p className="sub">
          Desks inside one firm often compete for the same cargo. By default a desk sees
          only its own book. Where that is not the intent, a desk can be given a
          <i> sibling layer</i>: de-identified, coarsened signals derived from the firm&apos;s
          other desks — used for reasoning and pointers, never quotable and never
          attributed to a named desk, counterparty or fixture.
        </p>

        {shown.length === 0 ? (
          <Empty title={isOwner ? "No desks yet" : "You are not on a desk yet"}>
            <span className="note">
              {isOwner
                ? "An owner creates the first desk. Until then there are no siblings and nothing to decide."
                : "An owner assigns you to one. Until then there is no desk setting to show you."}
            </span>
          </Empty>
        ) : null}

        {shown.length > 0 && isOwner ? (
          <div className="note" style={{ marginBottom: 14 }}>
            <b className="num">{onCount}</b> of <b className="num">{shown.length}</b>{" "}
            {shown.length === 1 ? "desk has" : "desks have"} the sibling layer on.
            {shown.length === 1 ? (
              <> With a single desk it changes nothing — there are no siblings to draw from.</>
            ) : null}
          </div>
        ) : null}
        {!isOwner ? (
          <div className="note" style={{ marginBottom: 14 }}>
            This is your desk&apos;s setting. How the firm&apos;s other desks are configured
            is not shown to you — that is the same boundary, applied to this page.
          </div>
        ) : null}

        <div style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 760 }}>
          {shown.map((d, i) => {
            const v = visByDesk.get(d.id);
            const on = Boolean(v?.sibling_layer);
            const enabler = v?.enabled_by ? users.find((u) => u.id === v.enabled_by) : null;
            const working = busy === d.id;
            const formOpen = opening === d.id;
            const reasonOk = reason.trim().length >= MIN_REASON;

            return (
              <div key={d.id} className={`card rise ${i < 3 ? `d${i + 1}` : ""}`}>
                <div className="card-t">
                  <Icon name="shield" />
                  <span>{d.name}</span>
                  <span className={`chip ${on ? "copper" : ""}`} style={{ marginLeft: 10 }}>
                    {on ? "Sibling layer on" : "Own desk only"}
                  </span>
                  <span className="r">
                    {v?.updated_at ? <>changed <Age iso={v.updated_at} /></> : "never changed"}
                  </span>
                </div>

                {on ? (
                  <div className="note" style={{ marginTop: 10 }}>
                    <b>Reason given:</b> {v?.enabled_reason || <i>none recorded</i>}
                    <br />
                    <b>Turned on by:</b>{" "}
                    {enabler ? `${enabler.role} · ${enabler.id.slice(0, 8)}` : v?.enabled_by ? v.enabled_by.slice(0, 8) : "unknown"}
                    {" · "}
                    <b>Withheld below</b> <span className="num">{v?.min_rows ?? HARD_MIN_ROWS}</span> underlying rows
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
                        className="btn ghost"
                        disabled={working}
                        onClick={() => onSet(d.id, false)}
                      >
                        {working ? "Turning off…" : "Turn off"}
                      </button>
                    ) : (
                      <button
                        className="btn ghost"
                        disabled={working}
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
                        id={`reason-${d.id}`}
                        rows={2}
                        value={reason}
                        onChange={(e) => onReason(e.target.value)}
                        placeholder="e.g. Handysize and supramax desks share a book under one head — agreed with both desk heads 26 Jul"
                        aria-describedby={`reason-help-${d.id}`}
                      />
                    </div>
                    <div id={`reason-help-${d.id}`} className="note" style={{ marginTop: 6 }}>
                      Recorded against the desk and the audit log. Six months from now this
                      is the only thing that distinguishes a decision from an accident.
                      {reason.length > 0 && !reasonOk ? (
                        <>
                          {" "}
                          <span style={{ color: "var(--ink-err)" }}>
                            Say a little more — at least {MIN_REASON} characters.
                          </span>
                        </>
                      ) : null}
                    </div>
                    <div style={{ marginTop: 10, display: "flex", gap: 8 }}>
                      <button
                        className="btn primary"
                        disabled={!reasonOk || working}
                        onClick={() => onSet(d.id, true, reason.trim())}
                      >
                        {working ? "Saving…" : "Turn on"}
                      </button>
                      <button
                        className="btn quiet"
                        disabled={working}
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
