"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Icon, type IconName } from "./Icon";
import { isConfigured, currentSession, supabaseBrowser } from "@/lib/ui/client";

/**
 * The F12 shell: chat-first rail (threads lead), then Inbox and Tonnage as the
 * two standing views. Matching / negotiation / estimation are NOT nav items —
 * per the SOW they are kinds of THREAD, and their outputs render as in-stream
 * artifact cards.
 */

export type ViewKey = "threads" | "inbox" | "orders" | "vessels" | "tonnage" | "updates" | "negotiation" | "precision";

export interface ThreadSummary {
  id: string;
  title: string | null;
  kind: string;
  updated_at?: string | null;
  /** X8.2 P&C: this thread and its linked deal rows never release. One-way. */
  private?: boolean;
  /** What the thread is about. `estimate_id` is what the revision ribbon hangs
   *  on; the keys are validated on POST /api/chat/threads. */
  linked_refs?: Record<string, unknown> | null;
}

const KIND_ICON: Record<string, IconName> = {
  brief: "brief", negotiation: "chat", matching: "ship", estimate: "calc", adhoc: "chat",
};

export function Shell({
  view, onView, threads, activeThread, onThread, onNewThread, children, unreadCount, updatesCount,
}: {
  view: ViewKey;
  onView: (v: ViewKey) => void;
  threads: ThreadSummary[];
  activeThread: string | null;
  onThread: (id: string) => void;
  onNewThread: () => void;
  children: ReactNode;
  /** Omitted until read markers exist — a badge with no read state is a
   *  fabricated number, and the inbox already learned that lesson. */
  unreadCount?: number;
  /** UNREAD watcher updates. See the nav entry for why it is not the total. */
  updatesCount?: number;
}) {
  return (
    <div className="shell">
      <aside className="rail" aria-label="Navigation">
        <div className="rail-head">
          <span className="wordmark">Navore<i>.</i></span>
        </div>

        <nav className="rail-scroll" aria-label="Threads and views">
          <button className="nav-item" onClick={onNewThread} style={{ color: "var(--bone)" }}>
            <Icon name="plus" /> New thread
          </button>

          <div className="nav-group">
            <div className="eyebrow" style={{ padding: "10px 9px 6px" }}>Threads</div>
            {threads.length === 0 ? (
              <div style={{ padding: "4px 9px 8px", fontSize: 12, color: "var(--ink-meta)" }}>
                No threads yet.
              </div>
            ) : (
              threads.map((t) => (
                <button
                  key={t.id}
                  className={`nav-item${view === "threads" && activeThread === t.id ? " on" : ""}`}
                  aria-current={view === "threads" && activeThread === t.id ? "page" : undefined}
                  onClick={() => { onView("threads"); onThread(t.id); }}
                  title={t.private
                    ? `${t.title ?? "Untitled thread"} — marked private (P&C): nothing from this thread releases`
                    : (t.title ?? "Untitled thread")}
                >
                  <Icon name={KIND_ICON[t.kind] ?? "chat"} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {t.title ?? "Untitled thread"}
                  </span>
                  {/* X8.2 at a glance. Without it a desk under a charterparty
                      obligation has to open every thread to find out which ones
                      it has claimed — and the claim is one-way, so being unsure
                      is the state that makes people re-claim threads they
                      already did. Not colour alone: the icon carries it, and
                      the title attribute spells it out. */}
                  {t.private ? (
                    <span style={{ marginLeft: "auto", display: "inline-flex" }} aria-label="private">
                      <Icon name="shield" className="pc-mark" />
                    </span>
                  ) : null}
                </button>
              ))
            )}
          </div>

          <div className="nav-group">
            <div className="eyebrow" style={{ padding: "10px 9px 6px" }}>Desk</div>
            <button className={`nav-item${view === "inbox" ? " on" : ""}`} aria-current={view === "inbox" ? "page" : undefined} onClick={() => onView("inbox")}>
              <Icon name="inbox" /> Inbox
              {unreadCount ? <span className="count">{unreadCount}</span> : null}
            </button>
            <button className={`nav-item${view === "orders" ? " on" : ""}`} aria-current={view === "orders" ? "page" : undefined} onClick={() => onView("orders")}>
              {/* X53: what the inbox brought, without a chat turn. briefcase =
                  cargo business; the thread kind icons don't collide with it. */}
              <Icon name="brief" /> Orders
            </button>
            <button className={`nav-item${view === "vessels" ? " on" : ""}`} aria-current={view === "vessels" ? "page" : undefined} onClick={() => onView("vessels")}>
              {/* X54: the vessel catalog — every hull and whether we can
                  actually REACH someone about her. "link" is the contact-lane
                  graph; "ship" already means the tonnage board in this rail. */}
              <Icon name="link" /> Vessels
            </button>
            <button className={`nav-item${view === "tonnage" ? " on" : ""}`} aria-current={view === "tonnage" ? "page" : undefined} onClick={() => onView("tonnage")}>
              <Icon name="ship" /> Tonnage board
            </button>
            {/* F10. The watcher has been running and scoring since it shipped;
                until this entry existed there was no way to see a single thing
                it found. The count is UNREAD, not total — a badge that never
                clears is a badge people stop reading. */}
            <button className={`nav-item${view === "updates" ? " on" : ""}`} aria-current={view === "updates" ? "page" : undefined} onClick={() => onView("updates")}>
              <Icon name="spark" /> Updates
              {updatesCount ? <span className="count">{updatesCount}</span> : null}
            </button>
            <button className={`nav-item${view === "negotiation" ? " on" : ""}`} aria-current={view === "negotiation" ? "page" : undefined} onClick={() => onView("negotiation")}>
              <Icon name="scale" /> Read a counter
            </button>
            <button className={`nav-item${view === "precision" ? " on" : ""}`} aria-current={view === "precision" ? "page" : undefined} onClick={() => onView("precision")}>
              <Icon name="check" /> Match quality
            </button>
            {/* A real link, not an onView tab: /connect is its own route so it
                can be sent in an onboarding email and reached before there is
                any desk data to show. Without an entry here the page is only
                reachable by typing the URL. */}
            <a className="nav-item" href="/connect">
              <Icon name="inbox" /> Connect a channel
            </a>
          </div>
        </nav>

        <div className="rail-foot">
          {/* /admin was reachable only by typing the URL. It is deliberately
              not a view in the rail — it is visited rarely and belongs nowhere
              near a live negotiation — but it does need a door. */}
          <a href="/admin" className="btn quiet" style={{ display: "inline-flex", gap: 6, padding: "6px 8px", marginBottom: 4 }}>
            <Icon name="shield" />
            <span>Desks &amp; access</span>
          </a>
          {/* Its own door, for the same reason /connect has one: "go change your
              password" has to be followable without hunting through tabs. */}
          <a href="/account" className="btn quiet" style={{ display: "inline-flex", gap: 6, padding: "6px 8px", marginBottom: 4 }}>
            {/* Not "check": that glyph is already Match quality in this same
                rail, and two entries sharing an icon costs the rail its
                scannability. */}
            <Icon name="anchor" />
            <span>Account &amp; password</span>
          </a>
          <SessionBadge />
        </div>
      </aside>

      <main className="main">
        <nav className="mobile-nav" aria-label="Views" style={{ padding: "10px 16px 0" }}>
          <button className={`chip${view === "threads" ? " copper" : ""}`} aria-current={view === "threads" ? "page" : undefined} onClick={() => onView("threads")}>Threads</button>
          <button className={`chip${view === "inbox" ? " copper" : ""}`} aria-current={view === "inbox" ? "page" : undefined} onClick={() => onView("inbox")}>Inbox</button>
          <button className={`chip${view === "orders" ? " copper" : ""}`} aria-current={view === "orders" ? "page" : undefined} onClick={() => onView("orders")}>Orders</button>
          <button className={`chip${view === "vessels" ? " copper" : ""}`} aria-current={view === "vessels" ? "page" : undefined} onClick={() => onView("vessels")}>Vessels</button>
          <button className={`chip${view === "tonnage" ? " copper" : ""}`} aria-current={view === "tonnage" ? "page" : undefined} onClick={() => onView("tonnage")}>Tonnage</button>
          <button className={`chip${view === "negotiation" ? " copper" : ""}`} aria-current={view === "negotiation" ? "page" : undefined} onClick={() => onView("negotiation")}>Counter</button>
          {/* The rail is display:none below 900px, so anything missing here is
              unreachable on a phone — Match quality, and both standalone
              routes, were. */}
          <button className={`chip${view === "precision" ? " copper" : ""}`} aria-current={view === "precision" ? "page" : undefined} onClick={() => onView("precision")}>Quality</button>
          <a className="chip" href="/connect">Channels</a>
          <a className="chip" href="/admin">Desks</a>
          {/* The rail is display:none below 900px, so anything missing here is
              unreachable on a phone. */}
          <a className="chip" href="/account">Account</a>
          <button className={`chip${view === "updates" ? " copper" : ""}`} aria-current={view === "updates" ? "page" : undefined} onClick={() => onView("updates")}>Updates{updatesCount ? ` ${updatesCount}` : ""}</button>
          <button className="chip" onClick={onNewThread}>+ New</button>
        </nav>
        {children}
      </main>
    </div>
  );
}

function SessionBadge() {
  const [email, setEmail] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void currentSession().then((s) => { if (live) setEmail(s?.user?.email ?? null); });
    return () => { live = false; };
  }, []);

  if (!isConfigured()) {
    return <div style={{ fontSize: 11, color: "var(--ink-meta)" }}>Supabase not configured</div>;
  }
  if (!email) return <div style={{ fontSize: 11, color: "var(--ink-meta)" }}>Not signed in</div>;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
      <span style={{ fontSize: 11, color: "var(--ink-meta)", overflow: "hidden", textOverflow: "ellipsis" }}>{email}</span>
      <button
        className="btn quiet"
        style={{ marginLeft: "auto", fontSize: 11 }}
        onClick={() => { void supabaseBrowser()?.auth.signOut().then(() => window.location.reload()); }}
      >
        Sign out
      </button>
    </div>
  );
}
