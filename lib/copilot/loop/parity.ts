/**
 * X51.5(c) — THE PARITY MEASUREMENT (filed as "the parity gate"; re-scoped by
 * X55.4, Artem 2026-08-24).
 *
 * X51.5(c) said: "the loop must meet or beat the chain's recall on the
 * 71-hull truth AND the risk-gate/willingness outcomes before anything
 * retires." X55.4 retired the chain WITHOUT the gate ever having fired — the
 * gate is measurement, not precondition (X51's own note), and the harness sat
 * with zero callers while the loop became the desk's default path. So this is
 * no longer a gate: it is the RECORDED measurement of the switchover, run
 * ONCE against golden-71 while the chain's last board still exists to compare
 * against. The report persists (tools/eval/runs artifact + the audit log via
 * `recordParityReport`) and its verdict lands in the HANDOFF note; nothing
 * blocks on it, and a NOT MET is a finding with the hulls named, never a
 * rollback switch.
 *
 * Two boards, one golden truth, three comparisons:
 *
 *   RECALL      — how many golden hulls each board holds. The primary test.
 *   REACHABLE   — of the golden hulls held, how many carry a contact lane the
 *                 desk owns. A hull on a board with no way to reach her is
 *                 half an answer, and the chain's own number is the bar.
 *   WILLINGNESS — the risk-gate verdict per golden hull. A loop that finds
 *                 more hulls by not running the gate has not beaten anything.
 *
 * The verdict is deliberately conservative: parity means met-or-beaten on
 * EVERY axis. A loop that gains recall while losing willingness coverage does
 * NOT pass — it has traded a check for a count.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export interface ParityBoardRow {
  imo: number | null;
  name: string;
  /** the desk owns a contact lane for her */
  reachable: boolean;
  /** the risk-gate/willingness verdict carried on the row, when one ran */
  willingness: string | null;
  be_freight_usd_mt: number | null;
}

export interface ParitySide {
  label: string;
  rows: ParityBoardRow[];
}

export interface ParityAxis {
  axis: "recall" | "reachable" | "willingness";
  chain: number;
  loop: number;
  golden_total: number;
  passed: boolean;
  note: string;
}

export interface ParityReport {
  golden_total: number;
  axes: ParityAxis[];
  /** golden hulls the loop holds and the chain does not — the gain */
  loop_only: { imo: number | null; name: string }[];
  /** golden hulls the chain holds and the loop does not — the REGRESSION */
  chain_only: { imo: number | null; name: string }[];
  passed: boolean;
  verdict: string;
}

const imoKey = (r: { imo: number | null; name: string }): string =>
  r.imo != null ? String(r.imo) : r.name.trim().toLowerCase();

/**
 * The comparison itself — pure, so the gate can be exercised on fixtures and
 * cannot quietly depend on a live database being in the right state.
 */
export function compareParity(
  golden: { imo: number | null; name: string }[],
  chain: ParitySide,
  loop: ParitySide,
): ParityReport {
  const goldenKeys = new Set(golden.map(imoKey));
  const held = (side: ParitySide) => new Map(side.rows.filter((r) => goldenKeys.has(imoKey(r))).map((r) => [imoKey(r), r]));
  const chainHeld = held(chain);
  const loopHeld = held(loop);

  const countReachable = (m: Map<string, ParityBoardRow>) => [...m.values()].filter((r) => r.reachable).length;
  const countWilling = (m: Map<string, ParityBoardRow>) => [...m.values()].filter((r) => r.willingness != null).length;

  const axes: ParityAxis[] = [
    {
      axis: "recall",
      chain: chainHeld.size, loop: loopHeld.size, golden_total: golden.length,
      passed: loopHeld.size >= chainHeld.size,
      note: `golden hulls on the board: chain ${chainHeld.size}/${golden.length}, loop ${loopHeld.size}/${golden.length}`,
    },
    {
      axis: "reachable",
      chain: countReachable(chainHeld), loop: countReachable(loopHeld), golden_total: golden.length,
      passed: countReachable(loopHeld) >= countReachable(chainHeld),
      note: `golden hulls with a contact lane the desk owns: chain ${countReachable(chainHeld)}, loop ${countReachable(loopHeld)}`,
    },
    {
      axis: "willingness",
      chain: countWilling(chainHeld), loop: countWilling(loopHeld), golden_total: golden.length,
      passed: countWilling(loopHeld) >= countWilling(chainHeld),
      note:
        `golden hulls carrying a risk/willingness verdict: chain ${countWilling(chainHeld)}, loop ${countWilling(loopHeld)} — ` +
        "a board that gains hulls by not running the gate has not beaten anything",
    },
  ];

  const loopOnly = [...loopHeld.keys()].filter((k) => !chainHeld.has(k)).map((k) => ({ imo: loopHeld.get(k)!.imo, name: loopHeld.get(k)!.name }));
  const chainOnly = [...chainHeld.keys()].filter((k) => !loopHeld.has(k)).map((k) => ({ imo: chainHeld.get(k)!.imo, name: chainHeld.get(k)!.name }));
  const passed = axes.every((a) => a.passed);

  return {
    golden_total: golden.length,
    axes, loop_only: loopOnly, chain_only: chainOnly, passed,
    verdict: passed
      ? `PARITY MET on every axis (${axes.map((a) => `${a.axis} ${a.loop}≥${a.chain}`).join(", ")})` +
        (chainOnly.length === 0
          ? " — the loop holds every golden hull the chain does."
          : ` — but ${chainOnly.length} golden hull(s) the chain holds are absent from the loop's board; parity on counts is not parity on hulls, and the record should read the names.`)
      : `PARITY NOT MET: ${axes.filter((a) => !a.passed).map((a) => a.axis).join(", ")} regressed. X55.4: the chain is retired and this is a MEASUREMENT, not a rollback switch — the regressed axes and the hull names below are the finding the desk reads.`,
  };
}

/** Map a persisted matching_candidates row into the parity shape. */
export function rowToParity(r: { imo: number | null; name: string; enrichment: Record<string, unknown> | null }): ParityBoardRow {
  const en = r.enrichment ?? {};
  const laneStatus = en.lane_status as string | null | undefined;
  const risk = (en.risk_verdict ?? en.willingness ?? null) as string | null;
  return {
    imo: r.imo,
    name: r.name,
    reachable: laneStatus != null && laneStatus !== "enrichment-queued",
    willingness: risk,
    be_freight_usd_mt: (en.be_freight_usd_mt as number | null) ?? null,
  };
}

/** Read one persisted board (a matching run) in the parity shape. */
export async function readBoard(db: SupabaseClient, runId: string, label: string, limit = 300): Promise<ParitySide> {
  const { data, error } = await db
    .from("matching_candidates")
    .select("imo, name, enrichment")
    .eq("run_id", runId)
    .limit(limit);
  if (error) throw new Error(`readBoard(${label}): ${error.message}`);
  return {
    label,
    rows: ((data ?? []) as Record<string, unknown>[]).map((r) =>
      rowToParity({
        imo: (r.imo as number | null) ?? null,
        name: String(r.name ?? ""),
        enrichment: (r.enrichment ?? {}) as Record<string, unknown>,
      }),
    ),
  };
}

/**
 * The measurement as the desk runs it: two run ids and the golden truth in, a
 * verdict out. `loop_run_id` is the run the loop's `compose_board` read — the
 * loop does not mint its own candidate table, it composes over the same
 * persisted plane, which is exactly why this comparison is meaningful rather
 * than apples-to-oranges.
 */
export async function runParityGate(
  db: SupabaseClient,
  input: { golden: { imo: number | null; name: string }[]; chain_run_id: string; loop_run_id: string },
): Promise<ParityReport> {
  const [chain, loop] = await Promise.all([
    readBoard(db, input.chain_run_id, "chain"),
    readBoard(db, input.loop_run_id, "loop"),
  ]);
  return compareParity(input.golden, chain, loop);
}

/**
 * X55.4: the measurement is a RECORDED artifact. One append to the immutable
 * audit log carries the whole report — the run ids under comparison, the
 * three axes, both deltas and the verdict — so the switchover's evidence
 * survives the boards it measured. Never throws into the caller's report: a
 * measurement that happened with its record lost is reported, not hidden.
 */
export async function recordParityReport(
  db: SupabaseClient,
  report: ParityReport,
  refs: { chain_run_id: string; loop_run_id: string; golden: string },
): Promise<{ recorded: boolean; detail: string }> {
  try {
    const { appendAuditLog } = await import("@/lib/audit");
    await appendAuditLog(db, "eval:parity", {
      kind: "x51-switchover-measurement",
      refs,
      golden_total: report.golden_total,
      axes: report.axes,
      loop_only: report.loop_only,
      chain_only: report.chain_only,
      passed: report.passed,
      verdict: report.verdict,
    });
    return { recorded: true, detail: "audit_log eval:parity" };
  } catch (e) {
    return { recorded: false, detail: (e as Error).message.slice(0, 200) };
  }
}
