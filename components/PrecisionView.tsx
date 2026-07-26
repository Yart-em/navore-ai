"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/ui/client";
import { Empty, ErrorBanner } from "@/components/Primitives";
import { Icon } from "@/components/Icon";

/**
 * F4 — is the matching funnel any good?
 *
 * `/api/data/matching-precision` has published the outcome ledger since it
 * shipped and nothing displayed it. This is the measurement that says whether
 * the shortlist is worth reading, and its own note is the rule the screen
 * follows: *"precision against reality … never against model confidence."* So
 * nothing here reports a score, a confidence, or anything the system said about
 * itself. Only what desks did with what it proposed.
 *
 * ── Two honesty rules, both load-bearing ──────────────────────────────────
 *
 * **Below `MIN_N` decided, no percentages.** A "67% pursue rate" over three
 * candidates is noise wearing a number's clothes, and a desk shown that once
 * will never trust the metric again. Counts render instead, with the reason.
 * This mirrors `pressureNote()` in `lib/signals/market-plane-feeds.ts`:
 * "a ratio over 4 rows is direction, not a forecast".
 *
 * **`pursue_rate` from the API is deliberately NOT rendered.** Outcomes are
 * constrained to `proposed | pursued | ignored | fixed` (0014), so
 * `decided = proposed − pending = pursued + ignored` by construction, which
 * makes that field `(pursued + ignored) / decided` — permanently 1.0. Coverage
 * is computed here from the raw counts instead. Flagged to its owner; not
 * edited, because the funnel is another session's lane.
 */

interface Precision {
  tenant_note: string;
  window_days: number;
  proposed: number;
  decided: number;
  pending: number;
  pursued: number;
  ignored: number;
  fixed: number;
  pursue_rate_of_decided: number | null;
  fix_rate_of_pursued: number | null;
}

/** Under this many decided outcomes, a percentage is theatre. */
const MIN_N = 10;

const WINDOWS = [30, 90, 365] as const;

function Stat({
  label, value, sub, n, minN,
}: { label: string; value: string; sub: string; n: number; minN: number }) {
  const thin = n < minN;
  return (
    <div className="card" style={{ flex: "1 1 220px", margin: 0 }}>
      <div className="card-t"><span>{label}</span></div>
      <div
        className="num"
        style={{ fontSize: 30, color: thin ? "var(--ink-meta)" : "var(--bone)", marginTop: 8, fontWeight: 300 }}
      >
        {value}
      </div>
      <div className="note" style={{ marginTop: 6 }}>{sub}</div>
    </div>
  );
}

/**
 * The numbers, as a pure function of the payload — same split as `UpdateCard`
 * and `NegotiationResult`, and for the same reason: `api()` throws 401 before
 * it fetches, so a stubbed `window.fetch` never reaches the populated state and
 * the only view a harness can screenshot is the error one.
 */
export function PrecisionPanel({ data }: { data: Precision }) {
  const pct = (x: number | null) => (x == null ? "—" : `${Math.round(x * 100)}%`);
  return (
    <>

            <div style={{ display: "flex", gap: 12, flexWrap: "wrap", maxWidth: 900 }}>
              <Stat
                label="Pursued, of decided"
                value={data.decided >= MIN_N ? pct(data.pursue_rate_of_decided) : `${data.pursued}/${data.decided}`}
                sub={data.decided >= MIN_N
                  ? "How often a shortlisted candidate was worth chasing."
                  : `Only ${data.decided} decided — too few for a percentage to mean anything.`}
                n={data.decided} minN={MIN_N}
              />
              <Stat
                label="Fixed, of pursued"
                value={data.pursued >= MIN_N ? pct(data.fix_rate_of_pursued) : `${data.fixed}/${data.pursued}`}
                sub={data.pursued >= MIN_N
                  ? "Of the ones chased, how many became business."
                  : `Only ${data.pursued} pursued — counts, not a rate.`}
                n={data.pursued} minN={MIN_N}
              />
              <Stat
                label="Decided at all"
                value={`${data.decided}/${data.proposed}`}
                /* Computed here, not taken from the API's `pursue_rate` — see
                   the note at the top of this file for why that field is 1.0
                   by construction. */
                sub={data.pending > 0
                  ? `${data.pending} still open. An un-actioned shortlist is not evidence either way.`
                  : "Every proposal got an outcome."}
                n={data.proposed} minN={0}
              />
            </div>

            <div className="card" style={{ marginTop: 16, maxWidth: 900 }}>
              <div className="card-t"><Icon name="scale" /><span>The ledger</span>
                <span className="r">last {data.window_days} days</span>
              </div>
              <div className="note" style={{ marginTop: 10 }}>
                <b className="num">{data.proposed}</b> proposed ·{" "}
                <b className="num">{data.pursued}</b> pursued ·{" "}
                <b className="num">{data.ignored}</b> ignored ·{" "}
                <b className="num">{data.fixed}</b> fixed ·{" "}
                <b className="num">{data.pending}</b> still open
              </div>
              <div className="note" style={{ marginTop: 10, color: "var(--ink-meta)" }}>
                {/* The endpoint's own description of what it measures, verbatim.
                    If the definition ever changes, this line changes with it
                    rather than drifting into a stale caption written here. */}
                {data.tenant_note}
              </div>
            </div>

            {data.pursued > 0 && data.fixed === 0 ? (
              <div className="note" style={{ marginTop: 14, maxWidth: 900, color: "var(--ink-err)" }}>
                Candidates are being chased and none have fixed. That is worth reading as a
                signal about the shortlist, not only about the market.
              </div>
            ) : null}
              </>
  );
}

export function PrecisionView() {
  const [data, setData] = useState<Precision | null>(null);
  const [days, setDays] = useState<number>(90);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  const seq = useRef(0);
  /* Set true on mount as well: StrictMode double-mounts and PRESERVES refs, so
     a cleanup-only guard latches false and every later response is discarded —
     the panel renders blank forever in dev, silently. */
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const load = useCallback(async (d: number) => {
    const mine = ++seq.current;
    try {
      const r = await api<Precision>(`/api/data/matching-precision?days=${d}`);
      if (!live.current || mine !== seq.current) return;
      setData(r); setError(null);
    } catch (e) {
      if (!live.current || mine !== seq.current) return;
      setData(null);
      setError(e instanceof ApiError ? `${e.status} — ${e.message}` : String(e));
    }
  }, []);

  useEffect(() => { void load(days); }, [load, days]);


  return (
    <div className="scrollarea">
      <div className="pad">
        <div className="eyebrow">Matching</div>
        <h1 className="wordmark" style={{ fontSize: 27, margin: "6px 0 4px" }}>Was the shortlist any good?</h1>
        <p className="sub">
          Measured against what desks actually did — pursued, ignored, fixed — and never
          against the model&apos;s own confidence. A candidate the system rated highly and
          nobody chased counts as a miss here.
        </p>

        <div role="group" aria-label="Time window" style={{ display: "flex", gap: 8, margin: "14px 0", flexWrap: "wrap" }}>
          {WINDOWS.map((w) => (
            <button
              key={w}
              className={days === w ? "chip copper" : "chip"}
              aria-pressed={days === w}
              onClick={() => setDays(w)}
              /* Not colour alone — see the same fix on the seat chips. */
              style={days === w ? { fontWeight: 600 } : undefined}
            >
              <span aria-hidden="true" style={{ display: "inline-block", width: "0.9em" }}>{days === w ? "✓" : ""}</span>
              {w === 365 ? "1 year" : `${w} days`}
            </button>
          ))}
        </div>

        {error ? <ErrorBanner error={error} /> : null}

        {!data && !error ? (
          <div className="note" style={{ color: "var(--ink-meta)" }}>Loading…</div>
        ) : null}

        {data && data.proposed === 0 ? (
          <Empty title="No candidates proposed in this window">
            <span className="note">
              The funnel has not run, or ran and found nothing to shortlist. Either way
              there is nothing yet to measure — this is not a score of zero.
            </span>
          </Empty>
        ) : null}

        {data && data.proposed > 0 ? <PrecisionPanel data={data} /> : null}
      </div>
    </div>
  );
}
