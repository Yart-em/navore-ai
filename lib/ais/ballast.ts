/**
 * X14.2 — ballast-state inference. `ballast_ratio = draught / summer_draft`;
 * below the threshold the vessel is empty and actively looking — the
 * strongest non-verbal open signal there is.
 *
 * The caveats are built in, per the SOW:
 *  - no registry summer draft → the ratio is NULL, never guessed;
 *  - draught is crew-set and sticky: a value that predates the last port
 *    call is flagged with its age, not trusted as current.
 */

export const BALLAST_RATIO_MAX = 0.65;
/** A draught older than this after the last port call is crew-stale, not current. */
export const STICKY_DRAUGHT_DAYS = 2;

export interface BallastAssessment {
  state: "ballast" | "not_ballast" | "no_reference";
  ratio: number | null;
  /** set when the draught reading predates the last port call (sticky crew value) */
  draughtAgeDays: number | null;
  note: string;
}

export function assessBallast(input: {
  draughtM: number | null | undefined;
  summerDraftM: number | null | undefined;
  draughtObservedAt: string | null | undefined;
  lastPortCallAt: string | null | undefined;
  now: Date;
}): BallastAssessment {
  const { draughtM, summerDraftM, draughtObservedAt, lastPortCallAt, now } = input;

  let draughtAgeDays: number | null = null;
  if (draughtObservedAt && lastPortCallAt) {
    const dObs = Date.parse(draughtObservedAt);
    const dCall = Date.parse(lastPortCallAt);
    if (isFinite(dObs) && isFinite(dCall) && dObs < dCall - STICKY_DRAUGHT_DAYS * 86_400_000) {
      draughtAgeDays = Math.round(((now.getTime() - dObs) / 86_400_000) * 10) / 10;
    }
  }

  if (draughtM == null || !isFinite(draughtM) || draughtM <= 0) {
    return { state: "no_reference", ratio: null, draughtAgeDays, note: "no draught on this fix — ballast state unknown, never guessed" };
  }
  if (summerDraftM == null || !isFinite(summerDraftM) || summerDraftM <= 0) {
    return { state: "no_reference", ratio: null, draughtAgeDays, note: "no summer draft on the registry — ratio withheld, never guessed" };
  }

  const ratio = Math.round((draughtM / summerDraftM) * 1000) / 1000;
  const sticky = draughtAgeDays != null ? ` (draught value ${draughtAgeDays}d old — crew-set, possibly stale)` : "";
  if (ratio < BALLAST_RATIO_MAX) {
    return { state: "ballast", ratio, draughtAgeDays, note: `draught ${draughtM}m is ${Math.round(ratio * 100)}% of summer ${summerDraftM}m — in ballast${sticky}` };
  }
  return { state: "not_ballast", ratio, draughtAgeDays, note: `draught ${draughtM}m is ${Math.round(ratio * 100)}% of summer ${summerDraftM}m — laden or part-laden${sticky}` };
}
