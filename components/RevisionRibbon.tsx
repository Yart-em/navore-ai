"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/ui/client";
import { Age } from "@/components/Primitives";
import { Icon } from "@/components/Icon";

/**
 * The estimate revision chain, as a ribbon (E2 / SOW F12 estimate card).
 *
 * `lib/estimates/revisions.ts` and `/api/estimates/revisions` shipped the
 * immutable chain and the edit taxonomy; nothing rendered it, so a desk could
 * not see what it had changed from the AI's original — which is the entire
 * point of seeding revision 0 from the estimate.
 *
 * ── What this must not get wrong ──────────────────────────────────────────
 *
 * **Revision 0 is the AI original.** The chain is seeded from it precisely so
 * the AI-vs-desk delta is legible, and the endpoint goes out of its way to keep
 * it even when truncating. So it is labelled as the original, never as just
 * another row.
 *
 * **A truncated chain says so, at the gap.** The API returns
 * `gap_after_revision_no` when it kept revision 0, then a hole, then the tail.
 * Rendering those adjacent would read as "the desk changed the vessel, then the
 * rate" when eleven revisions sat in between.
 *
 * **Retracted revisions stay visible, struck.** The chain is immutable and a
 * retraction is a row, not a delete. Hiding them would make the ribbon a
 * different story from the audit trail.
 *
 * The classification vocabulary is typed locally rather than imported from
 * `lib/estimates/classify.ts`: these values arrive as JSON from the API, and
 * that module is another session's and was mid-rewrite when this was written.
 * A UI that imports a type it only ever receives as data buys a build
 * dependency for nothing.
 */

type EditClass =
  | "source_correction" | "vessel_correction" | "market_correction"
  | "preference" | "scenario" | string;

interface ClassifiedEdit {
  field: string;
  from?: unknown;
  to?: unknown;
  class?: EditClass;
}

interface Revision {
  id: string;
  revision_no: number;
  edited_fields: ClassifiedEdit[];
  edit_classes: Record<string, { class: EditClass; confident: boolean }>;
  confirmed?: boolean;
  retracted_at?: string | null;
  retraction_reason?: string | null;
  source: string;
  engine_version: string | null;
  created_at: string;
}

interface ChainResponse {
  count: number;
  total: number;
  truncated: boolean;
  gap_after_revision_no?: number;
  head_revision_no: number | null;
  revisions: Revision[];
}

/**
 * What each class MEANS to the desk, in its own words.
 *
 * The taxonomy exists so corrections can teach the system — a
 * `source_correction` says the data was wrong, a `preference` says the desk
 * works differently, and only the first should ever move a prior. Labelling
 * them all "edit" would throw that distinction away at the last step.
 */
const CLASS_LABEL: Record<string, { label: string; hint: string }> = {
  source_correction: { label: "source was wrong", hint: "The underlying datum was wrong. This teaches the extractor." },
  vessel_correction: { label: "vessel detail", hint: "A ship particular the system had wrong or did not know." },
  market_correction: { label: "market level", hint: "The market input was off — bunkers, rate, port cost." },
  preference: { label: "how this desk works", hint: "Not a correction: a standing preference of this desk." },
  scenario: { label: "what-if", hint: "An exploration, not a claim that the original was wrong." },
};
const classOf = (c?: EditClass) => (c && CLASS_LABEL[c]) || null;

const short = (v: unknown) => {
  if (v == null) return "—";
  if (typeof v === "number") return v.toLocaleString("en-US", { maximumFractionDigits: 2 });
  const s = String(v);
  return s.length > 28 ? `${s.slice(0, 27)}…` : s;
};

export function RevisionRibbon({ estimateId, framed = false }: {
  estimateId: string | null;
  /** Draw the card frame HERE, so it appears only when there is something in
   *  it. The caller used to draw it unconditionally and got a titled empty box
   *  whenever this returned null. */
  framed?: boolean;
}) {
  const [chain, setChain] = useState<ChainResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  /* True on mount, not only false on cleanup — StrictMode preserves refs
     across its simulated remount, so a cleanup-only guard latches false and
     every later response is silently discarded. */
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const load = useCallback(async (id: string) => {
    try {
      const r = await api<ChainResponse>(`/api/estimates/revisions?estimate_id=${encodeURIComponent(id)}`);
      if (live.current) { setChain(r); setError(null); }
    } catch (e) {
      if (!live.current) return;
      setChain(null);
      // 404 is a real answer (no chain yet), not a failure worth alarming over.
      setError(e instanceof ApiError && e.status === 404 ? null : e instanceof ApiError ? `${e.status} — ${e.message}` : String(e));
    }
  }, []);

  useEffect(() => { if (estimateId) void load(estimateId); }, [estimateId, load]);

  if (!estimateId || (!chain && !error)) return null;
  if (error) {
    return <div className="note" style={{ color: "var(--ink-err)", marginTop: 10 }}>Revision history unavailable: {error}</div>;
  }
  if (!chain || chain.revisions.length <= 1) {
    // One row is the AI original with nothing changed. Saying "no edits" is
    // more useful than an empty ribbon the reader has to interpret.
    return (
      <div className="note" style={{ marginTop: 10, color: "var(--ink-meta)" }}>
        No desk edits — this is the estimate as the engine produced it.
      </div>
    );
  }

  const list = <RevisionList chain={chain} />;
  if (!framed) return list;
  return (
    <div className="card" style={{ marginBottom: 4 }}>
      <div className="card-t"><Icon name="calc" /><span>Estimate revisions</span></div>
      {list}
    </div>
  );
}

/**
 * The chain itself, as a pure function of the payload. Split for the same
 * reason as `UpdateCard`, `NegotiationResult` and `PrecisionPanel`: `api()`
 * throws 401 before it fetches, so the only state a harness can reach through
 * the container is the error one — and the two things most worth looking at
 * here (the truncation gap and a struck retraction) live in the populated one.
 */
export function RevisionList({ chain }: { chain: ChainResponse }) {
  return (
    <div style={{ marginTop: 12 }}>
      <div className="eyebrow" style={{ marginBottom: 8 }}>
        What changed{chain.count < chain.total ? ` · showing ${chain.count} of ${chain.total}` : ""}
      </div>

      {chain.revisions.map((r, i) => {
        const retracted = Boolean(r.retracted_at);
        const isOriginal = r.revision_no === 0;
        const isHead = r.revision_no === chain.head_revision_no;
        const gapAfter = chain.gap_after_revision_no != null && r.revision_no === chain.gap_after_revision_no;
        return (
          <div key={r.id}>
            <div
              className="msg-row"
              style={{
                display: "block", padding: "8px 10px", borderRadius: 8, marginBottom: 6,
                /* NOT `opacity`. Dimming the row to 0.6 composited the edit
                   lines to 2.98:1 and the "retracted" chip itself to 2.48:1 —
                   the label telling you the revision was withdrawn became the
                   least legible thing in the ribbon. The line-through and the
                   chip carry the state; contrast stays at AA. */
                borderLeft: retracted ? "2px solid var(--ember)" : undefined,
              }}
            >
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <span className={isHead ? "chip copper" : "chip"}>
                  {isOriginal ? "AI original" : `rev ${r.revision_no}`}
                </span>
                {r.confirmed ? <span className="chip good">confirmed</span> : null}
                {retracted ? <span className="chip warn">retracted</span> : null}
                <span className="note" style={{ marginLeft: "auto" }}>
                  <Age iso={r.created_at} />
                </span>
              </div>

              {isOriginal && r.edited_fields.length === 0 ? (
                <div className="note" style={{ marginTop: 6 }}>
                  The estimate as the engine produced it. Everything below is the desk.
                </div>
              ) : null}

              {r.edited_fields.map((e, j) => {
                const meta = classOf(e.class ?? r.edit_classes?.[e.field]?.class);
                const confident = r.edit_classes?.[e.field]?.confident;
                return (
                  <div key={j} className="note" style={{ marginTop: 6, textDecoration: retracted ? "line-through" : undefined }}>
                    <b>{e.field}</b>{" "}
                    <span className="num">{short(e.from)}</span> → <span className="num">{short(e.to)}</span>
                    {meta ? (
                      <>
                        {" "}
                        <span className="chip" title={meta.hint}>{meta.label}</span>
                        {/* An unconfident classification is shown as unsure, not
                            silently promoted — only a confident source_correction
                            should ever be allowed to move a prior. */}
                        {confident === false ? (
                          <span className="pv asm" style={{ marginLeft: 4 }}>unsure</span>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                );
              })}

              {retracted && r.retraction_reason ? (
                <div className="note" style={{ marginTop: 6, color: "var(--ink-meta)" }}>
                  Retracted: {r.retraction_reason}
                </div>
              ) : null}
            </div>

            {/* `truncated` is computed before rev 0 is prepended and `count`
                after, so at exactly MAX_CHAIN+1 revisions the two disagree and
                the chain is contiguous. Gate on the actual hole size. */}
            {gapAfter && chain.total - chain.count > 0 && i < chain.revisions.length - 1 ? (
              // Without this the original and the tail read as consecutive.
              <div className="note" style={{ margin: "2px 0 8px 10px", color: "var(--ink-meta)" }}>
                <Icon name="chev" /> {chain.total - chain.count} earlier revision{chain.total - chain.count === 1 ? "" : "s"} not shown
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
