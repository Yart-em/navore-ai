import { AwsClient } from "aws4fetch";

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

/** Stores the verbatim event; returns the r2:// reference for messages.raw_ref. */
export async function putRawObject(tenantScope: string, msg: RawStorable): Promise<string> {
  const accountId = process.env.R2_ACCOUNT_ID as string;
  const bucket = process.env.R2_BUCKET_RAW ?? "raw-messages";
  const month = msg.receivedAt.slice(0, 7); // yyyy-mm
  const key = `raw/${tenantScope}/${msg.channel}/${month}/${msg.providerEventId}.json`;

  const res = await r2Client().fetch(
    `https://${accountId}.r2.cloudflarestorage.com/${bucket}/${key}`,
    {
      method: "PUT",
      body: JSON.stringify(msg.raw),
      headers: { "content-type": "application/json" },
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
