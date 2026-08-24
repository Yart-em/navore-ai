/**
 * X42.28/X42.29 — the email delta-sync as the standing live source: tiers,
 * watermarks, dedup-stops, the folder on the row, the hot path from the sync
 * loop, and the repair worker. Driven through an injected API seam + fake db.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  runEmailSync, SYNC_PAGE_CAP, SYNC_FULL_ROTATION_EVERY, SYNC_HWM_SLACK_MS, type SyncApi,
} from "../lib/email/sync";
import { folderPrior } from "../lib/mining/cascade";
import { fakeSupabase } from "./fake-supabase";

const syncSrc = readFileSync(new URL("../lib/email/sync.ts", import.meta.url), "utf8");
const routeSrc = readFileSync(new URL("../app/api/workers/email-sync/route.ts", import.meta.url), "utf8");
const storeSrc = readFileSync(new URL("../lib/ingest/store.ts", import.meta.url), "utf8");
const aliasSrc = readFileSync(new URL("../lib/pipeline/vessel-alias-upsert.ts", import.meta.url), "utf8");
const migrationSrc = readFileSync(new URL("../supabase/migrations/0091_email_sync.sql", import.meta.url), "utf8");
const vercelJson = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as { crons: { path: string; schedule: string }[] };

const ACC = "acc-email-1";
const T = "11111111-1111-4111-8111-111111111111";

function syncDb(extra: Record<string, Record<string, unknown>[]> = {}) {
  return fakeSupabase({
    channel_accounts: [{ tenant_id: T, provider_account_id: ACC, status: "active", channel: "email", sync_state: {} }],
    ingested_events: [],
    messages: [],
    contact_suppression: [],
    audit_log: [],
    ...extra,
  } as never);
}

function apiWith(pages: Record<string, Record<string, unknown>[]>): SyncApi {
  return async (path, params) => {
    if (path === "email_folders" || path === "folders") return { items: [{ id: "fld-junk", name: "Junk Email", role: "junk" }, { id: "fld-custom", name: "Суда", role: null }] };
    const key = params.folder_id ?? "flat";
    return { items: pages[key] ?? [], cursor: null };
  };
}

const mail = (id: string, date: string, over: Record<string, unknown> = {}) => ({
  id, from_attendee: { identifier: "broker@grain.co", display_name: "Broker" },
  subject: "grain circular", date, conversation_id: "conv-1", folders: ["Суда"], ...over,
});

test("X42.29(a): the sync sweeps flat + spam every cycle, lands items with folder, and writes the watermarks", async () => {
  const { db, to } = syncDb();
  const api = apiWith({ flat: [mail("e-1", "2026-08-07T08:00:00Z")], "fld-junk": [mail("e-2", "2026-08-07T08:01:00Z")] });
  const stats = await runEmailSync(ACC, { db: db as never, api, now: new Date("2026-08-07T08:05:00Z"), ingestDeps: { putRaw: () => Promise.resolve("r2://x") } as never });
  assert.equal(stats.ingested, 2, "flat + spam-role folder both swept this cycle");
  assert.ok(stats.folders_swept.includes("Junk Email"));
  const msgs = to("messages").filter((w) => w.op === "insert");
  assert.equal(msgs.length, 2);
  assert.equal((msgs[0].row as { folder?: string }).folder, "Суда", "the folder rides the row (item.folders[0])");
  const acct = to("channel_accounts").find((w) => w.op === "update");
  const state = (acct!.row as { sync_state: { flat?: { id: string }; folders: Record<string, { id: string }> } }).sync_state;
  assert.equal(state.flat?.id, "e-1", "the flat watermark lands");
  assert.equal(state.folders["fld-junk"]?.id, "e-2", "per-folder watermarks");
});

test("X42.29(a): the full folder list rotates every Nth cycle only", async () => {
  const { db } = syncDb();
  const api = apiWith({ flat: [], "fld-junk": [], "fld-custom": [mail("e-9", "2026-08-07T08:00:00Z")] });
  const first = await runEmailSync(ACC, { db: db as never, api, now: new Date("2026-08-07T08:05:00Z"), ingestDeps: { putRaw: () => Promise.resolve("r2://x") } as never });
  assert.equal(first.cycles, 1);
  assert.ok(!first.folders_swept.includes("Суда"), "cycle 1 sweeps flat+spam only");
  // cycle 10 = the rotation
  const { db: db2 } = syncDb({
    channel_accounts: [{ tenant_id: T, provider_account_id: ACC, status: "active", channel: "email", sync_state: { _cycle: SYNC_FULL_ROTATION_EVERY - 1 } }],
  } as never);
  const tenth = await runEmailSync(ACC, { db: db2 as never, api, now: new Date("2026-08-07T08:05:00Z"), ingestDeps: { putRaw: () => Promise.resolve("r2://x") } as never });
  assert.ok(tenth.folders_swept.includes("Суда"), "cycle N sweeps the full list");
});

test("X42.29(a): dedup stop-rule (i) — a known provider_event_id halts the folder's paging", async () => {
  const { db } = syncDb({
    ingested_events: [{ provider: "unipile", provider_event_id: "e-1", message_id: "m-x" }] as never,
  });
  const api = apiWith({ flat: [mail("e-1", "2026-08-07T08:00:00Z"), mail("e-2", "2026-08-07T07:59:00Z")] });
  const stats = await runEmailSync(ACC, { db: db as never, api, now: new Date("2026-08-07T08:05:00Z"), ingestDeps: { putRaw: () => Promise.resolve("r2://x") } as never });
  assert.equal(stats.ingested, 0, "the known id stops the sweep — the webhook-accelerated row is never re-ingested");
});

test("X42.29(a): the page cap is named when hit", async () => {
  const { db } = syncDb();
  const many = Array.from({ length: SYNC_PAGE_CAP * 50 }, (_, i) => mail(`e-${i}`, "2026-08-07T08:00:00Z"));
  const api: SyncApi = async (path, params) => {
    if (path === "email_folders") return { items: [] };
    const page = Number(params.__page ?? 0);
    void page;
    return { items: many.slice(0, 50), cursor: "next" }; // always another page
  };
  const stats = await runEmailSync(ACC, { db: db as never, api, now: new Date("2026-08-07T08:05:00Z"), ingestDeps: { putRaw: () => Promise.resolve("r2://x") } as never });
  assert.ok(stats.page_cap_hits.includes("flat"), "the cap says its name");
});

test("X42.29: the cron, the registry, the schema, and the hot path from the loop", () => {
  const cron = vercelJson.crons.find((c) => c.path === "/api/workers/email-sync");
  assert.ok(cron, "the cron exists");
  // 40ec5a5 throttled this 1 min -> 5 min: a 300 s worker on a 60 s cron
  // stacks invocations and saturated the DB pool for 18 h. The cadence is a
  // live ops decision now, so the pin asserts it RUNS OFTEN, not a constant
  // the next incident would have to fight.
  assert.match(cron!.schedule, /^\*\/[1-5] \* \* \* \*$|^\* \* \* \* \*$/,
    "sub-5-minute cadence (throttled from every-minute per 40ec5a5)");
  assert.ok(migrationSrc.includes("add column if not exists folder text"), "messages.folder");
  assert.ok(migrationSrc.includes("sync_state jsonb"), "the cursor home");
  assert.ok(migrationSrc.includes("messages_folder_idx"), "the (tenant, folder) index");
  assert.ok(routeSrc.includes("hotEnv"), "the hot path fires from the sync loop (the webhook's dead trigger is replaced)");
  assert.ok(syncSrc.includes("maybeFireEmailHotPath"), "extractThreadNow via the hot-email trigger");
  assert.ok(syncSrc.includes('params.folder_id = target.folderId'), "folder_id= — folder= 422s, measured");
  assert.ok(storeSrc.includes("folder: opts.folder"), "ingestEvent writes the folder");
  assert.ok(SYNC_HWM_SLACK_MS === 5 * 60_000, "the 5-min slack");
});

test("X42.28(c): the folder prior speaks Russian and Greek now", () => {
  assert.equal(folderPrior("Суда"), 2);
  assert.equal(folderPrior("Фрахт"), 2);
  assert.equal(folderPrior("πλοία"), 2);
  assert.equal(folderPrior("Junk Email"), -1);
  assert.equal(folderPrior("Спам"), -1);
  assert.equal(folderPrior("random"), 0);
});

test("X42.28(c): the decimal-dwt alias crash is dead at the door", () => {
  assert.ok(aliasSrc.includes("Math.round(statedDwt)"), "the integer column never sees a decimal again");
});

test("X42.28(e): the repair worker reads the API object, never the raw", () => {
  const repairSrc = readFileSync(new URL("../app/api/workers/email-repair/route.ts", import.meta.url), "utf8");
  // 2026-08-10: the literal "/api/v1/emails/" this pin used to grep was the
  // doubled-path bug itself (UNIPILE_DSN already carries /api/v1). The intent
  // — GET /emails/{id} from the API — now rides the canonical base.
  assert.ok(repairSrc.includes("${base}/emails/"), "GET /emails/{id} via unipileBase");
  assert.ok(repairSrc.includes('.is("sender", null)'), "the null cohort only");
  assert.ok(repairSrc.includes("patch.folder = folder"), "folder stamped too");
});

test("X42.28(e) post-fire: the repair is raw-first — tracking reclassifies, mail stamps from the raw, the vendor call uses the RAW's email id", () => {
  const repairSrc = readFileSync(new URL("../app/api/workers/email-repair/route.ts", import.meta.url), "utf8");
  assert.ok(repairSrc.includes("TRACKING_RE"), "tracking detection exists");
  assert.ok(repairSrc.includes("reclassified_tracking"), "tracking rows are reclassified, not sender-stamped");
  assert.ok(repairSrc.includes("/api/webhooks/unipile/tracking"), "the receipt re-routes to its own handler");
  assert.ok(repairSrc.includes("tracking_event_misrouted"), "the row names why it closed");
  assert.ok(repairSrc.includes("raw.email_id"), "the vendor call keys on the RAW's email id — never the event id (the 0/235 lesson)");
  assert.ok(repairSrc.includes("repaired_from_raw"), "a raw carrying from_attendee skips the vendor call entirely");
});

test("X42.28(b) post-fire: tracking events can no longer land as inbound messages", () => {
  const ingestSrc = readFileSync(new URL("../app/api/ingest/unipile/route.ts", import.meta.url), "utf8");
  // X55.12: the split rides the receipt parser's FULL vocabulary
  // (isReceiptEventName — opens, clicks, bounces, delivery failures,
  // messaging read/delivered/failed). The pin used to grep the
  // mail_(opened|link_clicked|clicked|opened_pixel) regex — exactly the
  // opens/clicks-only gate that let bounce/fail events fall through to
  // message-ingest, the defect X55.12 closed.
  assert.ok(ingestSrc.includes("isReceiptEventName"), "the tracking split at the ingest edge rides the full receipt vocabulary (X55.12)");
  assert.ok(ingestSrc.includes("/api/webhooks/unipile/tracking"), "forwarded to the receipts route");
  assert.ok(ingestSrc.includes('rerouted: "tracking"'), "the response says what happened");
  // and the fall-through is forbidden: a failed forward must NOT ingest
  assert.ok(ingestSrc.includes("never a message — even a failed forward"), "no fall-through to ingestEvent on a receipt");
});
