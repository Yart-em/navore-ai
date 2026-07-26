"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "@/lib/ui/client";
import { Age, Empty, ErrorBanner, WrongTap, useToast } from "@/components/Primitives";
import { Icon } from "@/components/Icon";
import { LIVE_WATCH_TOPICS, PENDING_WATCH_TOPICS } from "@/lib/watcher/detect";

/**
 * F10 — what the watcher actually found.
 *
 * The detector, scorer, enricher, impact model and throttle all shipped and
 * were tested; nothing in the product ever showed a single update. A watcher
 * nobody reads is an expensive cron job.
 *
 * The endpoint's own note is the design constraint: *"informational only —
 * actions route through the approval-gated flows."* So this view deliberately
 * offers **no action on the world**. Read, mute, and a way to say the alert was
 * wrong. Nothing here sends, fixes, or commits anything, and nothing pretends
 * a number here has been agreed with a counterparty.
 */

interface Impact {
  method: string;
  delta_usd_per_mt: number;
  direction: "cost_up" | "cost_down";
  basis: string;
  assumed: string[];
}
interface UpdateRow {
  id: string;
  desk_id: string | null;
  topic: string;
  event_key: string;
  title: string;
  body: string;
  severity: number;
  corroboration: { nSources?: number; singleSource?: boolean } | null;
  relevance: number | null;
  impact: Impact | null;
  source_refs: unknown[] | null;
  created_at: string;
  read_at: string | null;
}

const TOPIC_LABEL: Record<string, string> = {
  risk_event: "Route risk",
  port_congestion: "Congestion",
  port_da: "Port costs",
  port_restriction: "War risk",
  cell_move: "Market move",
  eta_slip: "ETA slip",
  laycan_at_risk: "Laycan at risk",
  awaiting_berth: "Awaiting berth",
  deviation: "Deviation",
};
const topicLabel = (t: string) => TOPIC_LABEL[t] ?? t.replace(/_/g, " ");

/**
 * Severity is capped at 2 while single-source (`score.ts`: "urgent is earned by
 * corroboration, not volume"). So the chip never shows 3 without corroboration,
 * and the corroboration label always rides alongside it — a severity badge with
 * no provenance is the thing that trains a desk to ignore the whole feed.
 */
function SeverityChip({ severity, corr }: { severity: number; corr: UpdateRow["corroboration"] }) {
  const single = corr?.singleSource === true;
  const n = corr?.nSources ?? 0;
  return (
    <>
      <span className={severity >= 3 ? "chip warn" : severity === 2 ? "chip copper" : "chip"}>
        {severity >= 3 ? "Urgent" : severity === 2 ? "Notable" : "FYI"}
      </span>
      <span className="chip" title={single ? "One source — severity is capped at Notable until corroborated" : undefined}>
        {single ? "single source" : `${n} sources`}
      </span>
    </>
  );
}

/**
 * One update, as a pure function of its row.
 *
 * Split from the container so it can be rendered against fixtures for a visual
 * check without a session — `api()` throws 401 before it ever fetches, so a
 * stubbed `window.fetch` cannot exercise the populated state. Every previous
 * screenshot pass in this codebase caught something tsc and the tests could
 * not (a button's visual weight, an inverted type hierarchy, a row clipping at
 * 375px), which is why this is worth the split.
 */
export function UpdateCard({
  row: r, index, busy, onMarkRead, onMute, onFlag,
}: {
  row: UpdateRow;
  index: number;
  busy: boolean;
  onMarkRead: (id: string) => void;
  onMute: (deskId: string | null, topic: string) => void;
  onFlag: (s: string) => void;
}) {
  return (
    <div className={["card", "rise", index < 3 ? `d${index + 1}` : ""].filter(Boolean).join(" ")}>
      <div className="card-t">
        <Icon name="spark" />
        <span style={{ fontSize: 14, letterSpacing: "normal", textTransform: "none", color: "var(--bone)" }}>
          {r.title}
        </span>
        <SeverityChip severity={r.severity} corr={r.corroboration} />
        <span className="r">
          {/* The freshness ramp: an alert about a market that moved four days
              ago should not read as loud as one from this morning. */}
          <Age iso={r.created_at} />
        </span>
      </div>

      <div className="note" style={{ marginTop: 10, whiteSpace: "pre-wrap" }}>{r.body}</div>

      {r.impact ? (
        <div className="note" style={{ marginTop: 10 }}>
          <b>First-order impact:</b>{" "}
          <span className="num">
            {r.impact.direction === "cost_up" ? "+" : "−"}$
            {Math.abs(r.impact.delta_usd_per_mt).toFixed(2)}/mt
          </span>
          {" — "}{r.impact.basis}
          {/* Every assumption named, never folded into the number. */}
          {r.impact.assumed.length > 0 ? (
            <div style={{ marginTop: 4, color: "var(--ink-meta)" }}>
              Assumed: {r.impact.assumed.join("; ")}
            </div>
          ) : null}
        </div>
      ) : null}

      <div style={{ marginTop: 12, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <span className="chip">{topicLabel(r.topic)}</span>
        {r.source_refs && r.source_refs.length > 0 ? (
          <span className="chip" title="Rows this alert was derived from">
            {r.source_refs.length} source{r.source_refs.length === 1 ? "" : "s"}
          </span>
        ) : null}
        {!r.read_at ? (
          <button className="btn quiet" disabled={busy} onClick={() => onMarkRead(r.id)}>Mark read</button>
        ) : null}
        <button className="btn quiet" onClick={() => onMute(r.desk_id, r.topic)}>
          Mute {topicLabel(r.topic)}
        </button>
        <WrongTap subject={`watch update: ${r.title}`} onFlag={onFlag} />
      </div>
    </div>
  );
}

export function UpdatesView({ onFlag }: { onFlag: (s: string) => void }) {
  const [rows, setRows] = useState<UpdateRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unreadOnly, setUnreadOnly] = useState(true);
  const [busy, setBusy] = useState(false);
  const { toast, node: toastNode } = useToast();
  const live = useRef(true);
  const seq = useRef(0);
  useEffect(() => () => { live.current = false; }, []);

  const load = useCallback(async (unread: boolean) => {
    const mine = ++seq.current;
    try {
      const r = await api<{ rows: UpdateRow[] }>(`/api/data/updates?limit=100${unread ? "&unread=1" : ""}`);
      if (!live.current || mine !== seq.current) return;
      setRows(r.rows ?? []);
      setError(null);
    } catch (e) {
      if (!live.current || mine !== seq.current) return;
      // An empty list and a failed fetch look identical, and "nothing is
      // happening in your markets" is the more damaging one to assert wrongly.
      setRows([]);
      setError(e instanceof ApiError ? `${e.status} — ${e.message}` : String(e));
    }
  }, []);

  useEffect(() => { void load(unreadOnly); }, [load, unreadOnly]);

  const markRead = useCallback(async (ids: string[]) => {
    if (ids.length === 0) return;
    setBusy(true);
    try {
      await api("/api/data/updates", { method: "POST", body: JSON.stringify({ ids }) });
      await load(unreadOnly);
    } catch (e) {
      toast(e instanceof ApiError ? `Could not mark read: ${e.status} — ${e.message}` : String(e));
    } finally {
      if (live.current) setBusy(false);
    }
  }, [load, unreadOnly, toast]);

  /** One-tap mute, per desk × topic. The prefs route preserves the row's other
   *  fields, so muting never silently resets a desk's cooldown or quiet hours. */
  const mute = useCallback(async (deskId: string | null, topic: string) => {
    if (!deskId) {
      toast("This update is not attached to a desk, so there is no per-desk preference to set.");
      return;
    }
    try {
      await api("/api/data/updates/prefs", {
        method: "POST",
        body: JSON.stringify({ desk_id: deskId, topic, muted: true }),
      });
      toast(`Muted “${topicLabel(topic)}” for this desk. Change it back in firm settings.`);
    } catch (e) {
      toast(e instanceof ApiError ? `Could not mute: ${e.status} — ${e.message}` : String(e));
    }
  }, [toast]);

  const unreadIds = useMemo(() => (rows ?? []).filter((r) => !r.read_at).map((r) => r.id), [rows]);

  if (!rows) return <div className="pad" style={{ color: "var(--ink-meta)" }}>Loading…</div>;

  return (
    <div className="scrollarea">
      <div className="pad">
        <div className="eyebrow">Watching for you</div>
        <h1 className="wordmark" style={{ fontSize: 27, margin: "6px 0 4px" }}>Updates</h1>
        <p className="sub">
          Route risk, port costs, congestion, war-risk levels and market moves that touch
          the lanes, ports and cells your desk is working. <b>Informational only.</b> Nothing here has been sent to anyone, and
          any action still goes through the normal approval flow.
        </p>

        {error ? <ErrorBanner error={error} /> : null}

        <div style={{ display: "flex", gap: 8, alignItems: "center", margin: "14px 0", flexWrap: "wrap" }}>
          <button className={unreadOnly ? "chip copper" : "chip"} onClick={() => setUnreadOnly(true)}>Unread</button>
          <button className={!unreadOnly ? "chip copper" : "chip"} onClick={() => setUnreadOnly(false)}>All</button>
          <span className="spacer" style={{ marginLeft: "auto" }} />
          {unreadIds.length > 0 ? (
            <button className="btn ghost" disabled={busy} onClick={() => void markRead(unreadIds)}>
              {busy ? "Marking…" : `Mark ${unreadIds.length} read`}
            </button>
          ) : null}
        </div>

        {rows.length === 0 && !error ? (
          <Empty title={unreadOnly ? "Nothing unread" : "No updates yet"}>
            <span className="note">
              The watcher runs on a schedule and only delivers what scores above the
              relevance floor for your desk&apos;s lanes and ports. Silence here means
              nothing crossed that floor — not that nothing happened in the market.
            </span>
          </Empty>
        ) : null}

        <div style={{ maxWidth: 820 }}>
          {rows.map((r, i) => (
            <UpdateCard
              key={r.id}
              row={r}
              index={i}
              busy={busy}
              onMarkRead={(id) => void markRead([id])}
              onMute={(deskId, topic) => void mute(deskId, topic)}
              onFlag={onFlag}
            />
          ))}
        </div>

        {/* Named so a desk can tell "we are not watching that" from "nothing
            happened" — and the two lists are kept apart because listing a topic
            no detector emits would answer that question wrongly. */}
        <div className="note" style={{ marginTop: 22, color: "var(--ink-meta)", maxWidth: 820 }}>
          <div>Watching: {LIVE_WATCH_TOPICS.map(topicLabel).join(" · ")}.</div>
          {PENDING_WATCH_TOPICS.length > 0 ? (
            <div style={{ marginTop: 4 }}>
              Not live yet: {PENDING_WATCH_TOPICS.map(topicLabel).join(" · ")} — the voyage
              detectors are built but not yet running, so these will not fire.
            </div>
          ) : null}
        </div>
      </div>
      {toastNode}
    </div>
  );
}
