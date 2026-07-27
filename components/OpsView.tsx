"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { api, ApiError } from "@/lib/ui/client";
import { Age, Empty } from "@/components/Primitives";
import { Icon } from "@/components/Icon";
import { tabIntent } from "@/lib/ui/tabs";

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
  /** Which tab has keyboard focus, when that differs from the selected one. */
  const [focused, setFocused] = useState<TabKey | null>(null);
  /*
   * Instance-scoped ids. `id="opspanel"` and `id="opstab-…"` were hardcoded, so
   * a second OpsView on a page would duplicate every one of them and both
   * components' `aria-controls`/`aria-labelledby` would resolve to the first.
   * Only one mount site exists today; an id that is only correct because of
   * that is a trap for whoever adds the second.
   */
  const uid = useId();
  const panelId = `opspanel-${uid}`;
  const tabId = (k: TabKey) => `opstab-${uid}-${k}`;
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
                id={tabId(t.key)}
                aria-selected={tab === t.key}
                aria-controls={panelId}
                // Roving tabindex: one stop for the whole set, arrows within it.
                tabIndex={(focused ?? tab) === t.key ? 0 : -1}
                ref={(el) => { tabRefs.current[i] = el; }}
                className={tab === t.key ? "chip copper" : "chip"}
                style={tab === t.key ? { fontWeight: 600 } : undefined}
                onClick={() => { setFocused(null); setTab(t.key); }}
                /*
                 * MANUAL activation: arrows move FOCUS, Enter/Space selects.
                 *
                 * Automatic activation on arrow is the ARIA default and is
                 * wrong here — every tab change refetches, and the default tab
                 * runs a full detection cycle at up to 60s that UPSERTS
                 * ops_incidents, auto-resolves rows and appends an ops:view
                 * audit entry. Holding ArrowRight for two seconds was ~60 key
                 * repeats, so ~60 cycles and ~60 ledger rows. The `seq` guard
                 * discards the responses; the writes all land. APG recommends
                 * manual activation for exactly this, and this panel also
                 * writes.
                 */
                onKeyDown={(e) => {
                  /*
                   * MANUAL activation: arrows move FOCUS, Enter/Space selects.
                   * The decision is `tabIntent` in lib/ui/tabs.ts so it can be
                   * tested; automatic activation on arrow re-runs a 60s
                   * detection cycle that WRITES, once per key repeat.
                   */
                  const intent = tabIntent(e.key, i, TABS.length);
                  if (!intent) return;
                  e.preventDefault();
                  if (intent.kind === "focus") {
                    setFocused(TABS[intent.index].key);
                    tabRefs.current[intent.index]?.focus();
                  } else {
                    setFocused(null);
                    setTab(TABS[intent.index].key);
                  }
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

        <div id={panelId} role="tabpanel" aria-labelledby={tabId(tab)} tabIndex={0}>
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
   * THREE KINDS OF PROSE, and conflating two of them told the operator
   * something false on every single load.
   *
   *   CAVEAT — "we could not establish this, now, on this read": a failed
   *            sub-query, a detector that could not run, a truncated scan.
   *   NOTICE — "this is how the view always behaves": the unconditional P&C
   *            notice, the redaction policy, the chain legend.
   *   DATA   — everything else.
   *
   * The caveat regex used to catch `exclusion`, which swallowed
   * `private_exclusion` — whose text ends, verbatim, "This notice is
   * unconditional and says nothing about whether anything was excluded."
   * Rendering that under "What this view could not establish" asserts the exact
   * opposite of what it says: that exclusion DID occur on this view. It is
   * present on four of the five tabs, on every load, so the banner cried wolf
   * permanently — and a banner that is always shouting is one nobody reads,
   * which costs the real caveats too.
   */
  const CAVEAT_KEY = /caveat|undetermined|degraded|not_implemented|truncated|unknown|stale|warning|error|failed/i;
  /*
   * These are all UNCONDITIONAL envelope paragraphs — they describe how the
   * view always behaves, not what happened on this read. Measured, not guessed:
   * eight of them were landing in the grey · -joined scalars line, including
   * 574 characters of run-on prose on the flows tab.
   *
   * `tenant_filter_caveat` and `attribution_caveat` are NAMED "caveat" but are
   * in the unconditional envelope — they describe the ledger's permanent shape.
   * Left in the caveat bucket they fired "What this view could not establish"
   * on EVERY activity and tenants load, which is the always-shouting banner
   * this taxonomy exists to prevent, reproduced by key naming instead of by
   * regex. Named exactly, not by a loosened pattern, so a genuinely
   * conditional `*_caveat` still reaches the banner.
   */
  const NOTICE_EXACT = new Set([
    "tenant_filter_caveat", "attribution_caveat", "activity_window", "window",
    "fleet_source", "undated_stage", "approximate_dates", "page", "provenance",
  ]);
  const NOTICE_KEY = /exclusion|redaction|semantics|silence|dedup|auto_resolve|coverage|partial_reads|withheld|_note$|^note$/i;
  /*
   * The VALUE decides too, not just the key. `window` on a saturated activity
   * read reads "TRUNCATED: … older matching activity exists beyond it. Narrow
   * with ?since=/?until=" — the one sentence that tells the operator what to
   * DO about it — and its key matches nothing, so it landed in the grey meta
   * line while the bare `truncated: true` flag got the banner.
   */
  const saysTruncated = (v: unknown) => typeof v === "string" && /\bTRUNCATED\b/.test(v);
  /*
   * `null` is deliberately NOT empty: a null panel means "this could not be
   * established", which must reach the caveat banner rather than being dropped
   * as nothing to say. `undefined` is absence and stays empty.
   *
   * The `v !== null` guard on the last clause is load-bearing — `typeof null`
   * is `"object"`, so removing null from the first clause without adding it
   * here sends `Object.keys(null)` a null and crashes the whole payload render.
   */
  const empty = (v: unknown) =>
    v === undefined || v === false ||
    (Array.isArray(v) && v.length === 0) ||
    (typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v as object).length === 0);

  const isNotice = (k: string, v: unknown) =>
    !saysTruncated(v) && (NOTICE_EXACT.has(k) || (NOTICE_KEY.test(k) && !CAVEAT_KEY.test(k)));
  /*
   * A top-level NULL is "we could not establish this", and it belongs with the
   * other things we could not establish.
   *
   * These routes return `null` for a panel whose query failed —
   * `eval_canary`, `signals_hit_rate`, `position_checks`, `orphan_heartbeats`.
   * As a scalar it rendered as `eval_canary: null` in the grey · -joined meta
   * line: a failed panel presented as trivia, next to real trivia.
   *
   * Exception: a null the route WITHHELD on purpose, which announces itself
   * with a sibling `<key>_withheld` explaining why. That is a decision, not a
   * failure, and filing it under "could not establish" would misreport a
   * deliberate act as a broken one.
   */
  const explained = (k: string) => data[`${k}_withheld`] != null;
  const isCaveat = (k: string, v: unknown) =>
    !isNotice(k, v) && (CAVEAT_KEY.test(k) || saysTruncated(v) || (v === null && !explained(k)));

  /*
   * Rendered as READABLE TEXT, never as JSON.
   *
   * `degraded` (pipeline) and `write_errors` (anomalies) are ARRAYS that match
   * the caveat rule, and this used to `JSON.stringify` them straight into the
   * banner:
   *
   *   degraded: ["release: queue depth: connection reset","eval_canary: relation
   *   \"eval_runs\" does not exist"]
   *
   * — escaped quotes and all, for the single most important field on the
   * pipeline tab. The test meant to catch this only looked for `{"`, never
   * `["`, so the defect passed the assertion written for it.
   */
  const fmt = (k: string, v: unknown): string =>
    v === null ? `${k}: not established on this read`
    : `${k}: ${plain(v)}`;
  const topCaveats = Object.entries(data).filter(([k, v]) => isCaveat(k, v) && !empty(v)).map(([k, v]) => fmt(k, v));
  const notices = Object.entries(data).filter(([k, v]) => isNotice(k, v) && !empty(v)).map(([k, v]) => fmt(k, v));


  const classifiedTop = (k: string, v: unknown) => isCaveat(k, v) || isNotice(k, v);
  const classified = classifiedTop;
  /*
   * A caveat- or notice-named key with a FALSY value was excluded from the
   * caveat bucket (empty) and from the other three (classified) — it rendered
   * nowhere at all. Benign today (`truncated: false`, `degraded: []`), but the
   * next `unknown_vessels: []` would disappear with no trace, which is the
   * exact defect this whole round is about. Reported as a quiet "clear" line
   * rather than silently dropped.
   */
  /*
   * ONE LEVEL DOWN, because the two most important "could not establish" facts
   * on this screen do not live at the top level.
   *
   *   `detectors.undetermined` — which detectors could not be evaluated at all.
   *   `chain.status: "unverifiable"` — the audit-chain tamper signal, which is
   *   the entire reason the activity tab exists.
   *
   * Both rendered as one field inside an object card. The file's own docstring
   * says "burying one under a table is how a caveat stops being read", and that
   * is precisely what was happening to them: classification was top-level only,
   * so the fix that made objects visible still left their caveats buried.
   */
  const nestedCaveats: string[] = [];
  /*
   * `promoted` is why this loop records what it took, not just what it found.
   *
   * Without it a nested caveat rendered TWICE — once in the banner and again in
   * full inside its own object card, because the card filters on top-level
   * classification only. Measured on the live component:
   * `detectors.undetermined` appeared in both, verbatim. The file's own rule is
   * that a notice printed twice teaches the reader to skim both.
   */
  const promoted = new Map<string, Set<string>>();
  const promote = (k: string, nk: string, text: string) => {
    nestedCaveats.push(text);
    const set = promoted.get(k) ?? new Set<string>();
    set.add(nk);
    promoted.set(k, set);
  };
  for (const [k, v] of Object.entries(data)) {
    if (v == null || typeof v !== "object" || Array.isArray(v) || classifiedTop(k, v)) continue;
    for (const [nk, nv] of Object.entries(v as Record<string, unknown>)) {
      if (empty(nv)) continue;
      if (CAVEAT_KEY.test(nk)) promote(k, nk, `${k}.${nk}: ${plain(nv)}`);
      else if (nk === "status" && typeof nv === "string" && /unverifiable|broken|unknown/i.test(nv)) {
        promote(k, nk, `${k}.${nk}: ${nv}`);
      }
    }
  }

  const caveats = [...topCaveats, ...nestedCaveats];

  const clear = Object.entries(data)
    .filter(([k, v]) => classified(k, v) && empty(v))
    .map(([k]) => k);
  const lists = Object.entries(data)
    .filter(([k, v]) => Array.isArray(v) && !classified(k, v)) as [string, unknown[]][];
  const scalars = Object.entries(data)
    .filter(([k, v]) => !classified(k, v) && (v == null || typeof v !== "object"));

  const objects = Object.entries(data)
    .filter(([k, v]) => !classified(k, v) && v != null && typeof v === "object" && !Array.isArray(v)) as [string, Record<string, unknown>][];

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

      {clear.length > 0 ? (
        <div className="note" style={{ color: "var(--ink-meta)", marginBottom: 10 }}>
          clear: {clear.join(" · ")}
        </div>
      ) : null}

      {notices.length > 0 ? (
        <div className="card" style={{ marginBottom: 14 }}>
          <div className="card-t">
            <Icon name="doc" />
            <span style={{ fontSize: 13, letterSpacing: "normal", textTransform: "none", color: "var(--silver)" }}>
              How to read this view
            </span>
          </div>
          {/* Deliberately NOT the caveat banner. These are unconditional — they
              describe what the view always does, and presenting them as things
              we could not establish is a claim about this particular read that
              their own text denies. */}
          <ul style={{ margin: "8px 0 0 18px", padding: 0 }}>
            {notices.map((n) => <li key={n} className="note" style={{ margin: "4px 0" }}>{n}</li>)}
          </ul>
        </div>
      ) : null}

      {objects.length > 0 ? (
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 18 }}>
          {objects.map(([key, obj]) => (
            <div key={key} className="card" style={{ flex: "1 1 300px", margin: 0 }}>
              <div className="card-t"><span>{key}</span></div>
              <div className="note" style={{ marginTop: 8 }}>
                {/* Fields promoted to the caveat banner are not repeated here —
                    they were rendering in both places, in full. */}
                {Object.entries(obj).filter(([k]) => !promoted.get(key)?.has(k)).map(([k, v]) => (
                  <div key={k} style={{ margin: "3px 0" }}>
                    <b>{k}:</b> <Value v={v} depth={1} />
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
/**
 * A value as a sentence — for the places that need a STRING, not JSX.
 *
 * The caveat and notice banners join their entries into text, so they cannot
 * use `Value`. Without this they fell back to `JSON.stringify`, which put
 * escaped-quote JSON arrays into the banner carrying the most important
 * failures on the screen.
 */
/** How much of a list or an object a single line shows before it says so. */
const LIST_CAP = 8;
const KEY_CAP = 12;

export function plain(v: unknown, depth = 0): string {
  if (v == null) return "—";
  if (typeof v !== "string" && typeof v !== "object") return String(v);
  if (typeof v === "string") return v;
  if (depth >= 3) return Array.isArray(v) ? `(${v.length} items)` : `(${Object.keys(v).length} keys)`;
  /*
   * The cap and the "+N more" message are derived from ONE number each.
   *
   * They used to be two independent literals — `slice(0, 8)` and
   * `length > 8` — so raising the cap alone left the marker claiming items had
   * been dropped that were in fact rendered. A truncation notice that does not
   * match the truncation is worse than none: it is a false statement about how
   * much the reader is missing.
   */
  if (Array.isArray(v)) {
    if (v.length === 0) return "none";
    const shownItems = v.slice(0, LIST_CAP);
    const text = shownItems.map((x) => plain(x, depth + 1)).join("; ");
    return v.length > shownItems.length ? `${text}; +${v.length - shownItems.length} more` : text;
  }
  const all = Object.entries(v as Record<string, unknown>);
  if (all.length === 0) return "none";
  const entries = all.slice(0, KEY_CAP);
  const text = entries.map(([k, val]) => `${k}: ${plain(val, depth + 1)}`).join(" · ");
  return all.length > entries.length ? `${text} · +${all.length - entries.length} more` : text;
}

/**
 * ONE renderer for any value, at any depth.
 *
 * There were three of these — an inline branch in the object card, a
 * one-level-deep `ObjectLines`, and `ValueList` — and each fell back to
 * `JSON.stringify(...).slice(...)` at a different depth and a different width.
 * So `detectors.undetermined`, an array of `{detector, reason}` where `reason`
 * is a full sentence, rendered as an uncapped run of raw JSON inside a 300px
 * card: the single field the object bucket was ADDED for, arriving unreadable.
 * A second cut survived at 80 characters one level lower.
 *
 * `depth` is a real bound, not decoration: payload shapes here are unversioned
 * jsonb and a cycle or a deep nest would otherwise recurse until the render
 * dies. At the limit it prints a shape summary rather than a truncated blob,
 * because "3 keys" is honest where half an object is not.
 */
function Value({ v, depth = 0 }: { v: unknown; depth?: number }) {
  if (v == null) return <span style={{ color: "var(--ink-meta)" }}>—</span>;
  if (typeof v !== "object") return <>{String(v)}</>;

  /*
   * 4, not 3. At 3 the pipeline worker card rendered
   * `error_tail: errors: (2 keys)` — the summary swallowed the actual error
   * string, which is the one thing on that card an operator is looking for.
   * The bound exists to stop a cycle or a pathological nest killing the
   * render, not to ration depth, so it sits just below the deepest shape the
   * routes actually return.
   */
  if (depth >= 4) {
    const n = Array.isArray(v) ? v.length : Object.keys(v as object).length;
    return <span style={{ color: "var(--ink-meta)" }}>({Array.isArray(v) ? `${n} items` : `${n} keys`})</span>;
  }

  if (Array.isArray(v)) {
    if (v.length === 0) return <span style={{ color: "var(--ink-meta)" }}>none</span>;
    return (
      <span>
        {v.slice(0, 8).map((x, i) => (
          <span key={i}>{i > 0 ? "; " : ""}<Value v={x} depth={depth + 1} /></span>
        ))}
        {v.length > 8 ? <span style={{ color: "var(--ink-meta)" }}> · +{v.length - 8} more</span> : null}
      </span>
    );
  }

  const all = Object.entries(v as Record<string, unknown>);
  if (all.length === 0) return <span style={{ color: "var(--ink-meta)" }}>none</span>;
  // Capped like arrays are. `ops_incidents.facts` and `source_refs` are
  // unversioned jsonb, so a wide blob would otherwise render every key inline
  // and push everything else off the card.
  const entries = all.slice(0, 12);
  return (
    <span>
      {all.length > entries.length ? <span style={{ color: "var(--ink-meta)" }}>+{all.length - entries.length} more · </span> : null}
      {entries.map(([k, val], i) => (
        <span key={k} style={{ color: "var(--ink-meta)" }}>
          {i > 0 ? " · " : ""}{k}: <Value v={val} depth={depth + 1} />
        </span>
      ))}
    </span>
  );
}

/** How many fields a row card renders before it starts saying what it dropped. */
const ROW_FIELDS = 14;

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
  /*
   * Failure-shaped and queue fields first, bulk series last. `sparkline` is 24
   * objects and belongs at the end of a card, not in the middle of one.
   */
  const PRIORITY = /error|degraded|failed|stall|queue|dry|overdue|status|warning|unknown|not_reached/i;
  const BULK = /sparkline|series|history|samples/i;
  const rank = (k: string) => (PRIORITY.test(k) ? 0 : BULK.test(k) ? 2 : 1);
  const ordered = [...rest].sort((a, b) => rank(a[0]) - rank(b[0]));
  const dropped = Math.max(0, ordered.length - ROW_FIELDS);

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
        {/*
          * The cut used to be a silent `slice(0, 12)`. A pipeline worker row
          * carries 16 fields, and the four it dropped were `error_tail`,
          * `queue`, `dry_last_run` and `degraded` — the per-worker error tail
          * and the claim-queue depth, on the tab whose entire purpose is worker
          * health, while the envelope shipped a paragraph explaining a field
          * the screen could not show. `sparkline` (24 run objects) ate the
          * budget and the cut landed exactly before `queue`.
          *
          * Ordered so the operational fields survive first, and whatever is
          * still dropped SAYS SO — the row list two hundred lines up already
          * does this ("showing 200 of N"); the card body simply never did.
          */}
        {ordered.slice(0, ROW_FIELDS).map(([k, v]) => (
          typeof v === "object" && v !== null ? (
            <div key={k} style={{ margin: "4px 0" }}>
              <b>{k}:</b>{" "}
              <Value v={v} depth={1} />
            </div>
          ) : (
            <span key={k} style={{ marginRight: 12 }}>
              <b>{k}:</b> {v == null ? "—" : String(v)}
            </span>
          )
        ))}
        {dropped > 0 ? (
          <div className="note" style={{ color: "var(--ink-meta)", marginTop: 4 }}>
            +{dropped} more field{dropped === 1 ? "" : "s"} not shown
          </div>
        ) : null}
      </div>
    </div>
  );
}
