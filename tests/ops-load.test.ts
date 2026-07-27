import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  opsLoadReduce, initialOpsLoad, showsPayload, showsPlaceholder,
  type OpsLoadState,
} from "../lib/ui/ops-load";

/**
 * The cockpit's load/race behaviour, tested by RUNNING it.
 *
 * Thirteen mutations to this logic were green, because nothing could reach it
 * inside the component. Each one produces a screen that is confidently wrong
 * about which desk you are looking at.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const start = (s: OpsLoadState, keepData = false) => opsLoadReduce(s, { t: "start", keepData });

test("a superseded response cannot paint over the current tab", () => {
  /*
   * THE race. The anomalies tab runs a full detection cycle at up to 60s; a
   * user who switches to tenants while it is in flight must not have anomalies
   * data arrive under the tenants chip a minute later.
   */
  let s = start(initialOpsLoad);                    // request 1 (anomalies)
  const stale = s.seq;
  s = start(s);                                     // request 2 (tenants)
  const current = s.seq;
  assert.notEqual(stale, current);

  const after = opsLoadReduce(s, { t: "ok", seq: stale, data: { view: "anomalies" } });
  assert.equal(after.data, null, "the stale payload must not be shown");
  assert.equal(after.loading, true, "and it must not end the spinner for a request still in flight");
  assert.deepEqual(after, s, "a superseded response changes nothing at all");

  // The current one lands.
  const done = opsLoadReduce(s, { t: "ok", seq: current, data: { view: "tenants" } });
  assert.deepEqual(done.data, { view: "tenants" });
  assert.equal(done.loading, false);
});

test("a superseded ERROR cannot blank the current tab either", () => {
  let s = start(initialOpsLoad);
  const stale = s.seq;
  s = start(s);
  s = opsLoadReduce(s, { t: "ok", seq: s.seq, data: { view: "tenants" } });

  const after = opsLoadReduce(s, { t: "err", seq: stale, error: "503 — anomalies timed out" });
  assert.deepEqual(after.data, { view: "tenants" }, "a dead request's failure must not clear live data");
  assert.equal(after.error, null);
});

test("a tab switch clears; a Refresh keeps", () => {
  let s = opsLoadReduce(start(initialOpsLoad), { t: "ok", seq: 1, data: { view: "anomalies" } });
  s = opsLoadReduce(s, { t: "err", seq: 1, error: "x" });   // ignored, seq moved on? no: seq is 1
  s = { ...s, data: { view: "anomalies" }, error: null };

  const switched = start(s, false);
  assert.equal(switched.data, null, "the previous tab's rows must not sit under the new tab's chip");
  assert.equal(switched.error, null);

  const refreshed = start(s, true);
  assert.deepEqual(refreshed.data, { view: "anomalies" }, "Refresh keeps the view it is refreshing");
  assert.equal(refreshed.loading, true);
});

test("an error clears the payload, and the payload never renders beside an error", () => {
  let s = opsLoadReduce(start(initialOpsLoad), { t: "ok", seq: 1, data: { view: "anomalies" } });
  assert.equal(showsPayload(s), true);

  s = opsLoadReduce(s, { t: "err", seq: 1, error: "403 — not on the allowlist" });
  assert.equal(s.data, null, "a stale payload under a fresh error reads as the current state of another view");
  assert.equal(showsPayload(s), false, "and it must not render alongside the banner");
  assert.equal(s.loading, false);

  /*
   * `showsPayload` is asserted DIRECTLY on a hand-made state, because the
   * reducer already clears `data` on an error — so no sequence of events can
   * reach data-and-error together, and removing the guard was green through
   * the event path alone. It is defence in depth, and defence in depth still
   * needs a test or it silently stops defending.
   */
  assert.equal(
    showsPayload({ data: { view: "x" }, error: "403 — denied", loading: false, seq: 1 }), false,
    "a payload must never render beside an error banner, however the state got there",
  );
  assert.equal(showsPayload({ data: { view: "x" }, error: null, loading: false, seq: 1 }), true);
  assert.equal(showsPayload({ data: null, error: null, loading: false, seq: 1 }), false);
});

test("the placeholder shows only when there is nothing else to look at", () => {
  assert.equal(showsPlaceholder(initialOpsLoad), true, "first load has nothing to show");

  const refreshing = start(
    opsLoadReduce(start(initialOpsLoad), { t: "ok", seq: 1, data: { view: "x" } }),
    true,
  );
  assert.equal(showsPlaceholder(refreshing), false, "a refresh must not blank the screen");
  assert.equal(showsPayload(refreshing), true, "the data stays readable while it reloads");

  const switching = start(opsLoadReduce(start(initialOpsLoad), { t: "ok", seq: 1, data: { view: "x" } }), false);
  assert.equal(showsPlaceholder(switching), true, "a tab switch has nothing to show yet, and says so");
});

test("loading always ends for the request that owns it", () => {
  for (const ev of [
    { t: "ok", data: {} } as const,
    { t: "err", error: "x" } as const,
  ]) {
    const s = start(initialOpsLoad);
    const done = opsLoadReduce(s, { ...ev, seq: s.seq } as never);
    assert.equal(done.loading, false, `${ev.t} must clear loading for the current request`);
  }
});

test("the container uses the reducer, and keeps its two effect contracts", () => {
  /*
   * Three things that cannot be expressed in the reducer and have no DOM here:
   * the effect must depend on BOTH `load` and `tab` (otherwise switching tabs
   * never refetches), the live-ref must be set on MOUNT as well as cleared on
   * unmount (StrictMode's simulated remount latches it false forever and every
   * response is discarded), and Refresh must pass keepData.
   */
  const src = readFileSync(join(ROOT, "components/OpsView.tsx"), "utf8");
  assert.match(src, /opsLoadReduce|useReducer/, "the container must use the tested reducer");
  assert.match(src, /\}, \[load, tab\]\)/, "switching tabs must refetch");
  assert.match(
    src, /live\.current = true;\s*return \(\) => \{ live\.current = false; \};/,
    "the live ref must be SET on mount — a cleanup-only guard latches false under StrictMode",
  );
  assert.match(src, /load\(tab, true\)/, "Refresh must keep the data it is refreshing");
});
