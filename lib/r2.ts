import { AwsClient } from "aws4fetch";
import { createHash } from "node:crypto";

/**
 * Cloudflare R2 (S3-compatible) verbatim storage.
 * Every inbound item lands here BEFORE any processing — nothing is ever
 * silently dropped (SOW F1). aws4fetch keeps us runtime-agnostic
 * (works in both Node and Edge serverless).
 */
function r2Client(): AwsClient {
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY } = process.env;
  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) {
    throw new Error("R2 is not configured (R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY)");
  }
  return new AwsClient({
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
  });
}

export interface RawStorable {
  channel: string;
  providerEventId: string;
  receivedAt: string; // ISO
  raw: unknown;
}

/**
 * One path segment, safe to interpolate into a URL.
 *
 * `providerEventId` is frequently the sender's own RFC822 Message-ID
 * (lib/unipile.ts falls back to it), so it is chosen by whoever sent the mail.
 * The key is concatenated into a URL and parsed by WHATWG rules, which means:
 *
 *   - `..` normalises away and ESCAPES THE TENANT PREFIX — one desk's verbatim
 *     written under another desk's path,
 *   - `?` and `#` truncate the key, so two different events collapse onto one
 *     object and one message's verbatim silently overwrites another's while
 *     both keep separate `messages` rows pointing at it.
 *
 * Percent-encoding is not enough: the parser decodes and re-normalises. So the
 * segment is restricted to characters that cannot mean anything to a path, and
 * anything else is replaced. Collisions are avoided by appending a short hash of
 * the ORIGINAL value, so two ids that sanitise alike still get distinct objects.
 */
function safeSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._@+-]/g, "_").replace(/\.\.+/g, "_").slice(0, 120);
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 12);
  return `${cleaned || "unnamed"}.${digest}`;
}

/** Stores the verbatim event; returns the r2:// reference for messages.raw_ref. */
export async function putRawObject(tenantScope: string, msg: RawStorable): Promise<string> {
  const accountId = process.env.R2_ACCOUNT_ID as string;
  const bucket = process.env.R2_BUCKET_RAW ?? "raw-messages";
  const month = msg.receivedAt.slice(0, 7); // yyyy-mm
  // Every segment sanitised: tenantScope and channel are ours today, but a key
  // that is only safe while three separate callers stay well-behaved is not safe.
  const key = `raw/${safeSegment(tenantScope)}/${safeSegment(msg.channel)}/${month}/${safeSegment(msg.providerEventId)}.json`;

  const body = JSON.stringify(msg.raw);
  const res = await r2Client().fetch(
    `https://${accountId}.r2.cloudflarestorage.com/${bucket}/${key}`,
    {
      method: "PUT",
      body,
      headers: {
        "content-type": "application/json",
        // S3 REQUIRES Content-Length on a PUT (411 MissingContentLength) and
        // the runtime does not guarantee it (a string body can go out chunked).
        // Set it explicitly — the class is dead, not avoided. (Production
        // incident 2026-08-02: a heredoc-newline in R2_ACCESS_KEY_ID masked
        // this entirely — the header was invalid before length ever mattered.)
        "content-length": String(Buffer.byteLength(body)),
      },
    },
  );
  if (!res.ok) {
    throw new Error(`R2 PUT failed (${res.status}): ${await res.text()}`);
  }
  return `r2://${bucket}/${key}`;
}

/** Reads back a verbatim object by its r2:// reference (Zone 2 workers). */
export async function getRawObject(rawRef: string): Promise<unknown> {
  const accountId = process.env.R2_ACCOUNT_ID as string;
  const match = rawRef.match(/^r2:\/\/([^/]+)\/(.+)$/);
  if (!match) throw new Error(`Malformed raw_ref: ${rawRef}`);
  const [, bucket, key] = match;

  const res = await r2Client().fetch(
    `https://${accountId}.r2.cloudflarestorage.com/${bucket}/${key}`,
  );
  if (!res.ok) {
    throw new Error(`R2 GET failed (${res.status}) for ${rawRef}`);
  }
  return res.json();
}
