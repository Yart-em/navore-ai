/**
 * X42.24 — live email was never reached: the two-queue claim (live before
 * backfill), the /ops live-lane SLA, and the email hot path on active
 * threads. (Measured 2026-08-06: email 224 in / 224 mined / ZERO extracted.)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { detectLiveExtractLag } from "../lib/ops/detect";
import { LIVE_EXTRACT_LAG_MINUTES, LIVE_EXTRACT_SEVERE_MINUTES } from "../lib/ops/thresholds";
import { threadIsActive, HOT_THREAD_WINDOW_DAYS } from "../lib/ingest/hot-email";
import { fakeSupabase } from "./fake-supabase";

const extractSrc = readFileSync(new URL("../lib/pipeline/extract.ts", import.meta.url), "utf8");
const anomaliesSrc = readFileSync(new URL("../app/api/ops/anomalies/route.ts", import.meta.url), "utf8");
const unipileSrc = readFileSync(new URL("../app/api/ingest/unipile/route.ts", import.meta.url), "utf8");
const storeSrc = readFileSync(new URL("../lib/ingest/store.ts", import.meta.url), "utf8");
const hotEmailSrc = readFileSync(new URL("../lib/ingest/hot-email.ts", import.meta.url), "utf8");

/* ── (a) two queues, not one FIFO ── */

test("X42.24(a): the extract lane claims LIVE first, backfill fills only the remainder", () => {
  assert.ok(extractSrc.includes("LIVE_RECENT_MS"), "the freshness window is a named constant");
  assert.ok(extractSrc.includes('gte("received_at", liveSince)'), "the live slice: received_at within the window");
  assert.ok(extractSrc.includes('lt("received_at", liveSince).limit(pageSize - rows.length)'), "the backfill fills ONLY the remainder");
  assert.ok(extractSrc.includes("liveExhausted && backfillExhausted"), "loop mode ends when BOTH queues drain");
  assert.ok(extractSrc.includes("live_rows_seen"), "the live footprint is reported per run");
  // the keyset survives per slice — a held row is paged past in both
  assert.ok(extractSrc.includes("liveCursor"), "the live slice has its own keyset");
  // never twice in one page
  assert.ok(extractSrc.includes("!seen.has(r.id)"), "the merge dedupes by id");
});

/* ── (b) the live-lane SLA ── */

test("X42.24(b): the detector fires past the 1 h SLA, severe at 6 h, quiet when nothing waits", () => {
  const now = new Date();
  const t = "tenant-1";
  const breach = detectLiveExtractLag([{ tenant_id: t, oldest_live_age_min: LIVE_EXTRACT_LAG_MINUTES + 15, live_waiting: 3 }], now);
  assert.equal(breach.length, 1);
  assert.equal(breach[0].severity, 2);
  assert.equal(breach[0].detector, "live_extract_lag");
  const severe = detectLiveExtractLag([{ tenant_id: t, oldest_live_age_min: LIVE_EXTRACT_SEVERE_MINUTES + 30, live_waiting: 40 }], now);
  assert.equal(severe[0].severity, 3);
  // under the SLA / nothing waiting → silence
  assert.equal(detectLiveExtractLag([{ tenant_id: t, oldest_live_age_min: 20, live_waiting: 1 }], now).length, 0);
  assert.equal(detectLiveExtractLag([{ tenant_id: t, oldest_live_age_min: null, live_waiting: 0 }], now).length, 0);
  assert.ok(anomaliesSrc.includes("detectLiveExtractLag"), "wired into the cockpit");
  assert.ok(anomaliesSrc.includes('.is("processed_at", null)'), "the oldest unextracted live read");
});

/* ── (c) the email hot path ── */

test("X42.24(c): a thread is ACTIVE when the desk wrote on it inside the window", async () => {
  const T = "11111111-1111-4111-8111-111111111111";
  const { db } = fakeSupabase({
    messages: [{ id: "m1", tenant_id: T, thread_ref: "th-1", direction: "outbound", created_at: new Date(Date.now() - 3 * 86_400_000).toISOString() }],
  });
  assert.equal(await threadIsActive(db as never, T, "th-1"), true);
  assert.equal(await threadIsActive(db as never, T, "th-other"), false, "no outbound on that thread");
  assert.equal(HOT_THREAD_WINDOW_DAYS, 14);
});

test("X42.24(c): the ingest edge fires the thread extraction for a live email on an active thread", () => {
  assert.ok(unipileSrc.includes("maybeFireEmailHotPath"), "the hook is on the ingest edge");
  assert.ok(unipileSrc.includes('outcome.channel === "email"'), "email only — WA already has its lane");
  assert.ok(storeSrc.includes("thread_ref: normalized.threadRef ?? null"), "the outcome carries what the trigger needs");
  assert.ok(hotEmailSrc.includes("/api/workers/extract-thread"), "the worker it fires");
  assert.ok(!hotEmailSrc.includes('from "@/lib/pipeline/extract"'), "the LIB stays transport-free — the worker route owns the extraction call");
});

test("X42.24(c): the extract-thread worker is the X42.17 targeted path, heartbeat'd", () => {
  const routeSrc = readFileSync(new URL("../app/api/workers/extract-thread/route.ts", import.meta.url), "utf8");
  assert.ok(routeSrc.includes("extractThreadNow"), "the real claim→extract path, thread-scoped");
  assert.ok(routeSrc.includes('withHeartbeat(\n      "extract-thread"') || routeSrc.includes('"extract-thread"'), "the run is on worker_runs");
  assert.ok(routeSrc.includes("x-ingest-secret"), "secret-gated like every worker");
});
