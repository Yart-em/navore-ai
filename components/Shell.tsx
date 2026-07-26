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

export type ViewKey = "threads" | "inbox" | "tonnage";

export interface ThreadSummary {
  id: string;
  title: string | null;
  kind: string;
  updated_at?: string | null;
}

const KIND_ICON: Record<string, IconName> = {
  brief: "brief", negotiation: "chat", matching: "ship", estimate: "calc", adhoc: "chat",
};

export function Shell({
  view, onView, threads, activeThread, onThread, onNewThread, children, unreadCount,
}: {
  view: ViewKey;
  onView: (v: ViewKey) => void;
  threads: ThreadSummary[];
  activeThread: string | null;
  onThread: (id: string) => void;
  onNewThread: () => void;
  children: ReactNode;
  unreadCount?: number;
}) {
  return (
    <div className="shell">
      <aside className="rail">
        <div className="rail-head">
          <span className="wordmark">Navore<i>.</i></span>
        </div>

        <div className="rail-scroll">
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
                  onClick={() => { onView("threads"); onThread(t.id); }}
                  title={t.title ?? "Untitled thread"}
                >
                  <Icon name={KIND_ICON[t.kind] ?? "chat"} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {t.title ?? "Untitled thread"}
                  </span>
                </button>
              ))
            )}
          </div>

          <div className="nav-group">
            <div className="eyebrow" style={{ padding: "10px 9px 6px" }}>Desk</div>
            <button className={`nav-item${view === "inbox" ? " on" : ""}`} onClick={() => onView("inbox")}>
              <Icon name="inbox" /> Inbox
              {unreadCount ? <span className="count">{unreadCount}</span> : null}
            </button>
            <button className={`nav-item${view === "tonnage" ? " on" : ""}`} onClick={() => onView("tonnage")}>
              <Icon name="ship" /> Tonnage board
            </button>
          </div>
        </div>

        <div className="rail-foot">
          <SessionBadge />
        </div>
      </aside>

      <main className="main">{children}</main>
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
