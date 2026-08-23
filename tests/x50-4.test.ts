/**
 * X50.4 — the vendor pool's rate gate: spaced starts (the 600/min shape),
 * Retry-After honored when the vendor sends it, an exponential post-429
 * cooldown otherwise. Measured driver: run cd6147f1 logged 895 statics 429s —
 * instant-fail 429s spinning under the concurrency gate; the rate gate holds
 * NEW STARTS so the storm never forms.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  vendorFetch, vendorRateLimited, vendorPoolSnapshot, retryAfterMs, poolHoldMs,
  __setPoolSleepForTests, VENDOR_MIN_INTERVAL_MS,
} from "../lib/ais/vendor-pool";

test("X50.4: Retry-After parsing — seconds, HTTP-date, ratelimit-reset, absent", () => {
  assert.equal(retryAfterMs(new Headers({ "retry-after": "2" })), 2000);
  const in30 = new Date(Date.now() + 30_000).toUTCString();
  const got = retryAfterMs(new Headers({ "retry-after": in30 }));
  assert.ok(got != null && got > 25_000 && got <= 30_000, "HTTP-date honored");
  const epoch = Math.floor(Date.now() / 1000) + 5;
  const rr = retryAfterMs(new Headers({ "ratelimit-reset": String(epoch) }));
  assert.ok(rr != null && rr > 4000 && rr <= 5000, "epoch reset honored");
  assert.equal(retryAfterMs(new Headers()), null);
});

test("X50.4: a 429 with Retry-After holds new starts for exactly the vendor's window; without it, the cooldown grows exponentially", async () => {
  const sleeps: number[] = [];
  __setPoolSleepForTests(async (ms) => { sleeps.push(ms); });
  try {
    vendorRateLimited(new Headers({ "retry-after": "3" }));
    const h1 = poolHoldMs();
    assert.ok(h1 > 2500 && h1 <= 3000, `Retry-After 3 s honored (got ${h1})`);
    vendorRateLimited(); // no header — exponential from the base
    vendorRateLimited();
    vendorRateLimited();
    // base 1 s → 2 s → 4 s — each raises the floor further
    const h2 = poolHoldMs();
    assert.ok(h2 > h1, "the exponential cooldown out-holds the honored one here");
  } finally {
    __setPoolSleepForTests(null);
  }
  assert.equal(sleeps.length, 0, "rate-limit registration itself never sleeps — the gate holds at fetch time");
});

test("X50.4: vendorFetch spaces starts (≥ the min interval) and holds during a cooldown — and the fetch still happens after the hold", async () => {
  const sleeps: number[] = [];
  __setPoolSleepForTests(async (ms) => { sleeps.push(ms); });
  const calls: string[] = [];
  globalThis.fetch = (async (u: unknown) => { calls.push(String(u)); return new Response("{}", { status: 200 }); }) as typeof fetch;
  try {
    const t0 = Date.now();
    await vendorFetch("https://api.datalastic.com/api/v0/stat?api-key=x");
    await vendorFetch("https://api.datalastic.com/api/v0/stat?api-key=x");
    await vendorFetch("https://api.datalastic.com/api/v0/stat?api-key=x");
    assert.equal(calls.length, 3, "every call lands — the gate paces, never drops");
    assert.ok(Date.now() - t0 >= 0, "sane");
    const spaced = sleeps.filter((s) => s >= VENDOR_MIN_INTERVAL_MS - 5);
    assert.ok(spaced.length >= 1, "starts are spaced by the min interval");
    // now the cooldown: register a vendor 429, the next fetch waits it out THEN succeeds
    vendorRateLimited(new Headers({ "retry-after": "1" }));
    const before = sleeps.length;
    await vendorFetch("https://api.datalastic.com/api/v0/stat?api-key=x");
    assert.ok(sleeps.length > before, "the cooldown holds the start");
    assert.ok(sleeps[sleeps.length - 1] >= 500, "the hold is the vendor's window, not a token gesture");
  } finally {
    __setPoolSleepForTests(null);
  }
});

test("X50.4: the snapshot exposes the live cooldown for the ops heartbeat", () => {
  vendorRateLimited(new Headers({ "retry-after": "5" }));
  const snap = vendorPoolSnapshot();
  assert.ok(snap.cooldownMs > 4000 && snap.cooldownMs <= 5000, "the cooldown is visible to ops");
  assert.ok(snap.totalRateLimited > 0);
});
