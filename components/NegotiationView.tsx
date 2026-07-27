"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/ui/client";
import { Empty, WrongTap } from "@/components/Primitives";
import { Icon } from "@/components/Icon";
import { ACTING_SEATS, defaultActingFor, type Seat } from "@/lib/ui/seats";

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
    /** A RateBasis OBJECT, not a string — rendering it as a React child throws
     *  "Objects are not valid as a React child". `verification.basis_note` is
     *  the human-readable form. Typed as unknown so nobody prints it again. */
    basis: unknown; basis_known: boolean; basis_gap: string | null; confidence: number | null;
  };
  verification: Verification | null;
  leverage: Leverage;
  strategy: Strategy;
  gaps: string[];
  timing: { total_ms: number; extraction_ms: number };
}

/* The shared vocabulary, not a fourth private copy. This list used to be
   declared here, omitted "broker", and drifted from `lib/ui/seats.ts` — which
   is exactly the drift that file's header warns about. */

/** `lib/negotiation/leverage.ts`'s own band: inside it there is no read. */
const LEVERAGE_DEADBAND = 0.15;

const VERDICT: Record<Verification["verdict"], { label: string; chip: string; note: string }> = {
  below_breakeven: { label: "Below breakeven", chip: "chip warn", note: "Accepting this loses money against our own engine run." },
  thin: { label: "Thin", chip: "chip warn", note: "Above breakeven, but not by enough to absorb a surprise." },
  workable: { label: "Workable", chip: "chip", note: "Clears breakeven with room." },
  strong: { label: "Strong", chip: "chip good", note: "Well clear of breakeven and of the market read." },
  unverifiable: { label: "Unverifiable", chip: "chip", note: "This rate could not be compared — either its unit differs from the engine's, or the seat has no side to judge from (an operator trades the spread). Unjudged, not judged fine." },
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
  usd: "$",
  pct: "%",
};
const unitLabel = (u?: string | null) => (u ? UNIT_LABEL[u] ?? u.replace(/_/g, " ") : "");

/** `verify.ts` only compares when quote.unit === engine.unit, and the engine
 *  anchor is seeded as usd_per_day — so a null unit still has one. */
const deltaUnit = (u: string | null | undefined) => u ?? "usd_per_day";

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
export function NegotiationResult({ result, seat, onFlag }: { result: QuoteResult; seat: string; onFlag: (s: string) => void }) {
  /**
   * Which way a raw distance points FOR US.
   *
   * `verify.ts` never judges on the raw sign: it multiplies by the seat's sign,
   * because a rate above breakeven is good for the owner and bad for the
   * charterer. Printing a bare "+" therefore contradicted the verdict chip
   * directly above it — broker convention reads a leading + as "in our favour".
   * Words, not a glyph, and only when the seat has a side.
   */
  const side = seat === "owner" ? 1 : seat === "charterer" ? -1 : 0;
  const favour = (n: number | null): string => {
    if (n == null || side === 0) return "";
    if (n === 0) return "";           // exactly at the anchor: neither way
    return n * side > 0 ? " in our favour" : " against us";
  };
  /**
   * With no side, "in our favour" is unanswerable — but the magnitude alone is
   * WORSE than the raw number, because a bare "1,250" reads as above when the
   * value is below. An operator gets the plain direction instead.
   */
  const plain = (n: number | null): string => {
    if (n == null || side !== 0) return "";
    return n > 0 ? " above" : n < 0 ? " below" : "";
  };
  const v = result.verification;
  return (
    <>

              {/* ── The rate, with its basis attached ───────────────────── */}
              <div className="card rise" style={{ marginTop: 18 }}>
                <div className="card-t">
                  <Icon name="tag" />
                  <span style={{ fontSize: 14, letterSpacing: "normal", textTransform: "none", color: "var(--bone)" }}>
                    Heard: {fmt(result.quote.value, result.quote.unit)}
                    {/* Suppressed for USD only. Keying this on the UNIT meant a
                        EUR quote in `usd_per_mt` printed a $ glyph and dropped
                        the currency — the one case where it matters most. */}
                    {result.quote.currency && result.quote.currency !== "USD" ? ` ${result.quote.currency}` : ""}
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
                  // The basis is stated inside the verification block below,
                  // which closes on `basis_note`. Repeating it here printed the
                  // same sentence twice, four lines apart.
                  <div className="note" style={{ marginTop: 10 }}>
                    <b>Basis read from the message.</b>{v ? "" : " No engine run to check it against."}
                  </div>
                )}

                {v ? (
                  <div className="note" style={{ marginTop: 10 }}>
                    <b>{VERDICT[v.verdict].label}.</b> {VERDICT[v.verdict].note}
                    <div style={{ marginTop: 6 }}>
                      vs our breakeven:{" "}
                      <span className="num">
                        {v.vs_breakeven == null ? "—" : fmt(Math.abs(v.vs_breakeven), deltaUnit(result.quote.unit))}
                      </span>
                      {v.vs_breakeven_pct != null ? ` (${Math.abs(v.vs_breakeven_pct).toFixed(1)}%)` : ""}
                      {favour(v.vs_breakeven)}{plain(v.vs_breakeven)}
                      {v.vs_market != null ? (
                        <>
                          {" · vs market: "}
                          <span className="num">{fmt(Math.abs(v.vs_market), deltaUnit(result.quote.unit))}</span>
                          {favour(v.vs_market)}{plain(v.vs_market)}
                          {v.market_z != null ? ` (${Math.abs(v.market_z)} spreads from the cell)` : ""}
                        </>
                      ) : null}
                    </div>
                    <div style={{ marginTop: 4, color: "var(--ink-meta)" }}>{v.basis_note}</div>
                  </div>
                ) : null}
              </div>

              {/* ── Gaps: part of the answer ────────────────────────────── */}
              {result.gaps.length > 0 ? (
                <div className="banner err" role="note" style={{ borderRadius: 10, marginTop: 12, display: "block" }}>
                  <b style={{ color: "var(--bone)" }}>What could not be established</b>
                  <ul style={{ margin: "8px 0 0 18px", padding: 0 }}>
                    {/* `result.gaps` is already the union — copilot.ts pushes
                        verification.gaps and strategy.blocked into it, and
                        de-duplicates `blocked` on purpose. Concatenating
                        v.gaps here printed every gap twice. */}
                    {result.gaps.map((g, i) => (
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
                  // Stated once. The same string is already in `gaps` above.
                  <div className="note" style={{ marginTop: 10, color: "var(--ink-meta)" }}>
                    No priced options — see &ldquo;what could not be established&rdquo;.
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
                    /* The engine's own deadband, not zero. `leverage.ts` treats
                       |score| <= 0.15 as no read at all and flags it CONTESTED,
                       so splitting at 0 painted a green "ours 0.05" directly
                       above a summary saying the factors cancel. Inside the
                       band this says "too close to call" rather than naming a
                       winner — a desk pricing off "balanced" is pricing off a
                       coin that landed on its edge. */
                    <span className={
                      result.leverage.score > LEVERAGE_DEADBAND ? "chip good"
                      : result.leverage.score < -LEVERAGE_DEADBAND ? "chip warn" : "chip"
                    }>
                      {result.leverage.score > LEVERAGE_DEADBAND ? `ours ${result.leverage.score.toFixed(2)}`
                        : result.leverage.score < -LEVERAGE_DEADBAND ? `theirs ${Math.abs(result.leverage.score).toFixed(2)}`
                        : "too close to call"}
                    </span>
                  ) : (
                    <span className="chip">unknown</span>
                  )}
                </div>
                <div className="note" style={{ marginTop: 10 }}>{result.leverage.summary}</div>
                {result.leverage.factors.map((f) => (
                  <div key={f.id} className="note" style={{ marginTop: 8 }}>
                    <b>{f.label}</b>{" "}
                    {/* Which way it points, not just that it exists. When the
                        summary says CONTESTED, this is the only thing that
                        tells a desk WHICH factors cancelled. */}
                    <span className={f.direction === "us" ? "chip good" : f.direction === "counterparty" ? "chip warn" : "chip"}>
                      {f.direction === "us" ? "favours us" : f.direction === "counterparty" ? "favours them" : "neutral"}
                    </span>{" "}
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

/** Stable identity, so the seeding effect's deps do not change every render. */
const NO_SEATS: Seat[] = [];

export function NegotiationView({ onFlag, seats = NO_SEATS }: { onFlag: (s: string) => void; seats?: Seat[] }) {
  const [message, setMessage] = useState("");
  /*
   * Seeded from the seats picked at onboarding, NOT hardcoded to "charterer".
   * The old default silently priced an owner's walk-away as a CEILING — the
   * wrong side of the number they were about to quote — while the first screen
   * had told them their seat decided that. `defaultActingFor` returns null for
   * a desk that is both owner and charterer, and null means ASK: no chip is
   * preselected and the read is not run until one is.
   */
  const [seat, setSeat] = useState<string>(() => defaultActingFor(seats) ?? "");
  /*
   * `seats` arrives from an async GET, so the lazy initializer above runs on
   * the FIRST render, when it is still empty — the default would never apply.
   * Applied here instead, and only while the user has not chosen: a seeded
   * default must never overwrite a deliberate click.
   */
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || seat !== "") return;
    const d = defaultActingFor(seats);
    if (d) { seeded.current = true; setSeat(d); }
  }, [seats, seat]);
  /** The result AND the seat it was computed with. Reading the live `seat`
   *  meant switching chips re-signed the deltas while the server-computed
   *  verdict chip stayed put — reintroducing the very contradiction the
   *  seat-relative signs were added to remove. */
  const [result, setResult] = useState<{ data: QuoteResult; seat: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  /* Set true on mount as well as false on cleanup: React StrictMode preserves
     refs across its simulated remount, so a cleanup-only guard latches false
     forever and every later response is discarded. */
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const run = useCallback(async () => {
    // Guarded in the FUNCTION, not only in `disabled`. An invariant enforced
    // by markup holds until the first keyboard shortcut is added.
    if (!seat) return;
    const text = message.trim();
    if (!text || busy) return;
    setBusy(true); setError(null);
    try {
      const r = await api<QuoteResult>("/api/negotiation/quote", {
        method: "POST",
        body: JSON.stringify({ message: text, acting_for: seat }),
      });
      if (live.current) setResult({ data: r, seat });
    } catch (e) {
      if (live.current) {
        // Drop the previous read. A stale verdict sitting under a fresh error,
        // beside a different message, is the worst layout this screen has.
        setResult(null);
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


  return (
    <div className="scrollarea">
      <div className="pad">
        <div className="eyebrow">Negotiation</div>
        <h1 className="wordmark" style={{ fontSize: 27, margin: "6px 0 4px" }}>Read a counter</h1>
        <p className="sub">
          Paste what came back from the counterparty and get the rate as extracted, with its
          basis. <b>Nothing is sent to anyone from here</b> — a counter you decide to send
          still goes through the approval flow.
        </p>
        {/* Said up front, because the alternative is a red "what could not be
            established" banner on every single read, and an honesty affordance
            that never stays quiet stops being read.

            The verdict, the priced options and the leverage score all need a
            linked deal: `loadAnchors` returns no engine anchor without an
            estimate or negotiation id, and with no anchor `verification` is
            null and the strategy is blocked. A bare message cannot reach any
            of them, and promising otherwise in the intro was the biggest
            untrue claim on this screen. */}
        <div className="banner" role="note" style={{ marginBottom: 16, display: "block", maxWidth: 820 }}>
          <b style={{ color: "var(--bone)" }}>A loose message reads the rate only.</b>{" "}
          <span className="note">
            Checking it against our breakeven, pricing options and reading leverage all need
            the deal it belongs to — an estimate or a negotiation. Open this from the thread
            for that deal and those fill in. Note that every read is recorded as a quote
            indication against the counterparty, so this is not a scratchpad.
          </span>
        </div>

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

          <div
            role="group"
            aria-label="Acting for"
            style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 12, flexWrap: "wrap" }}
          >
            <span className="eyebrow" aria-hidden="true">Acting for</span>
            {/* The seat is not cosmetic: it decides whether walk-away is a floor
                or a ceiling, and which way the strategy pushes. There is no
                neutral seat, so it is asked for up front rather than guessed. */}
            {ACTING_SEATS.map((s) => (
              <button
                key={s}
                className={seat === s ? "chip copper" : "chip"}
                aria-pressed={seat === s}
                onClick={() => setSeat(s)}
                /* Colour alone separated these by ~1.36:1, which a low-vision
                   or deuteranopic user cannot see at all. A check mark and a
                   weight change carry the state without it. */
                style={seat === s ? { fontWeight: 600 } : undefined}
              >
                <span aria-hidden="true" style={{ display: "inline-block", width: "0.9em" }}>
                  {seat === s ? "✓" : ""}
                </span>
                {s}
              </button>
            ))}
          </div>
          {!seat ? (
            /*
             * The reason is derived, not assumed. The single sentence that used
             * to sit here — "your desk sits on more than one" — is true for
             * exactly ONE of the four ways to arrive at an empty seat, and
             * false for the commonest: a desk whose only seat is "broker",
             * which is this product's core persona and picked exactly one seat.
             * Telling a broker they picked too many is the same
             * false-copy class the seat panel was just corrected for.
             */
            <div className="note" style={{ marginTop: 8, color: "var(--ink-meta)" }}>
              {seats.filter((x) => (ACTING_SEATS as readonly string[]).includes(x)).length > 1
                ? "Pick a side — your desk sits on more than one, so we will not guess which way to price the walk-away."
                : seats.includes("broker") && seats.length === 1
                ? "Pick the side you are acting for on this deal. A broker works both, so there is no default to fall back on."
                : "Pick a side before running the read — we do not know which one you are acting for, and guessing would price the walk-away the wrong way round."}
            </div>
          ) : null}

          <div style={{ marginTop: 12 }}>
            {/* Outside the "Acting for" group: a submit button is not one of
                the seat options. */}
            <button className="btn ghost" disabled={busy || !message.trim() || !seat} onClick={() => void run()}>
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

          {result ? <NegotiationResult result={result.data} seat={result.seat} onFlag={onFlag} /> : null}
        </div>
      </div>
    </div>
  );
}
