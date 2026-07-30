import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SEATS, SEAT_MEANING } from "../lib/ui/seats";
import { defaultActingFor, ACTING_SEATS } from "../lib/ui/seats";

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
function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.name === "node_modules" || e.name.startsWith(".")
      ? []
      : e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );
}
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
  const page = read("app/app/page.tsx");
  assert.match(page, /onboarded_at == null/, "the app must gate on onboarded_at, not on seats.length");
});

/**
 * The test that the previous version of this file could not be.
 *
 * It asserted `opens.length >= 2` and a blurb longer than 15 characters, and
 * passed while EIGHT of eleven lines were false — every one of them describing
 * an engine that exists behind a route no signed-in human can call. Counting
 * lines cannot detect a lie; this pins each claim to reachability.
 */
test("no seat advertises a capability that is machine-only", () => {
  const SECRET_GATED: [string, RegExp][] = [
    ["app/api/matching/run/route.ts", /funnel|cargo → ships|ship → cargo|shortlist|ranked by TCE/i],
    ["app/api/matching/cargoes/route.ts", /best cargo|cargo → ships/i],
    ["app/api/engine/laytime/route.ts", /laytime|demurrage/i],
    ["app/api/voyages/route.ts", /voyage alert|ETA slip|laycan risk|waiting for berth|voyage execution|deviation/i],
  ];
  const lines = SEATS.flatMap((s) => SEAT_MEANING[s].opens);

  for (const [route, topic] of SECRET_GATED) {
    // If the gate is ever REMOVED, this test must stop forbidding the claim —
    // otherwise it becomes a rule that outlives its reason and blocks true copy.
    const gated = /x-ingest-secret/.test(read(route));
    if (!gated) continue;
    for (const line of lines) {
      assert.ok(
        !topic.test(line),
        `onboarding promises "${line}", but ${route} is x-ingest-secret-gated — ` +
        `no signed-in broker can reach it. Either open the route or drop the claim.`,
      );
    }
  }

  // `port_context` is read by four call sites and written by none, so any
  // congestion/port-cost promise could never fire under any circumstances.
  const writers = ["lib", "app"].flatMap((d) => walk(join(ROOT, d)))
    .filter((f) => /\.ts$/.test(f))
    .filter((f) => /from\("port_context"\)[\s\S]{0,120}?(insert|upsert)/.test(readFileSync(f, "utf8")));
  if (writers.length === 0) {
    for (const line of lines) {
      assert.ok(
        !/congestion|port cost/i.test(line),
        `onboarding promises "${line}", but nothing writes port_context — it can never fire.`,
      );
    }
  }
});

test("seats are READ, not just written — the framing promise is kept", () => {
  /*
   * `users.seats` was a write-only column: onboarding said the seat decides
   * whether a walk-away is a floor or a ceiling, and NOTHING read it. An owner
   * who picked "Owner" still got a CEILING, because the negotiation view
   * hardcoded "charterer" — the wrong side of the number they were about to
   * quote.
   *
   * The pure-function half is asserted BY CALLING IT. An earlier version of
   * this test inspected the `useState` initializer, and a QA agent defeated it
   * by moving the hardcoded "charterer" into the seeding effect one line below:
   * the initializer was empty, `defaultActingFor` was still referenced, and the
   * bug was fully restored. Source inspection cannot express "and no other line
   * overrides it".
   */
  assert.equal(defaultActingFor(["owner"]), "owner");
  assert.equal(defaultActingFor(["charterer"]), "charterer");
  assert.equal(defaultActingFor(["operator"]), "operator");
  // A broker is a job, not a side.
  assert.equal(defaultActingFor(["broker"]), null, "broker alone names no side");
  // Ambiguity must ASK, never guess: the case that used to pick charterer.
  assert.equal(defaultActingFor(["owner", "charterer"]), null);
  assert.equal(defaultActingFor(["owner", "charterer", "operator"]), null);
  assert.equal(defaultActingFor([]), null);
  // Order must not decide a side.
  assert.equal(defaultActingFor(["broker", "owner"]), "owner");
  assert.equal(defaultActingFor(["owner", "broker"]), "owner");

  // The vocabulary must not be re-declared privately — that copy drifted and
  // omitted a seat.
  const nv = read("components/NegotiationView.tsx");
  assert.match(nv, /ACTING_SEATS/, "the seat chips must use the shared vocabulary");
  assert.ok(!/const SEATS = \[/.test(nv), "NegotiationView must not redeclare the seat vocabulary");
  const page = read("app/app/page.tsx");
  assert.match(page, /seats=\{seats\}/, "page.tsx must pass the saved seats into the negotiation view");

  // And no literal side may be baked in ANYWHERE in the seat wiring — not the
  // initializer, not the effect. This is the assertion the agent's sabotage
  // slipped past.
  const wiring = nv.slice(nv.indexOf("const [seat, setSeat]"), nv.indexOf("const run ="))
    .replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  for (const side of ACTING_SEATS) {
    assert.ok(
      !new RegExp(`setSeat\\(\\s*["']${side}["']`).test(wiring) &&
      !new RegExp(`useState<string>\\([^)]*["']${side}["']`).test(wiring),
      `a literal "${side}" is written into the seat state — it must come from the user's saved seats, ` +
      `or stay empty and ask. A hardcoded side prices an owner's walk-away as a ceiling.`,
    );
  }
  /*
   * And no INDEXED default either. A QA agent defeated the literal check above
   * with `setSeat(d ?? ACTING_SEATS[0])` — `ACTING_SEATS[0]` is "charterer", so
   * the owner's-walk-away-as-a-ceiling bug was fully restored while every
   * assertion stayed green. Any fallback at all is the bug: the whole point is
   * that an unresolvable seat must ASK.
   */
  assert.ok(
    !/setSeat\([^)]*\?\?/.test(wiring) && !/ACTING_SEATS\[\d\]/.test(wiring) && !/SEATS\[\d\]/.test(wiring),
    "the seat must have no fallback default — indexing the vocabulary is the same bug spelled differently",
  );
  assert.match(wiring, /if \(d\)/, "the seed applies only when a side was actually resolved");
});

test("a user with no roster row is never trapped on the onboarding screen", () => {
  /*
   * Continue is disabled when `!known`, and Skip used to POST anyway, take the
   * 404 that such a user ALWAYS gets, and never call onDone(). Both buttons
   * dead-ended and a reload replayed it forever — on a screen whose own
   * docstring says "It does not block".
   */
  const c = read("components/Onboarding.tsx");
  assert.match(
    c, /seats\.length === 0 && !known/,
    "skipping with nothing to save must not need the server's permission",
  );
  assert.match(
    c, /onSkip/,
    "a failed save must offer the same escape hatch a failed load does",
  );
  const escapes = c.match(/Continue anyway/g) ?? [];
  assert.ok(escapes.length >= 2, "both the load-failure and save-failure branches need an escape");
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

test("a user the roster cannot record is not asked forever", () => {
  /*
   * M7. The lockout was fixed, but `app/app/page.tsx` gates on
   * `onboarded_at == null`, and for a `known: false` user the POST 404s without
   * writing — so `onboarded_at` can NEVER be set and the question returns on
   * every reload. The component's own docstring says an answered-and-declined
   * user is not prompted again; the one user the server cannot record was the
   * one asked every single time.
   */
  const c = read("components/Onboarding.tsx");
  assert.match(c, /skipKey\(/, "a decline the server cannot hold must be remembered somewhere");
  assert.match(c, /localStorage\.setItem\(skipKey\(userId\), "1"\)/, "the decline must be recorded on skip");
  assert.match(c, /getItem\(skipKey\(r\.user_id\)\) === "1"/,
    "the recorded value must be the one that is checked — an inverted or mismatched " +
    "comparison silently never honours the decline, which IS the bug this pins");
  assert.match(c, /localStorage\.removeItem\(skipKey\(userId\)\)/,
    "and cleared once the server CAN record it, so the local stand-in cannot outlive its reason");
  // The check must be gated on the user being UNKNOWN — otherwise the local
  // record suppresses onboarding for users the server can perfectly well record.
  assert.match(c, /if \(!r\.known && r\.user_id\)/, "the local record applies only to a user with no roster row");
  // And the skip path must actually let them in.
  const skipPath = c.slice(c.indexOf("if (seats.length === 0 && !known)"), c.indexOf("setBusy(true)"));
  assert.match(skipPath, /onDone\(\);/, "skipping must call onDone — otherwise the user is trapped again");
  // Private-mode browsers throw on localStorage; asking again is acceptable,
  // crashing the first screen is not.
  const uses = c.match(/try \{ *window\.localStorage/g) ?? [];
  assert.ok(uses.length >= 2, "every localStorage access must be guarded — it throws in private mode");
  /*
   * Scoped per user id. One browser-wide key meant broker A (no roster row)
   * skipping suppressed the screen for broker B on the same machine — and with
   * it the "not in this firm's roster" banner, which is the only place that
   * sentence appears. B lands in a product that silently cannot save for them.
   */
  assert.match(c, /navore\.onboarding\.skipped\.\$\{userId\}/, "the local record must be scoped per user");
});

test("the onboarding load does not reset the broker's in-progress selection", () => {
  /*
   * `load` was `useCallback(…, [onDone])`, and `app/app/page.tsx` passes
   * `onDone={() => setNeedsOnboarding(false)}` — a fresh arrow on EVERY Page
   * render. So `load` was a new function on every Page render, the effect
   * re-ran, and `setPicked(r.seats ?? [])` wiped whatever had been ticked:
   * tick Owner and Charterer, the thread list resolves, Page re-renders,
   * selection reverts to the server's — plus a duplicate GET.
   */
  const c = read("components/Onboarding.tsx");
  const load = c.slice(c.indexOf("const load = useCallback"), c.indexOf("useEffect(() => { void load(); }"));
  assert.ok(load.length > 100, "could not locate the load callback");
  assert.ok(
    !/\}, \[[^\]]*onDone[^\]]*\]\);\s*$/.test(load.trimEnd()),
    "onDone must not be a dependency of load — the parent re-creates it every render",
  );
  assert.match(c, /doneRef/, "onDone must be reached through a ref so its identity cannot retrigger the load");
});

test("the empty-seat prompt does not tell a broker they picked too many seats", () => {
  /*
   * M6: the single sentence "your desk sits on more than one" is true for one
   * of the four ways to reach an empty seat, and false for the commonest — a
   * desk whose only seat is "broker", which is this product's core persona and
   * picked exactly ONE. Same false-copy class the seat panel was corrected for.
   */
  const nv = read("components/NegotiationView.tsx");
  const block = nv.slice(nv.indexOf("{!seat ? ("), nv.indexOf("{!seat ? (") + 1600);
  assert.match(block, /seats\.includes\("broker"\)/, "the broker case must be distinguished");
  assert.match(block, /ACTING_SEATS/, "the 'more than one' branch must be derived from the actual seats");
  assert.ok(
    !/^\s*Pick a side before running the read — your desk sits on more than one/m.test(block),
    "the unconditional 'more than one' sentence must not return",
  );
});
