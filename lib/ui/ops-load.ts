/**
 * The cockpit's load state machine, as a reducer.
 *
 * It lives here because inside the component nothing could reach it. An
 * adversarial round applied thirteen mutations to this logic and every one was
 * green — including removing the `seq` race guard (a 60-second anomalies fetch
 * lands after a tab switch and paints anomalies data under the tenants chip),
 * keeping the previous tab's rows through the next tab's fetch, leaving a stale
 * payload under a fresh error, and rendering the payload UNDERNEATH the error
 * banner.
 *
 * Every one of those produces a screen that is confidently wrong about which
 * desk you are looking at, which is the one thing an operator console may never
 * be.
 */

export interface OpsLoadState {
  data: Record<string, unknown> | null;
  error: string | null;
  loading: boolean;
  /** Monotonic request token. Only the newest request may write. */
  seq: number;
}

export type OpsLoadEvent =
  /** A request is starting. `keepData` distinguishes Refresh from a tab switch. */
  | { t: "start"; keepData: boolean }
  | { t: "ok"; seq: number; data: Record<string, unknown> }
  | { t: "err"; seq: number; error: string };

export const initialOpsLoad: OpsLoadState = { data: null, error: null, loading: true, seq: 0 };

export function opsLoadReduce(s: OpsLoadState, e: OpsLoadEvent): OpsLoadState {
  switch (e.t) {
    case "start":
      /*
       * Clear on a TAB SWITCH, keep on a Refresh. The placeholder is gated on
       * `loading && !data`, so keeping data across a tab switch leaves the
       * previous tab's rows and envelope on screen — under the new tab's chip
       * and icon — for the whole fetch. Refresh keeps them because there the
       * old data IS the same view, and blanking it is the worse flicker.
       */
      return {
        seq: s.seq + 1,
        loading: true,
        data: e.keepData ? s.data : null,
        error: e.keepData ? s.error : null,
      };

    case "ok":
      // A response from a superseded request is discarded ENTIRELY — it must
      // not even clear `loading`, or a slow reply ends the spinner for a
      // request still in flight.
      if (e.seq !== s.seq) return s;
      return { ...s, data: e.data, error: null, loading: false };

    case "err":
      if (e.seq !== s.seq) return s;
      // `data` is cleared deliberately: a stale tab's payload sitting under a
      // fresh error reads as the current state of a different view.
      return { ...s, data: null, error: e.error, loading: false };
  }
}

/** Whether the payload may render — never alongside an error. */
export const showsPayload = (s: OpsLoadState) => s.data !== null && s.error === null;
/** Whether the "Loading…" placeholder shows: only with nothing else to look at. */
export const showsPlaceholder = (s: OpsLoadState) => s.loading && s.data === null;
