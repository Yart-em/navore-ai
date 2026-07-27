"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/ui/client";
import { Age, Empty } from "@/components/Primitives";
import { Icon } from "@/components/Icon";

/**
 * X11.3 — the operator cockpit.
 *
 * Assembled from ledgers that already existed. The point of X11 is that the
 * audit log has been written diligently everywhere and read nowhere; this is
 * the reader.
 *
 * ── Three rules this screen does not get to break ──────────────────────────
 *
 * **A failed read is never rendered as a healthy system.** Every tab
 * distinguishes "nothing happened" from "we could not find out". On a cockpit
 * that distinction IS the product: an operator who learns once that a green
 * screen can mean a broken query will never trust a green screen again.
 *
 * **Metadata and actions only.** X11.1's redaction rule — no message bodies, no
 * evidence payloads, and P&C-flagged threads absent entirely rather than shown
 * redacted. The routes enforce it; this renders what they return and never asks
 * for more.
 *
 * **The operator's own reads are in the ledger.** Every tab's fetch is logged
 * `ops:view` server-side before any data is touched. Reading someone's activity
 * timeline puts you in that timeline, and the Activity tab shows it.
 */

type TabKey = "tenants" | "activity" | "flows" | "pipeline" | "anomalies";

const TABS: { key: TabKey; label: string; icon: Parameters<typeof Icon>[0]["name"]; path: string }[] = [
  { key: "tenants",   label: "Tenants & users", icon: "brief", path: "/api/ops/tenants" },
  { key: "activity",  label: "Activity",        icon: "clock", path: "/api/ops/activity" },
  { key: "flows",     label: "Flows",           icon: "scale", path: "/api/ops/flows" },
  { key: "pipeline",  label: "Pipeline health", icon: "anchor", path: "/api/ops/pipeline" },
  { key: "anomalies", label: "Anomalies",       icon: "spark", path: "/api/ops/anomalies" },
];

export function OpsView() {
  const [tab, setTab] = useState<TabKey>("anomalies");
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const live = useRef(true);
  const seq = useRef(0);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const load = useCallback(async (key: TabKey) => {
    const mine = ++seq.current;
    setLoading(true);
    const path = TABS.find((t) => t.key === key)!.path;
    try {
      const r = await api<Record<string, unknown>>(path);
      if (!live.current || mine !== seq.current) return;
      setData(r); setError(null);
    } catch (e) {
      if (!live.current || mine !== seq.current) return;
      // Deliberately clears `data`: a stale tab's payload sitting under a fresh
      // error would be read as the current state of a different view.
      setData(null);
      setError(
        e instanceof ApiError && e.status === 403
          ? "You are not on the platform operator allowlist. This is not a tenant screen — access is granted by adding your user id to `platform_operators`."
          : e instanceof ApiError ? `${e.status} — ${e.message}` : String(e),
      );
    } finally {
      if (live.current && mine === seq.current) setLoading(false);
    }
  }, []);

  useEffect(() => { void load(tab); }, [load, tab]);

  return (
    <div className="scrollarea">
      <div className="pad">
        <div className="eyebrow">Platform</div>
        <h1 className="wordmark" style={{ fontSize: 27, margin: "6px 0 4px" }}>Operator cockpit</h1>
        <p className="sub">
          Every tenant, every action, and what is currently broken. <b>Your reads are logged
          here too</b> — opening a desk&apos;s timeline puts you in that timeline. Message
          bodies and evidence payloads are never shown, and anything a desk has marked
          private is absent entirely rather than redacted.
        </p>

        <div role="tablist" aria-label="Cockpit views" style={{ display: "flex", gap: 8, margin: "16px 0", flexWrap: "wrap" }}>
          {TABS.map((t) => (
            <button
              key={t.key}
              role="tab"
              aria-selected={tab === t.key}
              className={tab === t.key ? "chip copper" : "chip"}
              style={tab === t.key ? { fontWeight: 600 } : undefined}
              onClick={() => setTab(t.key)}
            >
              <Icon name={t.icon} /> {t.label}
            </button>
          ))}
          <span style={{ marginLeft: "auto" }} />
          <button className="btn quiet" disabled={loading} onClick={() => void load(tab)}>
            {loading ? "Loading…" : "Refresh"}
          </button>
        </div>

        {error ? (
          <div className="banner err" role="alert" style={{ borderRadius: 10, display: "block", maxWidth: 900 }}>
            {error}
          </div>
        ) : null}

        {loading && !data ? (
          <div className="note" style={{ color: "var(--ink-meta)" }}>Loading…</div>
        ) : null}

        {/* Rendered generically on purpose, for now: the four new routes are
            landing in parallel and their shapes are still settling. A typed
            renderer written against a guessed shape is the `api<T>()` bug class
            this repo has shipped five times — so this reads what arrived and
            says what it found, rather than asserting a structure. Replaced per
            tab as each contract is confirmed. */}
        {data && !error ? <OpsPayload tab={tab} data={data} /> : null}
      </div>
    </div>
  );
}

/**
 * Renders a route payload without pretending to know its shape.
 *
 * Arrays become rows, scalars become facts, and anything carrying a `caveat` /
 * `note` / `warning` key is promoted to the top — those are the fields the ops
 * routes use to say "this number is best-effort", and burying one under a table
 * is how a caveat stops being read.
 */
export function OpsPayload({ tab, data }: { tab: TabKey; data: Record<string, unknown> }) {
  const isCaveat = (k: string) => /caveat|note|warning|truncated|unknown/i.test(k);
  const caveats = Object.entries(data)
    .filter(([k, v]) => isCaveat(k) && v != null && v !== false)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);

  const lists = Object.entries(data).filter(([, v]) => Array.isArray(v)) as [string, unknown[]][];
  // Caveats are EXCLUDED here: they are strings, so they qualified as scalars
  // and printed a second time in the meta line — the same sentence twice, once
  // as a warning and once as trivia, which teaches the reader to skim both.
  const scalars = Object.entries(data)
    .filter(([k, v]) => !isCaveat(k) && (v == null || typeof v !== "object"));

  return (
    <div style={{ maxWidth: 1100 }}>
      {caveats.length > 0 ? (
        // Not styled as an error: a caveat is the route being honest about what
        // it could and could not establish, and this codebase treats that as
        // part of the answer rather than as diagnostics.
        <div className="banner" role="note" style={{ borderRadius: 10, display: "block", marginBottom: 14 }}>
          <b style={{ color: "var(--bone)" }}>What this view could not establish</b>
          <ul style={{ margin: "8px 0 0 18px", padding: 0 }}>
            {caveats.map((c) => <li key={c} className="note" style={{ margin: "3px 0" }}>{c}</li>)}
          </ul>
        </div>
      ) : null}

      {scalars.length > 0 ? (
        <div className="note" style={{ marginBottom: 14, color: "var(--ink-meta)" }}>
          {scalars.map(([k, v]) => `${k}: ${String(v)}`).join(" · ")}
        </div>
      ) : null}

      {lists.length === 0 ? (
        <Empty title="Nothing to show">
          <span className="note">
            The route returned no rows. On this screen that means the ledgers hold nothing
            matching — not that the system is idle, and not that a query failed; a failure
            would have rendered as an error above.
          </span>
        </Empty>
      ) : null}

      {lists.map(([key, rows]) => (
        <div key={key} style={{ marginBottom: 20 }}>
          <div className="eyebrow" style={{ marginBottom: 8 }}>{key} · {rows.length}</div>
          {rows.length === 0 ? (
            <div className="note" style={{ color: "var(--ink-meta)" }}>none</div>
          ) : (
            rows.slice(0, 200).map((row, i) => <OpsRow key={i} row={row} tab={tab} />)
          )}
          {rows.length > 200 ? (
            <div className="note" style={{ color: "var(--ink-meta)" }}>
              showing 200 of {rows.length} — narrow the filter rather than scrolling
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

/** Severity/state colouring, derived from whatever the row happens to carry. */
function OpsRow({ row, tab }: { row: unknown; tab: TabKey }) {
  if (row == null || typeof row !== "object") {
    return <div className="note">{String(row)}</div>;
  }
  const r = row as Record<string, unknown>;
  const severity = typeof r.severity === "number" ? r.severity : null;
  const resolved = r.resolved_at != null;
  const title =
    (typeof r.title === "string" && r.title) ||
    (typeof r.detector === "string" && `${r.detector}${r.subject ? ` · ${r.subject}` : ""}`) ||
    (typeof r.worker === "string" && r.worker) ||
    (typeof r.name === "string" && r.name) ||
    (typeof r.actor === "string" && r.actor) ||
    (typeof r.id === "string" && r.id) ||
    "row";
  const when = ["last_seen", "created_at", "observed_at", "finished_at", "connected_at"]
    .map((k) => r[k]).find((v) => typeof v === "string") as string | undefined;

  // Everything already shown in the header is dropped from the body: the
  // timestamp rendered as a raw ISO string beside its own relative Age chip,
  // and `count` beside its own ×N chip.
  const shown = new Set([
    "title", "detector", "subject", "severity", "resolved_at", "id", "name", "count",
    "last_seen", "created_at", "observed_at", "finished_at", "connected_at", "worker", "actor",
  ]);
  const rest = Object.entries(r).filter(([k]) => !shown.has(k));

  return (
    <div className="card" style={{ borderLeft: severity != null && severity >= 3 && !resolved ? "2px solid var(--ember)" : undefined }}>
      <div className="card-t">
        <Icon name={tab === "anomalies" ? "spark" : "doc"} />
        <span style={{ fontSize: 13.5, letterSpacing: "normal", textTransform: "none", color: "var(--bone)" }}>
          {title}
        </span>
        {severity != null ? (
          <span className={severity >= 3 ? "chip warn" : severity === 2 ? "chip copper" : "chip"}>
            sev {severity}
          </span>
        ) : null}
        {resolved ? <span className="chip good">resolved</span> : null}
        {typeof r.count === "number" && r.count > 1 ? (
          // The fold, made visible: one incident seen N times, never N rows.
          <span className="chip">×{r.count}</span>
        ) : null}
        {when ? <span className="r"><Age iso={when} /></span> : null}
      </div>
      <div className="note" style={{ marginTop: 8, wordBreak: "break-word" }}>
        {rest.slice(0, 12).map(([k, v]) => (
          <span key={k} style={{ marginRight: 12 }}>
            <b>{k}:</b> {v == null ? "—" : typeof v === "object" ? JSON.stringify(v).slice(0, 140) : String(v)}
          </span>
        ))}
      </div>
    </div>
  );
}
