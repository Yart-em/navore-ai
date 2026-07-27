"use client";

import { useCallback, useEffect, useState } from "react";
import { Shell, type ThreadSummary, type ViewKey } from "@/components/Shell";
import { ThreadView, type Turn } from "@/components/ThreadView";
import { InboxView } from "@/components/InboxView";
import { TonnageView } from "@/components/TonnageView";
import { UpdatesView } from "@/components/UpdatesView";
import { NegotiationView } from "@/components/NegotiationView";
import type { Seat } from "@/lib/ui/seats";
import { PrecisionView } from "@/components/PrecisionView";
import { SignIn } from "@/components/SignIn";
import { Onboarding } from "@/components/Onboarding";
import { useToast } from "@/components/Primitives";
import { api, ApiError, currentSession, isConfigured, supabaseBrowser } from "@/lib/ui/client";
import { loadMe, forgetMe } from "@/lib/ui/me";

/**
 * F12 product surface. Chat-first: threads lead the rail, and matching /
 * negotiation / estimation are kinds of thread rather than separate sections.
 * Inbox and Tonnage are the two standing views alongside them.
 */
export default function App() {
  const [ready, setReady] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  /**
   * `null` = not asked yet (still loading), `false` = has been asked.
   *
   * Three states, not two: "never asked" and "asked and skipped" are different,
   * and only the first should show the screen. `/api/onboarding` distinguishes
   * them with `onboarded_at`, which is set even when the seat list is empty.
   */
  const [needsOnboarding, setNeedsOnboarding] = useState<boolean | null>(null);
  const [seats, setSeats] = useState<Seat[]>([]);
  const [view, setView] = useState<ViewKey>("threads");
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [active, setActive] = useState<string | null>(null);
  /** Turns per thread, held ABOVE the per-thread remount so an in-flight reply
   *  is not lost when the user switches away and back. */
  const [turnsByThread, setTurnsByThread] = useState<Record<string, Turn[]>>({});
  const onTurns = useCallback((threadId: string, update: (prev: Turn[]) => Turn[]) => {
    setTurnsByThread((m) => ({ ...m, [threadId]: update(m[threadId] ?? []) }));
  }, []);
  const { toast, node: toastNode } = useToast();
  /** Unread watcher updates, for the rail badge. Cheap: the list endpoint is
   *  already RLS-scoped and capped, and the view refetches its own data. */
  const [updatesCount, setUpdatesCount] = useState(0);
  /** Bumped to force a badge refetch after the Updates view marks rows read. */
  const [countNonce, setCountNonce] = useState(0);

  useEffect(() => {
    let live = true;
    void (async () => {
      const s = await currentSession();
      if (!live) return;
      setSignedIn(Boolean(s));
      setReady(true);
    })();
    return () => { live = false; };
  }, []);

  /**
   * Load the rail.
   *
   * `threads` was only ever appended to by `newThread`, so every reload showed
   * an empty rail while the threads sat in the database — the list endpoint has
   * existed since copilot shipped it and nothing here called it. The third
   * instance this session of two correct halves with a dead join.
   */
  useEffect(() => {
    if (!signedIn) { setNeedsOnboarding(null); setSeats([]); return; }
    let live = true;
    void (async () => {
      try {
        const r = await api<{ onboarded_at: string | null; seats?: Seat[] }>("/api/onboarding");
        if (!live) return;
        setNeedsOnboarding(r.onboarded_at == null);
        // The seats are carried out of the call we were ALREADY making. This
        // is what stops `users.seats` being a write-only column: without it
        // onboarding promises to frame rates by seat and nothing reads it.
        setSeats(Array.isArray(r.seats) ? r.seats : []);
      } catch {
        // Never TRAP a signed-in broker behind a failed onboarding check —
        // the product is more use than the questionnaire. Seats stay empty,
        // which `defaultActingFor` reads as "no default" — it asks rather
        // than guessing a side.
        if (live) setNeedsOnboarding(false);
      }
    })();
    return () => { live = false; };
  }, [signedIn]);

  useEffect(() => {
    if (!signedIn) return;
    let live = true;
    void (async () => {
      try {
        const r = await api<{ threads: ThreadSummary[] }>("/api/chat/threads?limit=100");
        if (!live) return;
        setThreads(r.threads ?? []);
        // Do NOT auto-select: opening someone's most recent negotiation because
        // they loaded the page is a decision the app should not make for them.
      } catch (e) {
        if (live) toast(e instanceof ApiError ? `Could not load threads: ${e.status} — ${e.message}` : String(e));
      }
    })();
    return () => { live = false; };
  }, [signedIn, toast]);

  /**
   * A correction is evidence about the world, not a UI state change: the tap
   * raises a typed proposal. Until the supersede endpoint ships it is reported
   * honestly as not-yet-routed rather than silently swallowed — the one thing a
   * correction affordance must never do is look like it worked when it did not.
   */
  /** An expired token must send the user back to the gate, not strand them
   *  behind a permanent red banner with no way out. */
  useEffect(() => {
    const db = supabaseBrowser();
    if (!db) return;
    const { data } = db.auth.onAuthStateChange((_e, session) => {
      if (!session) forgetMe();          // the next user must not inherit this desk
      setSignedIn(Boolean(session));
    });
    return () => data.subscription.unsubscribe();
  }, []);

  /** A P&C claim is one-way, so the rail only ever needs to learn `true`. */
  const onThreadPrivate = useCallback((threadId: string) => {
    setThreads((ts) => ts.map((t) => (t.id === threadId ? { ...t, private: true } : t)));
  }, []);

  useEffect(() => {
    if (!signedIn) return;
    let live = true;
    void (async () => {
      try {
        const r = await api<{ count: number }>("/api/data/updates?unread=1&count_only=1");
        if (live) setUpdatesCount(r.count ?? 0);
      } catch { /* a missing badge is not worth a toast — the view reports it */ }
    })();
    return () => { live = false; };
  }, [signedIn, view, countNonce]);

  const onFlag = useCallback((subject: string) => {
    toast(`Flagged: ${subject} — correction queue lands with the supersede endpoint`);
  }, [toast]);

  const newThread = useCallback(async () => {
    try {
      /**
       * Stamp the acting user's desk on the thread.
       *
       * `/api/chat/threads` has accepted and validated `desk_id` since 0032;
       * this surface never sent one, so every thread created through the
       * product was desk-NULL — `loadProfileDigest` got a null desk and Layer 1
       * of the visibility model could not fire. Both halves were individually
       * correct and the join was dead.
       *
       * Omitted rather than nulled when unknown: `desk_id: null` and an absent
       * key mean the same thing to the route, but sending a field we could not
       * resolve invites someone to read it as "confirmed deskless".
       */
      const me = await loadMe();
      const r = await api<{ thread: { id: string; title: string | null; kind: string } }>(
        "/api/chat/threads",
        {
          method: "POST",
          body: JSON.stringify({
            kind: "adhoc",
            title: "New thread",
            ...(me?.desk_id ? { desk_id: me.desk_id } : {}),
          }),
        },
      );
      setThreads((t) => [{ id: r.thread.id, title: r.thread.title, kind: r.thread.kind }, ...t]);
      setActive(r.thread.id);
      setView("threads");
    } catch (e) {
      toast(e instanceof ApiError ? `Could not open thread: ${e.status} — ${e.message}` : String(e));
    }
  }, [toast]);

  if (!ready) return <div style={{ padding: 40, color: "var(--ink-meta)" }}>Loading…</div>;
  if (!isConfigured() || !signedIn) return <SignIn />;
  // Held until the check resolves, so the cockpit does not flash up and get
  // replaced by a first-run screen a beat later.
  if (needsOnboarding === null) return <div style={{ padding: 40, color: "var(--ink-meta)" }}>Loading…</div>;
  if (needsOnboarding) return <Onboarding onDone={() => setNeedsOnboarding(false)} />;

  const activeTitle = threads.find((t) => t.id === active)?.title ?? "New thread";

  return (
    <>
      <Shell
        view={view}
        onView={setView}
        threads={threads}
        activeThread={active}
        onThread={setActive}
        onNewThread={() => void newThread()}
        updatesCount={updatesCount}
      >
        {/* key={active}: a thread switch REMOUNTS the view, so one thread's turns,
            draft and errors can never render under another thread's title. */}
        {view === "threads" ? <ThreadView
            key={active ?? "none"}
            threadId={active}
            title={activeTitle}
            onFlag={onFlag}
            turns={active ? (turnsByThread[active] ?? []) : []}
            onTurns={onTurns}
            isPrivate={Boolean(threads.find((t) => t.id === active)?.private)}
            estimateId={
              // The thread says what it is about. A thread linked to an
              // estimate gets its revision ribbon; one that is not, does not.
              (() => {
                const v = threads.find((t) => t.id === active)?.linked_refs?.estimate_id;
                return typeof v === "string" ? v : null;
              })()
            }
            onPrivate={onThreadPrivate}
          /> : null}
        {view === "inbox" ? <InboxView onFlag={onFlag} /> : null}
        {view === "tonnage" ? <TonnageView onFlag={onFlag} /> : null}
        {view === "updates" ? <UpdatesView onFlag={onFlag} onCountChanged={() => setCountNonce((n) => n + 1)} /> : null}
        {view === "negotiation" ? <NegotiationView onFlag={onFlag} seats={seats} /> : null}
        {view === "precision" ? <PrecisionView /> : null}
      </Shell>
      {toastNode}
    </>
  );
}
