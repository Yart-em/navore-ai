"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "./Icon";
import { freshnessStep, shortAge, fmtPct, isThin } from "@/lib/ui/format";

/**
 * F12 primitives. Two of these are non-negotiable per the SOW:
 *   - every displayed number carries its provenance (sourced | assumed | you)
 *   - every number, entity link and derived fact carries a one-tap
 *     "this is wrong" affordance that opens a supersede proposal
 * If a number renders without one of those, the schema capability is wasted.
 */

export type Provenance = "src" | "asm" | "you";

const PV_TITLE: Record<Provenance, string> = {
  src: "sourced from the evidence ledger",
  asm: "assumed — no source behind this",
  you: "your value — differs from the estimate",
};

/**
 * The chip carries its LABEL, not just a colour: an unlabelled dot is a colour
 * code the desk has to memorise, and colour alone is not an accessible signal.
 * This is the one place monospace is allowed — the deliberate ledger signature.
 */
export function Pv({ kind }: { kind: Provenance }) {
  return (
    <i className={`pv ${kind}`} title={PV_TITLE[kind]} aria-label={PV_TITLE[kind]} role="img">
      {kind}
    </i>
  );
}

/**
 * The correction affordance. A tap does NOT mutate anything client-side — it
 * raises a typed proposal, because a correction is evidence about the world,
 * not a UI state change.
 */
export function WrongTap({ subject, onFlag }: { subject: string; onFlag: (subject: string) => void }) {
  return (
    <button
      className="wrong"
      title={`Flag "${subject}" as wrong`}
      aria-label={`Flag ${subject} as wrong`}
      onClick={(e) => { e.stopPropagation(); onFlag(subject); }}
    >
      <Icon name="flag" />
    </button>
  );
}

/** A number with its provenance and its correction tap — the house unit. */
export function Figure({
  value, pv, subject, onFlag, className = "",
}: { value: string; pv?: Provenance; subject: string; onFlag?: (s: string) => void; className?: string }) {
  return (
    <span className={`num ${className}`.trim()}>
      {value}
      {pv ? <> <Pv kind={pv} /></> : null}
      {onFlag ? <WrongTap subject={subject} onFlag={onFlag} /> : null}
    </span>
  );
}

/**
 * ONE clock for the whole page, not one per Age.
 *
 * A board can carry hundreds of rows; a per-component interval would mean
 * hundreds of timers and visibilitychange listeners doing identical work. This
 * is a single module-level interval that only runs while something is
 * subscribed, plus a tab-focus catch-up so a backgrounded tab (where browsers
 * throttle timers) corrects itself the moment it is looked at again.
 */
let clockTimer: number | null = null;
const clockSubs = new Set<() => void>();

function startClock(): void {
  if (clockTimer !== null || typeof window === "undefined") return;
  const fire = () => clockSubs.forEach((f) => f());
  clockTimer = window.setInterval(fire, 60_000);
  document.addEventListener("visibilitychange", onVisible);
}
function onVisible(): void {
  if (document.visibilityState === "visible") clockSubs.forEach((f) => f());
}
function stopClock(): void {
  if (clockTimer === null) return;
  window.clearInterval(clockTimer);
  clockTimer = null;
  document.removeEventListener("visibilitychange", onVisible);
}

/** Returns a `now` that actually advances. */
function useNow(pinned?: Date): Date {
  const [now, setNow] = useState<Date>(() => pinned ?? new Date());
  useEffect(() => {
    if (pinned) return;
    const bump = () => setNow(new Date());
    clockSubs.add(bump);
    startClock();
    return () => { clockSubs.delete(bump); if (clockSubs.size === 0) stopClock(); };
  }, [pinned]);
  return pinned ?? now;
}

/**
 * Age that fades down the gray ramp as it gets older (the ramp IS the signal).
 *
 * The clock must actually ADVANCE. An earlier attempt pinned `now` at mount to
 * keep render pure — which re-froze the ramp it was written to unfreeze: the
 * tick re-rendered, but the timestamp never moved, so every row read its
 * mount-time value forever. `useNow` holds the current time in state and the
 * shared clock replaces it, so re-render and re-read happen together.
 */
export function Age({ iso, now }: { iso: string | null | undefined; now?: Date }) {
  const at = useNow(now);              // a pinned `now` (tests/SSR) stays pinned
  const step = freshnessStep(iso, at);
  return (
    <span className={`num fresh-${step}`} title={iso ?? "no timestamp"}>
      {shortAge(iso, at)}
    </span>
  );
}

/** Confidence as width + corroboration as colour; thin evidence reads gray. */
export function Confidence({ score, nSources }: { score: number | null; nSources: number | null }) {
  const thin = isThin(nSources);
  const pct = typeof score === "number" && Number.isFinite(score) ? Math.min(Math.max(score, 0), 1) : 0;
  const label = `${fmtPct(score)} confidence from ${nSources ?? 0} logical source${nSources === 1 ? "" : "s"}`;
  return (
    <span className={`conf${thin ? " thin" : ""}`} title={label}>
      <span className="track"><span className="fill" style={{ width: `${pct * 100}%` }} /></span>
      <span className="num" style={{ fontSize: 11, color: "var(--fog)" }}>{fmtPct(score)}</span>
      {thin ? <span className="chip" style={{ fontSize: 9.5 }}>single source</span> : null}
    </span>
  );
}

export function Empty({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="empty">
      <b>{title}</b>
      {children ? <div style={{ marginTop: 8 }}>{children}</div> : null}
    </div>
  );
}

export function ErrorBanner({ error }: { error: string }) {
  const hint = /tenant_id claim/i.test(error)
    ? " — the Supabase custom access token hook needs to add tenant_id to the JWT (a deployment step, see lib/read-auth.ts)."
    : "";
  return (
    <div className="banner err" role="alert">
      <Icon name="shield" />
      <span>{error}{hint}</span>
    </div>
  );
}

/** Small toast for actions that produce no page change (flag raised, copied). */
export function useToast() {
  const [msg, setMsg] = useState<string | null>(null);
  const timer = useRef<number | null>(null);
  // Stable identity: an inline closure invalidated every useCallback that
  // depends on it, making those memos no-ops.
  const toast = useCallback((m: string) => {
    setMsg(m);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => { setMsg(null); timer.current = null; }, 2600);
  }, []);
  useEffect(() => () => { if (timer.current !== null) window.clearTimeout(timer.current); }, []);
  const node = msg ? <div className="toast" role="status">{msg}</div> : null;
  return { toast, node };
}
