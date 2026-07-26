/**
 * Live demurrage forecast (Market-Execution-SOW X5.5): an `awaiting_berth`
 * event plus the CP terms, run through the REAL laytime engine on PROJECTED
 * events — the desk sees "at current berthing pace: 2.3 days on demurrage ≈
 * $57k" while it can still act.
 *
 * The output is labelled `projection` END TO END. It is never a claim: the
 * projected events are fabricated futures (berth now, turn, work at the CP
 * rate), and the basis ledger says exactly what was assumed. computeLaytime
 * is imported, never re-implemented — one laytime rule in the codebase.
 */

import { computeLaytime, LaytimeError } from "@/lib/engine/laytime";

export interface DemurrageProjection {
  kind: "projection";
  waiting_since: string;
  allowed_hours: number;
  projected_used_hours: number;
  projected_demurrage_hours: number;
  projected_demurrage_usd: number | null; // null when no demurrage rate was heard — hours are still real
  basis: string[];
}

export interface ProjectionTerms {
  rate_mt_day?: number | null;
  turn_time_hours?: number | null;
  demurrage_per_day?: number | null;
  despatch_per_day?: number | null;
  basis?: "shinc" | "shex" | "shexfs" | "satpm" | "fhinc" | "shex_eiu" | "shex_uu" | null;
  form?: "gencon" | "synacomex" | null;
  once_on_demurrage?: boolean | null;
  port_tz?: string | null;
}

export function projectDemurrage(input: {
  waitingSince: Date;
  now: Date;
  cargoQtyMt: number | null;
  terms: ProjectionTerms;
}): DemurrageProjection | null {
  const basis: string[] = [];
  const qty = input.cargoQtyMt && input.cargoQtyMt > 0 ? input.cargoQtyMt : null;
  if (!qty) return null; // no quantity heard → no projection, not a guessed one
  const rate = input.terms.rate_mt_day && input.terms.rate_mt_day > 0 ? input.terms.rate_mt_day : null;
  if (!rate) return null;
  const turn = input.terms.turn_time_hours ?? 12;
  if (input.terms.turn_time_hours == null) basis.push("turn time 12h (assumed)");
  if (input.terms.demurrage_per_day == null) basis.push("no demurrage rate heard — hours only, no $");
  basis.push("projected events: berth now + turn + work at CP rate — a forecast, NOT a claim");

  const berthedAt = input.now;
  const commencedAt = new Date(berthedAt.getTime() + turn * 3_600_000);
  const workMs = (qty / rate) * 24 * 3_600_000;
  const completedAt = new Date(commencedAt.getTime() + workMs);

  try {
    const result = computeLaytime({
      terms: {
        form: input.terms.form ?? "gencon",
        // an unheard basis defaults to SHINC: it needs no port timezone (the
        // X7.1 rejection) and it is the conservative reading for a projection
        // (more counted time ⇒ a louder warning, never a quieter one)
        basis: input.terms.basis ?? "shinc",
        rate_mt_day: rate,
        turn_time_hours: turn,
        nor_tendered_at: input.waitingSince.toISOString(),
        demurrage_per_day: input.terms.demurrage_per_day ?? undefined,
        despatch_per_day: input.terms.despatch_per_day ?? undefined,
        once_on_demurrage: input.terms.once_on_demurrage ?? undefined,
        port_tz: input.terms.port_tz ?? undefined,
      },
      cargo_qty_mt: qty,
      events: [
        { at: input.waitingSince.toISOString(), type: "nor_tendered", note: "AIS arrival (inferred)" },
        { at: berthedAt.toISOString(), type: "berthed", note: "projected" },
        { at: commencedAt.toISOString(), type: "commenced", note: "projected" },
        { at: completedAt.toISOString(), type: "completed", note: "projected" },
      ],
    });
    return {
      kind: "projection",
      waiting_since: input.waitingSince.toISOString(),
      allowed_hours: result.allowed_hours,
      projected_used_hours: result.used_hours,
      projected_demurrage_hours: result.demurrage_hours,
      projected_demurrage_usd: result.demurrage_usd,
      basis,
    };
  } catch (e) {
    if (e instanceof LaytimeError) return null; // unsupported terms → no projection, the human lane
    throw e;
  }
}
