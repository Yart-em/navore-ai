import { test } from "node:test";
import assert from "node:assert/strict";
import { parseJwtClaims, bearerToken, authenticateRead } from "../lib/read-auth";

const b64url = (obj: unknown): string =>
  Buffer.from(JSON.stringify(obj)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const fakeJwt = (claims: Record<string, unknown>): string =>
  `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(claims)}.signature`;

// ---------- bearerToken ----------

test("bearerToken extracts the token and rejects everything else", () => {
  assert.equal(bearerToken("Bearer abc.def.ghi"), "abc.def.ghi");
  assert.equal(bearerToken("bearer abc"), "abc");           // case-insensitive scheme
  assert.equal(bearerToken("  Bearer   spaced  "), "spaced");
  assert.equal(bearerToken("Basic dXNlcjpwYXNz"), null);    // wrong scheme
  assert.equal(bearerToken("abc.def.ghi"), null);           // bare token is not accepted
  assert.equal(bearerToken(null), null);
  assert.equal(bearerToken(""), null);
});

// ---------- parseJwtClaims (decode only — verification is auth.getUser's job) ----------

test("parseJwtClaims decodes url-safe base64 payloads", () => {
  const claims = { sub: "u1", tenant_id: "t-42", role: "authenticated" };
  assert.deepEqual(parseJwtClaims(fakeJwt(claims)), claims);
});

test("parseJwtClaims handles payloads whose base64 needs padding", () => {
  // craft claims until the payload length % 4 != 0
  for (const filler of ["a", "ab", "abc", "abcd"]) {
    const claims = { tenant_id: filler };
    const parsed = parseJwtClaims(fakeJwt(claims));
    assert.deepEqual(parsed, claims);
  }
});

test("parseJwtClaims rejects malformed tokens instead of throwing", () => {
  assert.equal(parseJwtClaims("not-a-jwt"), null);
  assert.equal(parseJwtClaims("a.b"), null);                  // 2 parts
  assert.equal(parseJwtClaims("a.b.c.d"), null);              // 4 parts
  assert.equal(parseJwtClaims(`x.${b64url("just a string")}.y`), null); // non-object payload
  assert.equal(parseJwtClaims("x.!!!!.y"), null);             // invalid base64
});

// ---------- authenticateRead: fail-closed paths that need no network ----------

test("authenticateRead fails closed when Supabase env is missing", async (t) => {
  const savedUrl = process.env.SUPABASE_URL;
  const savedAnon = process.env.SUPABASE_ANON_KEY;
  const savedPub = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  t.after(() => {
    if (savedUrl !== undefined) process.env.SUPABASE_URL = savedUrl;
    if (savedAnon !== undefined) process.env.SUPABASE_ANON_KEY = savedAnon;
    if (savedPub !== undefined) process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = savedPub;
  });
  const res = await authenticateRead("Bearer whatever");
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.status, 500);
    assert.match(res.error, /not configured/);
  }
});

test("authenticateRead 401s without a bearer token before any network call", async (t) => {
  const savedUrl = process.env.SUPABASE_URL;
  const savedAnon = process.env.SUPABASE_ANON_KEY;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_ANON_KEY = "anon-key-for-test";
  t.after(() => {
    if (savedUrl !== undefined) process.env.SUPABASE_URL = savedUrl; else delete process.env.SUPABASE_URL;
    if (savedAnon !== undefined) process.env.SUPABASE_ANON_KEY = savedAnon; else delete process.env.SUPABASE_ANON_KEY;
  });
  for (const header of [null, "", "Basic abc", "Token xyz"]) {
    const res = await authenticateRead(header);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.status, 401);
  }
});
