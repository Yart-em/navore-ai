"use client";

import { useCallback, useRef, useState } from "react";
import { api, ApiError } from "@/lib/ui/client";
import { Empty, WrongTap, useToast } from "@/components/Primitives";
import { Icon } from "@/components/Icon";

/**
 * F5 — the negotiation copilot, surfaced.
 *
 * `lib/negotiation/**` and `/api/negotiation/quote` shipped complete: hot-path
 * extraction, verification against our own breakeven and the market cell, a
 * leverage read, and priced strategy options. No broker could run one.
 *
 * ── What this view refuses to do ───────────────────────────────────────────
 *
 * **It never sends anything.** A counter is drafted here and leaves through the
 * approval-gated outreach flow, exactly as before. The one thing a negotiation
 * surface must not become is a send button.
 *
 * **It never shows a number without its basis.** `gaps` is rendered as part of
 * the answer, not as diagnostics — `copilot.ts` is explicit that "a desk acting
 * on these numbers has to see what could not be established". An unresolved
 * rate basis is stated in the same breath as the rate, because a rate whose
 * basis is unknown does not aggregate into a cell and is not compared against
 * one; presenting it beside a market verdict without that caveat would be the
 * single most misleading thing this screen could do.
 *
 * **`assumed` never renders like `sourced`.** Each priced option carries its
 * own provenance, because the recommend and the walk-away can differ.
 */

interface Verification {
  verdict: "below_breakeven" | "thin" | "workable" | "strong" | "unverifiable";
  vs_breakeven: number | null;
  vs_breakeven_pct: number | null;
  vs_market: number | null;
  vs_market_pct: number | null;
  market_z: number | null;
  basis_note: string;
  gaps: string[];
}
interface LeverageFactor {
  id: string; label: string; direction: string; magnitude: number; known: boolean; evidence: string;
}
interface Leverage {
  score: number | null; factors: LeverageFactor[]; unknown: string[]; summary: string;
}
interface PricedOption {
  kind: "recommend" | "expected_settle" | "walk_away" | "risk";
  value: number | null; unit: string; rationale: string;
  derived_from: string[]; source: "sourced" | "assumed";
  bound?: "floor" | "ceiling" | null;
  /** Null when priced; otherwise why this option has no number. */
  unavailable?: string | null;
}
interface Strategy {
  options: PricedOption[];
  direction: "push_down" | "hold_up" | "both_ways" | "undetermined";
  blocked: string | null;
}
interface QuoteResult {
  quote: {
    id: string | null; value: number | null; unit: string | null; currency: string | null;
    firmness: string | null; quoted_by: string | null;
    basis: string | null; basis_known: boolean; basis_gap: string | null; confidence: number | null;
  };
  verification: Verification | null;
  leverage: Leverage;
  strategy: Strategy;
  gaps: string[];
  timing: { total_ms: number; extraction_ms: number };
}

const SEATS = ["charterer", "owner", "operator"] as const;

const VERDICT: Record<Verification["verdict"], { label: string; chip: string; note: string }> = {
  below_breakeven: { label: "Below breakeven", chip: "chip warn", note: "Accepting this loses money against our own engine run." },
  thin: { label: "Thin", chip: "chip warn", note: "Above breakeven, but not by enough to absorb a surprise." },
  workable: { label: "Workable", chip: "chip", note: "Clears breakeven with room." },
  strong: { label: "Strong", chip: "chip good", note: "Well clear of breakeven and of the market read." },
  unverifiable: { label: "Unverifiable", chip: "chip", note: "No engine run or no market read to check this against — the number is unjudged, not judged fine." },
};

const OPTION_LABEL: Record<PricedOption["kind"], string> = {
  recommend: "Counter at",
  expected_settle: "Likely settles near",
  walk_away: "Walk away",
  risk: "Risk",
};

/**
 * `usd_per_day` is a machine unit. A naive `replace(/_/g, "/")` rendered it as
 * "usd/per/day", and printing the currency alongside then produced
 * "18,750 usd/per/day USD" — three ways of saying dollars in one line.
 * Unknown units pass through unchanged rather than being mangled by a rule
 * that was never written for them.
 */
const UNIT_LABEL: Record<string, string> = {
  usd_per_day: "$/day",
  usd_per_mt: "$/mt",
  usd_lumpsum: "$ lumpsum",
  pct: "%",
};
const unitLabel = (u?: string | null) => (u ? UNIT_LABEL[u] ?? u.replace(/_/g, " ") : "");

const fmt = (n: number | null, unit?: string | null) =>
  n == null ? "—" : `${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}${unit ? ` ${unitLabel(unit)}` : ""}`;

/**
 * The read itself, as a pure function of the result.
 *
 * Split out for the same reason `UpdateCard` is: `api()` throws 401 before it
 * fetches, so the populated state cannot be reached in a preview harness, and
 * every screenshot pass here has caught something the types and tests could
 * not. It also makes the panel renderable inside a thread later without
 * dragging the composer along.
 */
export function NegotiationResult({ result, onFlag }: { result: QuoteResult; onFlag: (s: string) => void }) {
  const v = result.verification;
  return (
    <>

              {/* ── The rate, with its basis attached ───────────────────── */}
              <div className="card rise" style={{ marginTop: 18 }}>
                <div className="card-t">
                  <Icon name="tag" />
                  <span style={{ fontSize: 14, letterSpacing: "normal", textTransform: "none", color: "var(--bone)" }}>
                    Heard: {fmt(result.quote.value, result.quote.unit)}
                    {/* Currency only when the unit does not already carry it —
                        "18,750 $/day USD" says dollars twice. */}
                    {result.quote.currency && !UNIT_LABEL[result.quote.unit ?? ""] ? ` ${result.quote.currency}` : ""}
                  </span>
                  {result.quote.firmness ? <span className="chip">{result.quote.firmness}</span> : null}
                  {v ? <span className={VERDICT[v.verdict].chip}>{VERDICT[v.verdict].label}</span> : null}
                  <span className="r">{result.timing.total_ms} ms</span>
                </div>

                {/* An unresolved basis is stated WITH the rate, never below the
                    fold. `verify.ts`: a rate whose basis is unknown does not
                    aggregate into a cell and is not compared against one. */}
                {!result.quote.basis_known ? (
                  <div className="note" style={{ marginTop: 10, color: "var(--ink-err)" }}>
                    <b>Rate basis unresolved</b>
                    {result.quote.basis_gap ? ` (${result.quote.basis_gap})` : ""} — this rate is
                    not compared against the market cell and will not aggregate into one.
                    Any market line below is absent for that reason, not because the market is quiet.
                  </div>
                ) : (
                  <div className="note" style={{ marginTop: 10 }}>
                    <b>Basis:</b> {result.quote.basis}
                  </div>
                )}

                {v ? (
                  <div className="note" style={{ marginTop: 10 }}>
                    <b>{VERDICT[v.verdict].label}.</b> {VERDICT[v.verdict].note}
                    <div style={{ marginTop: 6 }}>
                      vs our breakeven:{" "}
                      <span className="num">
                        {v.vs_breakeven == null ? "—" : `${v.vs_breakeven > 0 ? "+" : ""}${fmt(v.vs_breakeven)}`}
                      </span>
                      {v.vs_breakeven_pct != null ? ` (${v.vs_breakeven_pct > 0 ? "+" : ""}${v.vs_breakeven_pct.toFixed(1)}%)` : ""}
                      {v.vs_market != null ? (
                        <>
                          {" · vs market: "}
                          <span className="num">{v.vs_market > 0 ? "+" : ""}{fmt(v.vs_market)}</span>
                          {v.market_z != null ? ` (${v.market_z.toFixed(1)} spreads out)` : ""}
                        </>
                      ) : null}
                    </div>
                    <div style={{ marginTop: 4, color: "var(--ink-meta)" }}>{v.basis_note}</div>
                  </div>
                ) : null}
              </div>

              {/* ── Gaps: part of the answer ────────────────────────────── */}
              {result.gaps.length > 0 || (v?.gaps.length ?? 0) > 0 ? (
                <div className="banner err" role="note" style={{ borderRadius: 10, marginTop: 12, display: "block" }}>
                  <b style={{ color: "var(--bone)" }}>What could not be established</b>
                  <ul style={{ margin: "8px 0 0 18px", padding: 0 }}>
                    {[...result.gaps, ...(v?.gaps ?? [])].map((g, i) => (
                      <li key={i} className="note" style={{ margin: "3px 0" }}>{g}</li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {/* ── Strategy ────────────────────────────────────────────── */}
              <div className="card rise d1" style={{ marginTop: 12 }}>
                <div className="card-t">
                  <Icon name="scale" />
                  <span>Options</span>
                  <span className="chip">{result.strategy.direction.replace(/_/g, " ")}</span>
                </div>
                {result.strategy.blocked ? (
                  <div className="note" style={{ marginTop: 10, color: "var(--ink-err)" }}>
                    No priced options: {result.strategy.blocked}
                  </div>
                ) : (
                  result.strategy.options.map((o, i) => (
                    <div key={i} className="note" style={{ marginTop: 10 }}>
                      <b>
                        {OPTION_LABEL[o.kind]}
                        {/* Which side of the number the bound sits on. Without
                            it, a desk comparing a heard rate to "walk away" has
                            to re-derive its own seat to know the direction. */}
                        {o.kind === "walk_away" && o.bound ? ` (${o.bound})` : ""}:
                      </b>{" "}
                      {o.value == null ? (
                        // A bare "—" invites the reader to supply their own
                        // reason, and the engine already knows the real one.
                        <span style={{ color: "var(--ink-err)" }}>
                          not priced{o.unavailable ? ` — ${o.unavailable}` : ""}
                        </span>
                      ) : (
                        <>
                          <span className="num">{fmt(o.value, o.unit)}</span>{" "}
                          <span className={o.source === "sourced" ? "pv src" : "pv asm"}>{o.source}</span>
                        </>
                      )}
                      <div style={{ marginTop: 3 }}>{o.rationale}</div>
                      {o.derived_from.length > 0 ? (
                        <div style={{ marginTop: 3, color: "var(--ink-meta)" }}>
                          From: {o.derived_from.join(" · ")}
                        </div>
                      ) : null}
                    </div>
                  ))
                )}
              </div>

              {/* ── Leverage ────────────────────────────────────────────── */}
              <div className="card rise d2" style={{ marginTop: 12 }}>
                <div className="card-t">
                  <Icon name="anchor" />
                  <span>Leverage</span>
                  {result.leverage.score != null ? (
                    <span className={result.leverage.score >= 0 ? "chip good" : "chip warn"}>
                      {result.leverage.score >= 0 ? "ours" : "theirs"} {Math.abs(result.leverage.score).toFixed(2)}
                    </span>
                  ) : (
                    <span className="chip">unknown</span>
                  )}
                </div>
                <div className="note" style={{ marginTop: 10 }}>{result.leverage.summary}</div>
                {result.leverage.factors.map((f) => (
                  <div key={f.id} className="note" style={{ marginTop: 8 }}>
                    <b>{f.label}</b>{" "}
                    <span className={f.known ? "pv src" : "pv asm"}>{f.known ? "known" : "unknown"}</span>
                    <div style={{ color: "var(--ink-meta)" }}>{f.evidence}</div>
                  </div>
                ))}
                {result.leverage.unknown.length > 0 ? (
                  // Named, not omitted: a leverage score built on three of six
                  // factors is a different claim from one built on all six.
                  <div className="note" style={{ marginTop: 10, color: "var(--ink-meta)" }}>
                    Not established: {result.leverage.unknown.join("; ")}
                  </div>
                ) : null}
                <div style={{ marginTop: 12 }}>
                  <WrongTap subject={`negotiation read: ${fmt(result.quote.value, result.quote.unit)}`} onFlag={onFlag} />
                </div>
              </div>
                </>
  );
}

export function NegotiationView({ onFlag }: { onFlag: (s: string) => void }) {
  const [message, setMessage] = useState("");
  const [seat, setSeat] = useState<string>("charterer");
  const [result, setResult] = useState<QuoteResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { toast, node: toastNode } = useToast();
  const live = useRef(true);

  const run = useCallback(async () => {
    const text = message.trim();
    if (!text || busy) return;
    setBusy(true); setError(null);
    try {
      const r = await api<QuoteResult>("/api/negotiation/quote", {
        method: "POST",
        body: JSON.stringify({ message: text, acting_for: seat }),
      });
      if (live.current) setResult(r);
    } catch (e) {
      if (live.current) {
        setError(
          e instanceof ApiError && e.status === 413
            ? "That message is too long to read in one turn — paste the part carrying the rate."
            : e instanceof ApiError ? `${e.status} — ${e.message}` : String(e),
        );
      }
    } finally {
      if (live.current) setBusy(false);
    }
  }, [message, seat, busy]);

  const v = result?.verification ?? null;

  return (
    <div className="scrollarea">
      <div className="pad">
        <div className="eyebrow">Negotiation</div>
        <h1 className="wordmark" style={{ fontSize: 27, margin: "6px 0 4px" }}>Read a counter</h1>
        <p className="sub">
          Paste what came back from the counterparty. You get the rate as extracted, checked
          against our own voyage breakeven and the market cell, a leverage read, and priced
          options. <b>Nothing is sent from here</b> — a counter you decide to send still goes
          through the approval flow.
        </p>

        <div style={{ maxWidth: 820 }}>
          <div className="composer" style={{ padding: 12 }}>
            <textarea
              rows={4}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="e.g. Owners counter USD 18,750 per day, 30 days WOG, dely DOP Singapore, subject to board approval…"
              aria-label="Counterparty message"
            />
          </div>

          <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 12, flexWrap: "wrap" }}>
            <span className="eyebrow">Acting for</span>
            {/* The seat is not cosmetic: it decides whether walk-away is a floor
                or a ceiling, and which way the strategy pushes. There is no
                neutral seat, so it is asked for up front rather than guessed. */}
            {SEATS.map((s) => (
              <button
                key={s}
                className={seat === s ? "chip copper" : "chip"}
                aria-pressed={seat === s}
                onClick={() => setSeat(s)}
              >
                {s}
              </button>
            ))}
            <span style={{ marginLeft: "auto" }} />
            <button className="btn ghost" disabled={busy || !message.trim()} onClick={() => void run()}>
              {busy ? "Reading…" : "Read this counter"}
            </button>
          </div>

          {error ? (
            <div className="banner err" role="alert" style={{ borderRadius: 10, marginTop: 14, display: "block" }}>
              {error}
            </div>
          ) : null}

          {!result && !error ? (
            <div style={{ marginTop: 22 }}>
              <Empty title="Nothing read yet">
                <span className="note">
                  This reads one message at a time. It does not watch your inbox — the
                  extraction is a model call and runs only when you ask for it.
                </span>
              </Empty>
            </div>
          ) : null}

          {result ? <NegotiationResult result={result} onFlag={onFlag} /> : null}
        </div>
      </div>
      {toastNode}
    </div>
  );
}
