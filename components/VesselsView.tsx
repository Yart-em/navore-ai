"use client";

import { useCallback, useEffect, useState } from "react";
import { Icon } from "./Icon";
import { Age, Empty, ErrorBanner, WrongTap } from "./Primitives";
import { api, ApiError } from "@/lib/ui/client";
import { fmtNum } from "@/lib/ui/format";

/**
 * X54 — the vessel catalog: "who can I call about a ship like this?" Every
 * hull we know (the registry + the MMSI stub lane, its identity claims
 * flagged), and per hull the X42.33(e) truth about the contact lane:
 *   - OWNER-direct vs via-BROKER, visibly distinct (a broker lane is copper,
 *     an owner lane is green);
 *   - company-known is shown WEAKER than a named human with a live channel;
 *   - registry_only renders "registry name only, NO lane" — registry
 *     knowledge is not access (X32), and it never shows a channel;
 *   - "did they ever answer us" is the best X37 reply_status on the lane,
 *     with the evidence quote one click away.
 *
 * The honesty the SOW paid for, visible in the render:
 *   - the funnel line on every filtered view: total → in band → with lane →
 *     with live channel → replied;
 *   - the null-rate footer: "N hulls carry no vessel_contacts row";
 *   - the dwt-unknown bucket, counted and togglable, never silently dropped;
 *   - the receipts caveat: until X52.1 receipts flow, contacted-no-reply
 *     cannot distinguish undelivered from ignored — the column says so;
 *   - enrichment is PROPOSED from a no-lane row (the X40.12 ladder as a
 *     priced action) — the catalog creates no contacts itself.
 */

export interface LanePick {
  contact_id: string;
  name: string | null;
  company_id: string | null;
  company_name: string | null;
  rank_label: string;
  via_group: boolean;
}

export interface HullLane {
  kind: "direct_owner" | "via_broker" | "company_known" | "registry_only" | "none";
  live: boolean;
  disputed: boolean;
  pick: LanePick | null;
  contact_ids: string[];
  company_ids: string[];
  response_state: "confirmed" | "redirected" | "pending" | "unresponsive" | "wrong_contact" | "none";
  response_evidence: { quoted_line: string | null; at: string | null; verdict: string | null } | null;
  receipts: { has_rows: boolean; best: string | null; note: string | null };
  sister_approach: string | null;
  approached: boolean;
}

export interface OwnershipContext {
  registered_owner: string | null;
  commercial_manager: string | null;
  operator: string | null;
  ism_manager: string | null;
  web_listed_operator: string | null;
  source_tier: string | null;
  as_of: string | null;
  stale: boolean;
}

export interface VesselCatalogRow {
  key: string;
  imo: number | null;
  mmsi: number | null;
  name: string | null;
  vessel_class: string | null;
  dwt: number | null;
  built_year: number | null;
  geared: boolean | null;
  crane_spec: string | null;
  flag: string | null;
  sanctions_status: string | null;
  identity_confidence: string | null;
  lane: HullLane;
  response_bucket: "replied" | "contacted_no_reply" | "never_approached";
  ownership: OwnershipContext | null;
}

export interface CatalogFunnel {
  total: number;
  in_band: number;
  dwt_unknown: number;
  with_lane: number;
  with_live_channel: number;
  replied: number;
  replied_off_live: number;
  hulls_without_contacts: number;
  graph_capped: boolean;
}

export interface VesselCatalogResponse {
  grain_note?: string;
  count: number;
  limit: number;
  next_cursor: string | null;
  rows: VesselCatalogRow[];
  funnel: CatalogFunnel;
  footer: { hulls_without_contacts: number; note: string; receipts_note: string };
}

type LaneFilter = "any" | "has_lane" | "no_lane" | "direct_owner" | "via_broker" | "company_known" | "registry_only";
type ResponseFilter = "any" | "replied" | "contacted_no_reply" | "never_approached";

const LANE_CHIPS: [LaneFilter, string][] = [
  ["any", "any lane"],
  ["has_lane", "has lane"],
  ["no_lane", "no lane"],
  ["direct_owner", "owner direct"],
  ["via_broker", "via broker"],
  ["company_known", "company-known"],
  ["registry_only", "registry only"],
];
const RESPONSE_CHIPS: [ResponseFilter, string][] = [
  ["any", "any response"],
  ["replied", "answered us"],
  ["contacted_no_reply", "contacted, no reply"],
  ["never_approached", "never approached"],
];

/** The house input (ChangePassword.tsx's inline style — no input class exists). */
const dwtInputStyle: React.CSSProperties = {
  width: 76, padding: "4px 8px", fontSize: 12,
  background: "var(--onyx)", color: "var(--bone)",
  border: "1px solid var(--ink-icon)", borderRadius: 8,
};

function catalogUrl(base: { dwtMin: string; dwtMax: string; lane: LaneFilter; response: ResponseFilter; includeUnknown: boolean }, cursor?: string | null): string {
  const p = new URLSearchParams();
  if (base.dwtMin.trim() !== "") p.set("dwt_min", base.dwtMin.trim());
  if (base.dwtMax.trim() !== "") p.set("dwt_max", base.dwtMax.trim());
  if (base.lane !== "any") p.set("lane", base.lane);
  if (base.response !== "any") p.set("response", base.response);
  if (!base.includeUnknown) p.set("include_dwt_unknown", "0");
  if (cursor) p.set("cursor", cursor);
  const qs = p.toString();
  return `/api/data/vessel-catalog${qs ? `?${qs}` : ""}`;
}

export function VesselsView({ onFlag, initial }: { onFlag: (s: string) => void; initial?: VesselCatalogResponse }) {
  const [data, setData] = useState<VesselCatalogResponse | null>(initial ?? null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(!initial);
  const [rows, setRows] = useState<VesselCatalogRow[]>(initial?.rows ?? []);
  const [nextCursor, setNextCursor] = useState<string | null>(initial?.next_cursor ?? null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);

  const [dwtMin, setDwtMin] = useState("");
  const [dwtMax, setDwtMax] = useState("");
  const [lane, setLane] = useState<LaneFilter>("any");
  const [response, setResponse] = useState<ResponseFilter>("any");
  const [includeUnknown, setIncludeUnknown] = useState(true);

  const load = useCallback(async (f: { dwtMin: string; dwtMax: string; lane: LaneFilter; response: ResponseFilter; includeUnknown: boolean }) => {
    setLoading(true);
    setErr(null);
    try {
      const r = await api<VesselCatalogResponse>(catalogUrl(f));
      setData(r);
      setRows(r.rows ?? []);
      setNextCursor(r.next_cursor ?? null);
    } catch (e) {
      setErr(e instanceof ApiError ? `${e.status} — ${e.message}` : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initial) return;   // caller supplied data (SSR/QA) — do not refetch
    void load({ dwtMin: "", dwtMax: "", lane: "any", response: "any", includeUnknown: true });
  }, [initial, load]);

  const applyFilters = useCallback((patch: Partial<{ dwtMin: string; dwtMax: string; lane: LaneFilter; response: ResponseFilter; includeUnknown: boolean }>) => {
    const next = { dwtMin, dwtMax, lane, response, includeUnknown, ...patch };
    if (patch.dwtMin !== undefined) setDwtMin(patch.dwtMin);
    if (patch.dwtMax !== undefined) setDwtMax(patch.dwtMax);
    if (patch.lane !== undefined) setLane(patch.lane);
    if (patch.response !== undefined) setResponse(patch.response);
    if (patch.includeUnknown !== undefined) setIncludeUnknown(patch.includeUnknown);
    void load(next);
  }, [dwtMin, dwtMax, lane, response, includeUnknown, load]);

  const loadOlder = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const r = await api<VesselCatalogResponse>(catalogUrl({ dwtMin, dwtMax, lane, response, includeUnknown }, nextCursor));
      // Keyset, not append-and-pray: the cursor guarantees no overlap, and a
      // duplicate key here would mean the server clause regressed — say so.
      setRows((prev) => {
        const seen = new Set(prev.map((x) => x.key));
        const fresh = (r.rows ?? []).filter((x) => !seen.has(x.key));
        if (fresh.length !== (r.rows ?? []).length) {
          setErr("the next page overlapped rows already shown — the catalog's cursor regressed; refetch before trusting this list");
        }
        return [...prev, ...fresh];
      });
      setNextCursor(r.next_cursor ?? null);
    } catch (e) {
      setErr(e instanceof ApiError ? `${e.status} — ${e.message}` : String(e));
    } finally {
      setLoadingMore(false);
    }
  }, [nextCursor, loadingMore, dwtMin, dwtMax, lane, response, includeUnknown]);

  const funnel = data?.funnel ?? null;

  return (
    <>
      <div className="topbar">
        <span className="eyebrow">Vessels</span>
        <span className="spacer" />
        {data ? <span className="chip">{fmtNum(rows.length)} shown</span> : null}
        {data ? <span className="note" style={{ fontSize: 11 }}>{`keyset pages${nextCursor ? "; more on scroll" : ""} — the registry never rides one request`}</span> : null}
      </div>

      {err ? <ErrorBanner error={err} /> : null}

      <div className="scrollarea">
        <div className="pad">
          <h1>The vessel <em>book</em></h1>
          <p className="sub">
            Every hull we know, and for each: how big is she, do we have a contact lane at all, is it
            the OWNER direct or a BROKER, and has anyone on that lane ever actually answered us.
            Click a row for the evidence quote, the ownership record, and its age.
          </p>

          {/* the filters (X54.2) — every control refetches; the funnel restates
              itself for the filtered view */}
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", marginBottom: 10 }}>
            <span className="eyebrow">DWT</span>
            <input
              style={dwtInputStyle}
              placeholder="min"
              inputMode="numeric"
              value={dwtMin}
              onChange={(e) => setDwtMin(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") applyFilters({ dwtMin: (e.target as HTMLInputElement).value }); }}
              onBlur={(e) => applyFilters({ dwtMin: e.target.value })}
              aria-label="minimum DWT"
            />
            <span style={{ color: "var(--ink-meta)", fontSize: 12 }}>–</span>
            <input
              style={dwtInputStyle}
              placeholder="max"
              inputMode="numeric"
              value={dwtMax}
              onChange={(e) => setDwtMax(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") applyFilters({ dwtMax: (e.target as HTMLInputElement).value }); }}
              onBlur={(e) => applyFilters({ dwtMax: e.target.value })}
              aria-label="maximum DWT"
            />
            <button
              className={`chip${includeUnknown ? " copper" : ""}`}
              onClick={() => applyFilters({ includeUnknown: !includeUnknown })}
              title="hulls with no DWT on record — a named bucket, never silently dropped (X54.2/X2.1)"
            >
              dwt unknown: {funnel ? fmtNum(funnel.dwt_unknown) : "…"}
            </button>
          </div>
          <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginBottom: 6 }}>
            {LANE_CHIPS.map(([k, label]) => (
              <button key={k} className={`chip${lane === k ? " copper" : ""}`} onClick={() => applyFilters({ lane: k })}>
                {label}
              </button>
            ))}
          </div>
          <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginBottom: 12 }}>
            {RESPONSE_CHIPS.map(([k, label]) => (
              <button key={k} className={`chip${response === k ? " copper" : ""}`} onClick={() => applyFilters({ response: k })}>
                {label}
              </button>
            ))}
          </div>

          {funnel ? (
            <p className="note" style={{ marginBottom: 12 }} aria-live="polite">
              <b>{fmtNum(funnel.total)}</b> hulls → <b>{fmtNum(funnel.in_band)}</b> in band →{" "}
              <b>{fmtNum(funnel.with_lane)}</b> with lane → <b>{fmtNum(funnel.with_live_channel)}</b> with live channel →{" "}
              <b>{fmtNum(funnel.replied)}</b> answered
              {funnel.replied_off_live > 0 ? (
                <span title="a confirmed contact sits on a lane whose channel is not currently sendable — named, not summed (X47.D.33f)">
                  {" "}(+{fmtNum(funnel.replied_off_live)} confirmed on lanes whose channel has since died)
                </span>
              ) : null}
              {funnel.graph_capped ? (
                <span className="chip warn" style={{ marginLeft: 8 }} title="the tenant lane graph hit its read cap — lane stages are lower bounds">
                  graph capped — lane counts are lower bounds
                </span>
              ) : null}
            </p>
          ) : null}

          {loading ? (
            <div className="empty" role="status" aria-live="polite">Loading…</div>
          ) : rows.length === 0 ? (
            <Empty title="No hulls in this view">
              The catalog lists every hull in the registry plus the MMSI stub lane. A filtered view
              with zero rows means no hull matches — loosen the band or the lane filter. A no-lane
              hull is where the X40.12 enrichment ladder starts.
            </Empty>
          ) : (
            <>
              <div className="card">
                <div className="card-t">
                  <Icon name="ship" /> Hulls
                  <span className="r">registry + MMSI stub lane</span>
                </div>
                {rows.map((r) => (
                  <VesselRow
                    key={r.key}
                    row={r}
                    open={selected === r.key}
                    onToggle={() => setSelected(selected === r.key ? null : r.key)}
                    onFlag={onFlag}
                  />
                ))}
                {nextCursor ? (
                  <div style={{ padding: "10px 12px" }}>
                    <button className="btn ghost" onClick={() => void loadOlder()} disabled={loadingMore}>
                      {loadingMore ? "Loading…" : "More hulls"}
                    </button>
                  </div>
                ) : null}
              </div>

              {data ? (
                <p className="note" style={{ marginTop: 12 }}>
                  {data.footer.note} — the lane join states its own null rate (X46.7).{" "}
                  {data.footer.receipts_note} Sanctions render from the cached screening state; the
                  catalog never triggers a screen (X42.35a).
                </p>
              ) : null}
            </>
          )}
        </div>
      </div>
    </>
  );
}

/* ── the row ── */

function laneChip(r: VesselCatalogRow) {
  const l = r.lane;
  if (l.kind === "direct_owner" && l.live) {
    return <span className="chip good" title="a contact on an owns/operates link with a sendable channel (X42.33e)">owner direct</span>;
  }
  if (l.kind === "via_broker" && l.live) {
    // visibly distinct from the owner lane: reachable, but through an
    // intermediary — copper, never green
    return <span className="chip copper" title="reached through a broker, not the owner — a real lane, but one removed">via broker</span>;
  }
  if (l.kind === "company_known") {
    return <span className="chip" title="the company is on file, nobody on it can be written to — weaker than a named human with a live channel (X42.33e)">company known — no reachable person</span>;
  }
  if (l.kind === "registry_only") {
    // X32 on our own plane: registry knowledge is not access — NO lane, and
    // never a phone/email rendered from it
    return <span className="chip" title="registry name only — registry knowledge is not access (X32): no lane, no channel">registry name only — no lane</span>;
  }
  return <span className="chip" title="no positive vessel_contacts row on this hull">no lane</span>;
}

function responseChip(r: VesselCatalogRow) {
  const s = r.lane.response_state;
  if (s === "confirmed") {
    return <span className="chip good" title="someone on this lane replied with business content (X37) — the quote is one click away">answered us</span>;
  }
  if (s === "redirected") return <span className="chip" title="replied 'not me, talk to X' — the redirect is captured">redirected</span>;
  if (s === "pending") return <span className="chip" title="we wrote; too early to judge (X37)">contacted — pending</span>;
  if (s === "unresponsive") return <span className="chip" title="we wrote, nothing ever came back (X37)">contacted — no reply</span>;
  if (s === "wrong_contact") return <span className="chip" title="replied 'wrong contact' — tombstoned (X37)">wrong contact</span>;
  if (r.lane.approached) return <span className="chip" title="an approach is on the ledger; no reply verdict yet">approached</span>;
  return <span className="chip" title="no outreach_log row on the lane">never approached</span>;
}

function VesselRow({ row: r, open, onToggle, onFlag }: { row: VesselCatalogRow; open: boolean; onToggle: () => void; onFlag: (s: string) => void }) {
  const subject = `vessel ${r.name ?? r.key}`;
  const headline = r.name ?? "(unnamed hull)";
  const spec = [
    r.vessel_class,
    r.dwt != null ? `${fmtNum(r.dwt)} dwt` : "dwt unknown",
    r.built_year != null ? `blt ${r.built_year}` : null,
    r.geared ? (r.crane_spec ?? "geared") : null,
    r.flag,
  ].filter(Boolean).join(" · ");
  return (
    <>
      <div
        className="msg-row"
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onToggle(); } }}
        style={{ cursor: "pointer", gridTemplateColumns: "minmax(0, 1fr) auto" }}
        title="click for the evidence quote and the ownership record"
      >
        <span className="body" style={{ whiteSpace: "normal" }}>
          <span style={{ fontSize: 14, color: "var(--bone)" }}>
            {headline}
            <span style={{ color: "var(--ink-meta)", fontSize: 12 }}>{r.imo != null ? ` · IMO ${r.imo}` : r.mmsi != null ? ` · MMSI ${r.mmsi}` : ""}</span>
          </span>
          <span style={{ display: "block", fontSize: 12.5, color: "var(--fog)", marginTop: 2 }}>{spec}</span>
          <span style={{ display: "inline-flex", gap: 4, marginTop: 4, flexWrap: "wrap" }}>
            {laneChip(r)}
            {responseChip(r)}
            {r.lane.pick ? (
              <span
                className="chip"
                title={r.lane.pick.via_group
                  ? `group pick (X48): ${r.lane.pick.rank_label} at ${r.lane.pick.company_name ?? "a sister subsidiary"} — a named human anywhere in the group outranks a role mailbox on the hull's own`
                  : `the lane's best contact: ${r.lane.pick.rank_label}`}
              >
                {r.lane.pick.name ?? "role mailbox"}
                {r.lane.pick.company_name ? ` · ${r.lane.pick.company_name}` : ""}
                {r.lane.pick.via_group ? " · group pick" : ""}
              </span>
            ) : null}
            {r.lane.disputed ? (
              <span className="chip warn" title="two operators claim this vessel — the link passes with a flag, never silently (X39.4)">disputed</span>
            ) : null}
            {r.lane.sister_approach ? (
              <span className="chip copper" title={r.lane.sister_approach}>
                <Icon name="link" /> sister approach open
              </span>
            ) : null}
            {r.identity_confidence ? (
              <span className="chip" title={`MMSI-lane identity claim (X13.2): ${r.identity_confidence} — MMSI is reassignable; a claim, never proof. Never laundered into a registry-confirmed row`}>
                AIS claim · {r.identity_confidence}
              </span>
            ) : null}
            {r.sanctions_status === "flagged" ? (
              <span className="chip warn" title="cached screening state — screening itself fires at outreach moment, never from this page (X42.35a)">sanctions: flagged</span>
            ) : (
              <span className="chip" title={`cached screening state: ${r.sanctions_status ?? "unknown"} — the catalog never triggers screening`}>
                screening: {r.sanctions_status ?? "unknown"}
              </span>
            )}
          </span>
        </span>
        <span className="when" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <WrongTap subject={subject} onFlag={onFlag} />
        </span>
      </div>
      {open ? <RowDetail row={r} onFlag={onFlag} /> : null}
    </>
  );
}

/** The one-click-away layer: the evidence quote for the response verdict, the
 *  receipt rollup with its honesty note, the ownership record with its tier
 *  and age, and — on a no-lane hull — the enrichment ladder as a PROPOSAL. */
function RowDetail({ row: r, onFlag }: { row: VesselCatalogRow; onFlag: (s: string) => void }) {
  const o = r.ownership;
  return (
    <div style={{ padding: "8px 14px 12px", borderTop: "1px solid var(--graphite)", display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 14 }}>
      <div>
        <div className="eyebrow" style={{ marginBottom: 6 }}>The lane</div>
        {r.lane.response_evidence?.quoted_line ? (
          <p className="turn-ai" style={{ fontSize: 13, background: "var(--carbon)", border: "1px solid var(--graphite)", borderRadius: 10, padding: "8px 10px", margin: "0 0 8px" }}>
            “{r.lane.response_evidence.quoted_line}”
            <span style={{ display: "block", marginTop: 4, fontSize: 11, color: "var(--ink-meta)" }}>
              the reply that set the verdict{r.lane.response_evidence.at ? <> · <Age iso={r.lane.response_evidence.at} /></> : null}
            </span>
          </p>
        ) : (
          <p className="note" style={{ margin: "0 0 8px" }}>
            {r.lane.response_state === "none" ? "No reply verdict on this lane." : "The verdict carries no quoted line on the ledger."}
          </p>
        )}
        {r.lane.receipts.has_rows ? (
          <p className="note" style={{ margin: "0 0 8px" }}>
            receipts: <b>{r.lane.receipts.best}</b> — sent → delivered → real_open → replied (X52.1);
            an open is a pixel fetch, never proof of a read (X25.5).
          </p>
        ) : r.lane.receipts.note ? (
          <p className="note" style={{ margin: "0 0 8px" }}>{r.lane.receipts.note}</p>
        ) : null}
        {r.lane.kind === "none" ? (
          <p className="note" style={{ margin: 0 }}>
            No lane on this hull.{" "}
            <button
              className="btn ghost"
              style={{ fontSize: 11, padding: "3px 8px" }}
              onClick={(e) => {
                e.stopPropagation();
                // PROPOSED, never fired (X54.3): the X40.12 ladder is a priced
                // action riding the adjudication gates — the catalog creates
                // no contacts itself.
                onFlag(`enrichment proposed for ${r.name ?? r.key} — the X40.12 ladder (registry → operator → pierce) rides the adjudication gates; nothing was fired`);
              }}
            >
              Propose enrichment (X40.12 ladder)
            </button>
          </p>
        ) : null}
      </div>
      <div>
        <div className="eyebrow" style={{ marginBottom: 6 }}>Ownership (registry)</div>
        {o ? (
          <table className="tbl">
            <tbody>
              {([
                ["registered owner", o.registered_owner],
                ["commercial manager", o.commercial_manager],
                ["operator", o.operator],
                ["ISM manager", o.ism_manager],
                ["web-listed operator", o.web_listed_operator],
              ] as [string, string | null][]).filter((x): x is [string, string] => x[1] != null).map(([k, v]) => (
                <tr key={k}>
                  <td style={{ color: "var(--ink-meta)", width: 140 }}>{k}</td>
                  <td>{v}</td>
                </tr>
              ))}
              <tr>
                <td style={{ color: "var(--ink-meta)" }}>source</td>
                <td style={{ color: "var(--ink-meta)", fontSize: 11 }}>
                  {o.source_tier ?? "tier not recorded"}
                  {o.as_of ? <> · as of {o.as_of.slice(0, 10)}</> : null}
                  {o.stale ? (
                    <span className="chip warn" style={{ marginLeft: 6 }} title={`older than a year — a stale registry read is labelled, not trusted (X54.1)`}>
                      stale registry read
                    </span>
                  ) : null}
                </td>
              </tr>
            </tbody>
          </table>
        ) : (
          <p className="note" style={{ margin: 0 }}>
            {r.mmsi != null
              ? "An MMSI-lane identity — no registry ownership record by construction (X13.2)."
              : "No ownership record on file for this hull."}
          </p>
        )}
      </div>
    </div>
  );
}
