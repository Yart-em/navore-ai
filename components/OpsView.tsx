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
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const load = useCallback(async (key: TabKey, keepData = false) => {
    const mine = ++seq.current;
    setLoading(true);
    /*
     * Clear on a TAB SWITCH, keep on a Refresh.
     *
     * The placeholder was gated `loading && !data`, so switching tabs left the
     * previous tab's rows and envelope on screen — under the new tab's copper
     * chip and icon — for the whole fetch. The anomalies tab runs a full
     * detection cycle at up to 60s, so "tenants" could show anomalies data for
     * a minute with nothing marking it stale. Refresh keeps it, because there
     * the old data IS the same view and blanking it is a worse flicker.
     */
    if (!keepData) { setData(null); setError(null); }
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
          here too</b>, in the platform-wide audit trail. Message bodies and evidence
          payloads are never shown, and a desk&apos;s private marking removes records
          entirely rather than redacting them — <b>except where a route says otherwise in
          its own caveats</b>. Two pipeline stages are dated from rows that carry no private
          flag; the panel below names them. Read the caveats, not this paragraph.
        </p>

        {/*
          * A tablist may own only `tab` children. This one owned a spacer
          * `<span>` and the Refresh button, had no `aria-controls`, no
          * `tabpanel`, and no roving tabindex — so a screen reader announced
          * "tab, 1 of 7" for five tabs, and a keyboard user had to Tab through
          * every one to reach the content. Refresh is now outside the tablist,
          * where it belongs, and arrow keys move between tabs.
          */}
        <div style={{ display: "flex", gap: 8, margin: "16px 0", flexWrap: "wrap", alignItems: "center" }}>
          <div role="tablist" aria-label="Cockpit views" style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {TABS.map((t, i) => (
              <button
                key={t.key}
                role="tab"
                id={`opstab-${t.key}`}
                aria-selected={tab === t.key}
                aria-controls="opspanel"
                // Roving tabindex: one stop for the whole set, arrows within it.
                tabIndex={tab === t.key ? 0 : -1}
                ref={(el) => { tabRefs.current[i] = el; }}
                className={tab === t.key ? "chip copper" : "chip"}
                style={tab === t.key ? { fontWeight: 600 } : undefined}
                onClick={() => setTab(t.key)}
                onKeyDown={(e) => {
                  const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
                  if (d === 0) return;
                  e.preventDefault();
                  const n = (i + d + TABS.length) % TABS.length;
                  setTab(TABS[n].key);
                  tabRefs.current[n]?.focus();
                }}
              >
                <Icon name={t.icon} /> {t.label}
              </button>
            ))}
          </div>
          <span style={{ marginLeft: "auto" }} />
          <button className="btn quiet" disabled={loading} onClick={() => void load(tab, true)}>
            {loading ? "Loading…" : "Refresh"}
          </button>
        </div>

        <div id="opspanel" role="tabpanel" aria-labelledby={`opstab-${tab}`} tabIndex={-1}>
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
  /*
   * `error`, `degraded` and `failed` are in here for a reason: pipeline's
   * `degraded` array means "at least one sub-query failed", and it was
   * rendering as an ordinary grey list beside `stage_order`.
   */
  const isCaveat = (k: string) =>
    /caveat|note|warning|truncated|unknown|undetermined|degraded|error|failed|not_implemented|exclusion/i.test(k);
  const caveats = Object.entries(data)
    .filter(([k, v]) => isCaveat(k) && v != null && v !== false &&
      !(Array.isArray(v) && v.length === 0) && !(typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0))
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);

  const lists = Object.entries(data)
    .filter(([k, v]) => Array.isArray(v) && !isCaveat(k)) as [string, unknown[]][];
  const scalars = Object.entries(data)
    .filter(([k, v]) => !isCaveat(k) && (v == null || typeof v !== "object"));

  /*
   * OBJECTS. These matched neither bucket and were rendered NOWHERE, with no
   * trace — the single worst defect this screen could have, because what they
   * hold is the honesty half of every route:
   *   anomalies → `detectors.undetermined` (which detectors could not evaluate)
   *   activity  → `chain` (intact / broken / UNVERIFIABLE — the tamper signal)
   *   pipeline  → release_lag, eval_canary, signals_hit_rate, position_checks
   *
   * And the asymmetry was exactly backwards: a panel that SUCCEEDED returned an
   * object and vanished; one that FAILED returned null, which is a scalar, and
   * rendered as trivia in the grey meta line. Success invisible, failure as
   * small print, under a header promising "a failed read is never rendered as a
   * healthy system".
   */
  const objects = Object.entries(data)
    .filter(([k, v]) => !isCaveat(k) && v != null && typeof v === "object" && !Array.isArray(v)) as [string, Record<string, unknown>][];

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

      {objects.length > 0 ? (
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 18 }}>
          {objects.map(([key, obj]) => (
            <div key={key} className="card" style={{ flex: "1 1 300px", margin: 0 }}>
              <div className="card-t"><span>{key}</span></div>
              <div className="note" style={{ marginTop: 8 }}>
                {Object.entries(obj).map(([k, v]) => (
                  <div key={k} style={{ margin: "3px 0" }}>
                    <b>{k}:</b>{" "}
                    {v == null ? <span style={{ color: "var(--ink-meta)" }}>—</span>
                      : Array.isArray(v) ? (v.length === 0 ? "none" : v.map((x) => (typeof x === "object" ? JSON.stringify(x) : String(x))).join(", "))
                      : typeof v === "object" ? <ObjectLines obj={v as Record<string, unknown>} />
                      : String(v)}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {lists.length === 0 && objects.length === 0 ? (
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
/** One more level, so a nested object is read rather than JSON-dumped. */
function ObjectLines({ obj }: { obj: Record<string, unknown> }) {
  return (
    <span>
      {Object.entries(obj).map(([k, v], i) => (
        <span key={k} style={{ color: "var(--ink-meta)" }}>
          {i > 0 ? " · " : ""}{k}: {v == null ? "—" : typeof v === "object" ? JSON.stringify(v).slice(0, 80) : String(v)}
        </span>
      ))}
    </span>
  );
}

/** An array rendered as countable items rather than one truncated string. */
function ValueList({ items }: { items: unknown[] }) {
  return (
    <span>
      {items.slice(0, 8).map((x, i) => (
        <span key={i} style={{ color: "var(--ink-meta)" }}>
          {i > 0 ? " · " : ""}
          {x != null && typeof x === "object" ? <ObjectLines obj={x as Record<string, unknown>} /> : String(x)}
        </span>
      ))}
      {items.length > 8 ? <span style={{ color: "var(--ink-meta)" }}> · +{items.length - 8} more</span> : null}
    </span>
  );
}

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
    // `action` is what /api/ops/activity actually returns. Its absence here
    // meant every row in that tab fell through to the literal string "row" —
    // N identical cards, the tab unreadable. The same omission of `at` cost it
    // the Age chip. This is the `body as T` class the file's header warns
    // about, committed by the renderer written to avoid it: the probe chain
    // was a GUESS at the shape, and nothing failed when the guess was wrong.
    (typeof r.action === "string" && r.action) ||
    (typeof r.actor === "string" && r.actor) ||
    (typeof r.id === "string" && r.id) ||
    "row";
  const when = ["last_seen", "created_at", "observed_at", "finished_at", "connected_at", "at", "first_seen"]
    .map((k) => r[k]).find((v) => typeof v === "string") as string | undefined;

  // Everything already shown in the header is dropped from the body: the
  // timestamp rendered as a raw ISO string beside its own relative Age chip,
  // and `count` beside its own ×N chip.
  const shown = new Set([
    "title", "detector", "subject", "severity", "resolved_at", "id", "name", "count",
    "last_seen", "created_at", "observed_at", "finished_at", "connected_at", "worker", "actor",
    // `action` and `at` render in the header now. `first_seen` was the one
    // timestamp NOT in this set, so it printed as a raw ISO string beside the
    // relative Age chip — the exact duplication this set exists to remove.
    "action", "at", "first_seen",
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
        {/*
          * Structured values get their own line rather than a 140-char cut.
          *
          * A tenant row carries `participation`, `desks`, `users`,
          * `channel_accounts` and `recent_actions`; a flows row carries eight
          * `stages` and a `stall`. All were JSON.stringify'd and sliced
          * mid-token, which put `needs_reconnect` — a thing the route calls an
          * operator-visible incident — inside an unreadable blob.
          */}
        {rest.slice(0, 12).map(([k, v]) => (
          typeof v === "object" && v !== null ? (
            <div key={k} style={{ margin: "4px 0" }}>
              <b>{k}:</b>{" "}
              {Array.isArray(v)
                ? (v.length === 0 ? "none" : <ValueList items={v} />)
                : <ObjectLines obj={v as Record<string, unknown>} />}
            </div>
          ) : (
            <span key={k} style={{ marginRight: 12 }}>
              <b>{k}:</b> {v == null ? "—" : String(v)}
            </span>
          )
        ))}
      </div>
    </div>
  );
}
