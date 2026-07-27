import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SEATS, SEAT_MEANING } from "../lib/ui/seats";

/**
 * Onboarding: the seat vocabulary, and the two promises the screen makes.
 *
 * The vocabulary exists in three places that cannot import each other — a TS
 * const, a zod enum in the route, and a CHECK constraint in 0047. That is the
 * same seam that produced the watcher's un-mutable topics and the coarsening
 * floor's two spellings, so it is pinned here rather than trusted.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const migration = () => {
  const f = readdirSync(join(ROOT, "supabase/migrations")).find((x) => x.startsWith("0047"));
  assert.ok(f, "0047 is missing");
  return read(join("supabase/migrations", f));
};

test("the seat vocabulary is identical in TypeScript and in SQL", () => {
  // A value the UI offers but the CHECK rejects is a 500 on the first click;
  // a value SQL allows but `resolveSide` cannot classify renders every rate
  // unsigned, which is worse because it looks like it worked.
  const m = /check \(seats <@ array\[([^\]]+)\]/.exec(migration());
  assert.ok(m, "0047 no longer constrains the seat vocabulary");
  const inSql = [...m[1].matchAll(/'(\w+)'/g)].map((x) => x[1]).sort();
  assert.deepEqual(inSql, [...SEATS].sort(), "0047's CHECK and lib/ui/seats.ts disagree");
});

test("the route validates against the same list, by import not by copy", () => {
  const src = read("app/api/onboarding/route.ts");
  assert.match(src, /import \{ SEATS \} from "@\/lib\/ui\/seats"/);
  assert.match(src, /z\.enum\(SEATS\)/, "the route must validate from the shared const, not a literal");
});

test("seats grant nothing — no RLS policy may read the column", () => {
  /*
   * The whole safety argument for letting a user write their own seats is that
   * the column gates nothing. If a policy ever reads it, a user can widen their
   * own access by editing a field designed to be self-service.
   */
  const dir = join(ROOT, "supabase/migrations");
  const offenders = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .filter((f) => {
      const sql = readFileSync(join(dir, f), "utf8");
      // A policy body (using/with check) that mentions the seats column.
      return /create policy[\s\S]{0,600}?\bseats\b/i.test(sql);
    });
  assert.deepEqual(
    offenders, [],
    `these read users.seats inside a policy, which turns a self-writable preference into an ` +
    `access grant:\n  ${offenders.join("\n  ")}`,
  );
});

test("skipping is recorded, so it is not asked again forever", () => {
  // `onboarded_at` set with an empty array is "asked and declined". Without it
  // the only signal is an empty seats list, which is indistinguishable from
  // never having been asked — and the screen returns on every sign-in.
  assert.match(migration(), /onboarded_at timestamptz/);
  const route = read("app/api/onboarding/route.ts");
  assert.match(route, /onboarded_at: new Date\(\)\.toISOString\(\)/);
  const page = read("app/page.tsx");
  assert.match(page, /onboarded_at == null/, "the app must gate on onboarded_at, not on seats.length");
});

test("every seat names at least two things it opens, and they are concrete", () => {
  // This panel is the first promise the product makes. A seat with an empty or
  // one-line list reads as a stub, and a vague line ("better matching") is a
  // claim nobody can check — which is how a first screen loses a broker.
  for (const s of SEATS) {
    const m = SEAT_MEANING[s];
    assert.ok(m, `no meaning for seat ${s}`);
    assert.ok(m.opens.length >= 2, `seat ${s} lists only ${m.opens.length} capability`);
    assert.ok(m.blurb.trim().length > 15, `seat ${s} has no blurb worth reading`);
  }
});

test("sign-in keeps identity and mailbox access distinct", () => {
  /*
   * OAuth here requests `openid email profile` and nothing else. A broker who
   * believed "Continue with Google" had handed us their mail would be right to
   * be angry, so the screen says so and no mail scope is requested.
   */
  const src = read("components/SignIn.tsx");
  assert.match(src, /signInWithOAuth/);
  assert.match(src, /openid email profile/);
  assert.doesNotMatch(
    src, /gmail\.readonly|mail\.read|https:\/\/www\.googleapis\.com/i,
    "sign-in must not request a mail scope — mailbox access is a separate Unipile grant",
  );
  assert.match(src, /does <b>not<\/b> give us access to your mail/);
});

test("the connect checklist reads the same predicate RLS enforces", () => {
  // If the checklist derived its own answer, it could tell a firm it is
  // participating while the gate returns zero rows — the silent-empty failure
  // 0044 and read-auth both exist to prevent.
  const src = read("components/Onboarding.tsx");
  assert.match(src, /market_access/);
  assert.match(src, /inbox_connected/);
  assert.match(src, /terms_accepted/);
  const route = read("app/api/onboarding/route.ts");
  assert.match(route, /auth\.marketAccess\(\)/, "the route must use the shared predicate");
});
