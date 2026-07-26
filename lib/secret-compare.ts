import { timingSafeEqual, createHash } from "node:crypto";

/**
 * Constant-time secret comparison for the worker/engine routes. A plain ===
 * on secrets leaks length and prefix timing; hash both sides and compare the
 * digests in constant time.
 */
export function secretEquals(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Who is allowed to POST an ingest event.
 *
 * The header is the real mechanism. The query token exists because Unipile's
 * webhook UI accepts a URL and nothing else — no custom headers, at any plan —
 * so a header-only endpoint simply cannot be fed by their product.
 *
 * IT IS A SEPARATE SECRET, AND THAT IS THE WHOLE POINT. `INGEST_WEBHOOK_SECRET`
 * also gates every worker and engine route in this repo; a query string is
 * recorded in Vercel's request logs, Unipile's delivery logs, and any proxy in
 * between. Putting that secret in a URL to fix a webhook form would trade one
 * problem for a much larger one. `INGEST_QUERY_TOKEN` grants exactly one
 * ability — post a message into the ingest pipe — and is cheap to rotate: new
 * value, edit the webhook URL, done.
 *
 * Three refusals, all fail-closed:
 *   - a token shorter than 32 chars is not accepted at all, because this one
 *     lives in logs and a guessable value there is worse than no endpoint;
 *   - a token equal to INGEST_WEBHOOK_SECRET is refused outright, so the
 *     separation cannot be undone by a well-meaning copy-paste;
 *   - when a header is present it is the ONLY thing checked. Otherwise a
 *     caller who fails header auth could retry with `?t=` and get a second
 *     guess at a different secret.
 */
export type IngestAuth =
  | { ok: true; via: "header" | "query" }
  | { ok: false; status: 401 | 500; error: string };

const MIN_QUERY_TOKEN = 32;

export function authorizeIngest(
  header: string | null,
  queryToken: string | null,
  env: { secret?: string; token?: string } = {
    secret: process.env.INGEST_WEBHOOK_SECRET,
    token: process.env.INGEST_QUERY_TOKEN,
  },
  compare: (a: string, b: string) => boolean = secretEquals,
): IngestAuth {
  const { secret, token } = env;
  if (!secret && !token) {
    return { ok: false, status: 500, error: "ingest auth not configured" };
  }

  if (header !== null) {
    if (!secret) return { ok: false, status: 500, error: "ingest auth not configured" };
    return compare(header, secret)
      ? { ok: true, via: "header" }
      : { ok: false, status: 401, error: "unauthorized" };
  }

  if (!token) return { ok: false, status: 401, error: "unauthorized" };
  // Misconfiguration is a 500, not a 401: silently refusing every delivery
  // because a token is too short would look exactly like a wrong token.
  if (token.length < MIN_QUERY_TOKEN) {
    return { ok: false, status: 500, error: "INGEST_QUERY_TOKEN too short" };
  }
  if (secret && compare(token, secret)) {
    return { ok: false, status: 500, error: "INGEST_QUERY_TOKEN must not equal INGEST_WEBHOOK_SECRET" };
  }
  return compare(queryToken ?? "", token)
    ? { ok: true, via: "query" }
    : { ok: false, status: 401, error: "unauthorized" };
}
