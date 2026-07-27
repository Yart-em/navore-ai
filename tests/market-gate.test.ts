import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { marketAccess } from "../lib/market/participation";
import { MARKET_TERMS_VERSION } from "../lib/market/terms";

/**
 * The give-to-get gate, tested by RUNNING it.
 *
 * `lib/market/participation.ts` is the ONE definition of X1.7 + X8.1 — the
 * predicate the RLS function mirrors and every UI checklist reads, so that
 * "two copies of an access rule" cannot drift. An adversarial round found the
 * single copy had no behavioural test at all: `allowed: true` unconditionally,
 * dropping the version pin, dropping `status = 'active'`, and
 * `(inboxes ?? 0) >= 0` were ALL green across the whole suite. The only
 * references in `tests/` asserted that the IMPORT STATEMENT existed.
 *
 * It takes its client as an argument, so a stub is all this needs.
 */

/**
 * A stub FAITHFUL to postgrest-js on the one point that matters here.
 *
 * The first version returned `count` whatever `select()` was given, and that
 * blindness hid a platform-wide outage: dropping `{ count: "exact" }` was green,
 * and in production `count` is parsed out of `Content-Range` ONLY when the
 * `Prefer: count=…` header is set — i.e. only when `select()` was passed a
 * count option (`PostgrestBuilder.ts`). Without it `count` is null for every
 * tenant, `inbox_connected` is false for everyone, and EVERY firm loses
 * market-plane access while the gate looks like it is working.
 *
 * So this returns a count only when asked for one, and records the columns it
 * was asked for.
 */
function stubDb(opts: {
  inboxes?: number;
  /** A null count with NO error — the header was absent or unparseable. */
  nullCount?: boolean;
  inboxError?: string;
  /** A count returned ALONGSIDE an error — PostgREST can do this. */
  inboxCountDespiteError?: number;
  acceptedAt?: string | null;
  version?: string | null;
  tenantError?: string;
}) {
  const seen: { table: string; filters: Record<string, unknown>; cols?: string; count?: string }[] = [];
  return {
    seen,
    from(table: string) {
      const filters: Record<string, unknown> = {};
      const rec: { table: string; filters: Record<string, unknown>; cols?: string; count?: string } = { table, filters };
      seen.push(rec);
      const chain = {
        select: (cols?: string, o?: { count?: string; head?: boolean }) => {
          rec.cols = cols;
          rec.count = o?.count;
          return chain;
        },
        eq: (k: string, v: unknown) => { filters[k] = v; return chain; },
        maybeSingle: () => Promise.resolve(
          opts.tenantError
            ? { data: null, error: { message: opts.tenantError } }
            : {
                data: {
                  market_terms_accepted_at: opts.acceptedAt ?? null,
                  market_terms_version: opts.version ?? null,
                },
                error: null,
              },
        ),
        then: (res: (v: unknown) => unknown) => res(
          opts.inboxError
            ? { count: opts.inboxCountDespiteError ?? null, error: { message: opts.inboxError } }
            // ⚠️ postgrest-js parses `count` from Content-Range ONLY when a
            // count option was requested. No option, no count — null.
            : { count: opts.nullCount ? null : rec.count ? (opts.inboxes ?? 0) : null, error: null },
        ),
      };
      return chain;
    },
  } as never;
}

const ACCEPTED = { acceptedAt: "2026-07-27T00:00:00Z", version: MARKET_TERMS_VERSION };

test("both halves are required — neither alone opens the gate", async () => {
  assert.equal((await marketAccess(stubDb({ inboxes: 1, ...ACCEPTED }), "t1")).allowed, true);
  assert.equal(
    (await marketAccess(stubDb({ inboxes: 0, ...ACCEPTED }), "t1")).allowed, false,
    "consent without an ingesting inbox is not give-to-get",
  );
  assert.equal(
    (await marketAccess(stubDb({ inboxes: 3, acceptedAt: null, version: null }), "t1")).allowed, false,
    "an inbox without consent must not read the shared plane",
  );
});

test("the consent row is read from `tenants`, scoped to the ASKING tenant", async () => {
  /*
   * `maybeSingle()` ignored `from()` and every `.eq()`, so two mutations were
   * invisible: dropping `.eq("id", tenantId)` — after which ANY tenant's
   * acceptance satisfies ANY other tenant's gate — and reading the consent from
   * `desks` instead of `tenants` entirely.
   */
  const db = stubDb({ inboxes: 1, ...ACCEPTED });
  await marketAccess(db, "t1");
  const seen = (db as unknown as { seen: { table: string; filters: Record<string, unknown> }[] }).seen;
  const consent = seen.find((r) => r.table === "tenants");
  assert.ok(consent, "consent must be read from `tenants` — no other table carries the acceptance");
  assert.equal(consent.filters.id, "t1", "and from the ASKING tenant's row, or one firm's consent opens another's gate");
});

test("a SUPERSEDED consent closes the gate", async () => {
  /*
   * Consent is to a specific document. Dropping the version comparison was
   * green, and it would mean a firm that accepted an older agreement — one
   * making different promises about what leaves their desk — keeps reading the
   * market plane under terms they never saw.
   */
  const stale = await marketAccess(
    stubDb({ inboxes: 1, acceptedAt: "2026-07-01T00:00:00Z", version: "market-terms-2026-07-27.1" }), "t1",
  );
  assert.equal(stale.terms_accepted, false, "a superseded version is not acceptance of the current text");
  assert.equal(stale.allowed, false);
});

test("an UNREADABLE answer never opens the gate", async () => {
  /*
   * `determined` exists because neither query's error was checked: a failed
   * read produced `inbox_connected: false`, indistinguishable from a genuinely
   * unconnected firm. The fix must fail CLOSED — dropping `determined &&` from
   * `allowed` was green, and it opens a confidentiality gate on a database
   * error.
   */
  const inboxFailed = await marketAccess(stubDb({ inboxError: "connection reset", ...ACCEPTED }), "t1");
  assert.equal(inboxFailed.determined, false, "a failed read must be reported as undetermined");
  assert.equal(inboxFailed.allowed, false, "an unreadable answer must never open the gate");

  const tenantFailed = await marketAccess(stubDb({ inboxes: 1, tenantError: "timeout" }), "t1");
  assert.equal(tenantFailed.determined, false);
  assert.equal(tenantFailed.allowed, false);

  /*
   * The case that makes `determined &&` load-bearing rather than decorative.
   *
   * Both failure paths above happen to produce a falsy half anyway (a null
   * count is not > 0; a null tenant row has no version), so removing
   * `determined &&` from `allowed` passed every other assertion here. But
   * PostgREST can return a count ALONGSIDE an error, and then both halves read
   * true while we know the answer is unreliable — and the gate would open on a
   * database fault. `allowed` must follow what we KNOW, not what we happened
   * to receive.
   */
  const errorWithCount = await marketAccess(
    stubDb({ inboxError: "statement timeout", inboxCountDespiteError: 5, ...ACCEPTED }), "t1",
  );
  assert.equal(errorWithCount.determined, false, "an error is undetermined however much data came with it");
  assert.equal(
    errorWithCount.allowed, false,
    "the gate must close on an undetermined read even when both halves look satisfied",
  );

  // And a healthy read is determined, or the flag would be meaningless.
  assert.equal((await marketAccess(stubDb({ inboxes: 1, ...ACCEPTED }), "t1")).determined, true);
});

test("only an ACTIVE inbox counts as connected", async () => {
  /*
   * Dropping `.eq("status", "active")` was green. A revoked or errored channel
   * would then satisfy give-to-get: a firm reads the shared plane while
   * contributing nothing, which is the exact free-ride the gate exists to stop.
   */
  const db = stubDb({ inboxes: 1, ...ACCEPTED });
  await marketAccess(db, "t1");
  const channels = (db as unknown as { seen: { table: string; filters: Record<string, unknown> }[] })
    .seen.find((s) => s.table === "channel_accounts");
  assert.ok(channels, "the gate must read channel_accounts");
  assert.equal(channels.filters.status, "active", "an inactive channel is not an ingesting inbox");
  assert.equal(channels.filters.tenant_id, "t1", "and the count must be scoped to the asking tenant");
});

test("zero inboxes is zero, not 'some'", async () => {
  // `(inboxes ?? 0) >= 0` was green, and it makes every firm connected.
  assert.equal((await marketAccess(stubDb({ inboxes: 0, ...ACCEPTED }), "t1")).inbox_connected, false);
  assert.equal((await marketAccess(stubDb({ inboxes: 1, ...ACCEPTED }), "t1")).inbox_connected, true);
});

test("the inbox count is REQUESTED, exactly, or there is no count at all", () => {
  /*
   * postgrest-js only parses `count` out of Content-Range when a count option
   * was passed to `select()`. Dropping `{ count: "exact" }` therefore makes
   * `count` null for every tenant → `inbox_connected` false for everyone → a
   * PLATFORM-WIDE market-plane lockout, with the gate's own logic untouched and
   * every unit assertion still green.
   *
   * `"planned"` is a planner ESTIMATE, wrong in both directions on a table that
   * has not been analyzed recently. A confidentiality gate may not be decided
   * by a guess.
   */
  const src = readFileSync(new URL("../lib/market/participation.ts", import.meta.url), "utf8");
  const call = src.slice(src.indexOf('from("channel_accounts")'), src.indexOf('from("tenants")'));
  assert.match(call, /count:\s*"exact"/, "an exact count, or inbox_connected is null for every tenant");
  assert.match(call, /head:\s*true/, "head:true — the rows are never used, only the count");
});

test("the stub itself is faithful: no count option means no count", async () => {
  /*
   * Guarding the guard. If this stub ever goes back to returning a count
   * unconditionally, the test above is the only thing standing between a
   * dropped count option and a platform-wide lockout — and a stub that lies is
   * how the first version of this file missed it.
   */
  const db = stubDb({ inboxes: 5, ...ACCEPTED });
  await marketAccess(db, "t1");
  const rec = (db as unknown as { seen: { table: string; count?: string }[] })
    .seen.find((x) => x.table === "channel_accounts");
  assert.equal(rec?.count, "exact", "the stub must record what select() was actually asked for");
});

test("a null count is NOT 'at least one inbox'", () => {
  /*
   * `(inboxes ?? 0)` → `(inboxes ?? 1)` was green. A null count with no error
   * is a real shape — the Content-Range header absent or unparseable — and
   * defaulting it to 1 opens the give-to-get gate for a firm contributing
   * nothing, on the strength of a number we did not receive.
   */
  return marketAccess(stubDb({ nullCount: true, ...ACCEPTED }), "t1").then((a) => {
    assert.equal(a.inbox_connected, false, "an absent count is not evidence of an inbox");
    assert.equal(a.allowed, false);
  });
});
