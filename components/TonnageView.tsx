"use client";

import { useEffect, useState } from "react";
import { Icon } from "./Icon";
import { Age, Confidence, Empty, ErrorBanner, Figure } from "./Primitives";
import { api, ApiError } from "@/lib/ui/client";
import { fmtNum, freshnessStep } from "@/lib/ui/format";

/**
 * Tonnage board (SOW F12): corroborated open positions with confidence pills,
 * source counts and freshness fading. Never a bare number — every row shows how
 * many independent sources stand behind it and how old the newest one is, and
 * the whole row rides the gray ramp down as it ages.
 */

export interface TonnageRow {
  subject_key: string;
  imo: number | null;
  vessel_name: string | null;
  vessel_class: string | null;
  dwt: number | null;
  combined_confidence: number | null;
  current_score: number | null;
  n_logical_sources: number | null;
  n_evidence: number | null;
  window_from: string | null;
  last_seen_at: string | null;
}
export interface TonnageResponse { grain_note?: string; count: number; rows: TonnageRow[] }

export function TonnageView({ onFlag, initial }: { onFlag: (s: string) => void; initial?: TonnageResponse }) {
  const [data, setData] = useState<TonnageResponse | null>(initial ?? null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(!initial);

  useEffect(() => {
    if (initial) return;   // caller supplied data (SSR/QA) — do not refetch
    let live = true;
    void (async () => {
      try {
        const r = await api<TonnageResponse>("/api/data/open-tonnage");
        if (live) setData(r);
      } catch (e) {
        if (live) setErr(e instanceof ApiError ? `${e.status} — ${e.message}` : String(e));
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => { live = false; };
  }, [initial]);

  const rows = data?.rows ?? [];

  return (
    <>
      <div className="topbar">
        <span className="eyebrow">Tonnage</span>
        <span className="spacer" />
        {data ? <span className="chip">{fmtNum(data.count)} positions</span> : null}
      </div>

      {err ? <ErrorBanner error={err} /> : null}

      <div className="scrollarea">
        <div className="pad">
          <h1>Open <em>tonnage</em></h1>
          <p className="sub">
            Corroborated positions only, scored by decay. The score is not a guess about the
            vessel — it is how much the ledger still believes this position, given its age and
            how many independent sources reported it.
          </p>

          {loading ? (
            <div className="empty">Loading…</div>
          ) : rows.length === 0 ? (
            <Empty title="No corroborated positions yet">
              Positions appear once extraction and the resolver have agreed on them. If the desk’s
              traffic is flowing and this stays empty, the vessel registry seed is the usual
              cause — the resolver says so loudly in its worker stats.
            </Empty>
          ) : (
            <div className="card">
              <div className="card-t">
                <Icon name="ship" /> Positions
                <span className="r">{data?.grain_note ?? "private plane · corroborated facets"}</span>
              </div>
              <div style={{ overflowX: "auto" }}>
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>Vessel</th><th>Class</th><th>Dwt</th>
                      <th>Confidence</th><th>Sources</th><th>Evidence</th><th>Last seen</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => {
                      const step = freshnessStep(r.last_seen_at);
                      return (
                        <tr key={r.subject_key} className={`fresh-${step}`}>
                          <td style={{ color: "inherit" }}>
                            <Figure
                              value={r.vessel_name ?? r.subject_key}
                              pv={r.imo ? "src" : "asm"}
                              subject={`vessel ${r.vessel_name ?? r.subject_key}`}
                              onFlag={onFlag}
                            />
                          </td>
                          <td style={{ color: "var(--fog)" }}>{r.vessel_class ?? "—"}</td>
                          <td>{fmtNum(r.dwt)}</td>
                          <td>
                            <Confidence score={r.current_score} nSources={r.n_logical_sources} />
                          </td>
                          <td>{fmtNum(r.n_logical_sources)}</td>
                          <td style={{ color: "var(--ink-meta)" }}>{fmtNum(r.n_evidence)}</td>
                          <td><Age iso={r.last_seen_at} /></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p className="note" style={{ marginTop: 12 }}>
                <b>Sources</b> counts distinct logical sources after common-root dedup — five brokers
                forwarding one circular is <b>one</b> source, not five. Rows fade down the gray ramp
                as they age; a single-source row says so rather than wearing a confident number.
              </p>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
