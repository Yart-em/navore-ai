/**
 * X52.5 — the partition runway ended 2027-08 with the extension unowned
 * (2026-08-23 audit): past the last monthly partition every row lands
 * SILENTLY in the default partition, and re-attaching a real partition over
 * its range means moving rows out first — an unplanned maintenance window on
 * the hottest tables.
 *
 * The fix, pinned here:
 *   1. migration 0121 extends the monthly series 12 months past the current
 *      end (through 2028-08) for all five partitioned tables, idempotent, and
 *      hands the runway probe (`partition_runway()`) to the cockpit;
 *   2. the `partition_runway` detector (lib/ops/detect.ts, wired in
 *      /api/ops/anomalies) is verify-applied.sql's 90-day runway warning on a
 *      clock at the SOW's 120-day floor — proven below with mocked dates.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { detectPartitionRunway, PARTITIONED_TABLES } from "../lib/ops/detect";
import { PARTITION_RUNWAY_MIN_DAYS, PARTITION_RUNWAY_SEVERE_DAYS } from "../lib/ops/thresholds";

const mig = readFileSync(new URL("../supabase/migrations/0121_partition_runway.sql", import.meta.url), "utf8");

/* ── the migration ─────────────────────────────────────────────────────── */

test("X52.5: 0121 extends the monthly series 12 months (2027-09 → 2028-08) for all five partitioned tables", () => {
  assert.ok(mig.includes("X52.5"), "provenance");
  for (const t of ["messages", "evidence", "audit_log", "chat_messages", "vessel_positions"]) {
    assert.ok(mig.includes(`('${t}')`), `series covers ${t}`);
  }
  assert.match(mig, /generate_series\(date '2027-09-01', date '2028-08-01', interval '1 month'\)/,
    "the 12-month extension, starting the month AFTER the current 2027_08 end");
  // the 0001/0010 declaration pattern, mirrored exactly: idempotent by construction
  assert.match(mig, /create table if not exists %I partition of %I for values from \(%L\) to \(%L\);/,
    "create-table-if-not-exists partition-of — a re-run is a no-op, never a rollback of the paste");
  assert.match(mig, /do \$\$/);
});

test("X52.5: every new partition gets 0010's RLS treatment in the same loop (RLS does not recurse from the parent)", () => {
  // the hole 0010 closed: PostgREST exposes partitions as ordinary tables
  assert.match(mig, /alter table %I enable row level security;/);
  assert.match(mig, /revoke all on %I from anon, authenticated;/);
  assert.match(mig, /force row level security/, "chat_messages' creation-loop form (0010) is kept for its partitions");
});

test("X52.5: the runway probe names all five tables and is service_role-only", () => {
  assert.match(mig, /create or replace function partition_runway\(\)/);
  const probe = mig.slice(mig.indexOf("create or replace function partition_runway()"));
  for (const t of ["messages", "evidence", "audit_log", "chat_messages", "vessel_positions"]) {
    assert.ok(probe.includes(`'${t}'`), `probe covers ${t}`);
  }
  assert.match(probe, /security invoker/, "reads catalogs only — no definer rights");
  assert.match(probe, /substring\(child\.relname from '\\d\{4\}_\\d\{2\}\$'\)/, "the verify-applied month extraction");
  // PostgREST's default EXECUTE-to-PUBLIC would make it anon-callable (0120's class)
  assert.match(mig, /revoke execute on function partition_runway\(\) from anon, authenticated, public;/);
  assert.match(mig, /grant execute on function partition_runway\(\) to service_role;/);
  assert.match(mig, /notify pgrst, 'reload schema';/);
});

test("X52.5: the apply-chunks copy is byte-identical", () => {
  const chunk = readFileSync(new URL("../supabase/apply-chunks/0121_partition_runway.sql", import.meta.url), "utf8");
  assert.equal(chunk, mig);
});

/* ── the detector (mocked-date dry runs) ───────────────────────────────── */

const RUNWAY = PARTITIONED_TABLES.map((table) => ({ table, lastMonth: "2028-08-01" as string | null }));

test("X52.5: ≥120 days of runway stays quiet (today's real state — the 0121 extension landed)", () => {
  const now = new Date("2026-08-23T12:00:00.000Z"); // the audit date
  assert.deepEqual(detectPartitionRunway(RUNWAY, now), []);
  // exactly at the floor is still inside it (verify-applied fires strictly-under)
  const atFloor = new Date("2028-04-03T00:00:00.000Z"); // 2028-08-01 minus 120 days
  assert.deepEqual(detectPartitionRunway(RUNWAY, atFloor), []);
});

test("X52.5: <120 days of runway fires, per table, tab-only", () => {
  const now = new Date("2028-04-15T00:00:00.000Z"); // 108 days to 2028-08-01
  const events = detectPartitionRunway(RUNWAY, now);
  assert.equal(events.length, PARTITIONED_TABLES.length, "one incident per partitioned parent");
  for (const e of events) {
    assert.equal(e.detector, "partition_runway");
    assert.equal(e.severity, 2, "uncomfortable, not yet imminent");
    assert.equal(e.kind, "operational");
    assert.equal(e.pages, false, "never the paging set — the fix is one migration at human pace");
    assert.equal(e.facts.runway_days, 108);
    assert.equal(e.facts.last_partition_month, "2028-08-01");
    assert.match(e.note, /default partition/, "the note names the silent-landing trap");
  }
  const tables = events.map((e) => e.subject).sort();
  assert.deepEqual(tables, [...PARTITIONED_TABLES].sort());
});

test("X52.5: inside the last month is severity 3; no monthly partitions at all is severity 3", () => {
  const imminent = detectPartitionRunway(RUNWAY, new Date("2028-07-20T00:00:00.000Z")); // 12 days out
  assert.equal(imminent.length, PARTITIONED_TABLES.length);
  assert.ok(imminent.every((e) => e.severity === 3), `under ${PARTITION_RUNWAY_SEVERE_DAYS} days the window is imminent`);
  assert.ok(imminent.every((e) => !e.pages), "severity 3 and still not paging — it fires months ahead by design");

  const bare = detectPartitionRunway([{ table: "messages", lastMonth: null }], new Date("2026-08-23T12:00:00.000Z"));
  assert.equal(bare.length, 1);
  assert.equal(bare[0].severity, 3);
  assert.match(bare[0].title, /NO monthly partitions/);
  assert.equal(bare[0].facts.runway_days, null);
});

test("X52.5: the detector reads the verify-applied convention — the last partition's START month, conservative by one month", () => {
  assert.equal(PARTITION_RUNWAY_MIN_DAYS, 120, "the SOW floor");
  // 2028_08 covers through 2028-09-01 but counts as 2028-08-01: a probe at
  // 2028-08-15 sees a table mid-final-partition as inside the severe window,
  // not as covered to month end.
  const e = detectPartitionRunway(RUNWAY, new Date("2028-08-15T00:00:00.000Z"));
  assert.equal(e.length, PARTITIONED_TABLES.length);
  assert.ok(Number(e[0].facts.runway_days) < 0);
});

/* ── the wiring ────────────────────────────────────────────────────────── */

test("X52.5: the anomalies route calls partition_runway() and builds one input per expected table", () => {
  const src = readFileSync(new URL("../app/api/ops/anomalies/route.ts", import.meta.url), "utf8");
  assert.match(src, /db\.rpc\("partition_runway"\)/, "the probe is the RPC from 0121");
  assert.match(src, /PARTITIONED_TABLES\.map\(\(table\) => \(\{ table, lastMonth: byTable\.get\(table\) \?\? null \}\)\)/,
    "a parent absent from the probe result is reported with lastMonth null — never silently skipped");
  assert.match(src, /miss\("partition_runway"/, "a failed probe is undetermined, never green");
});
