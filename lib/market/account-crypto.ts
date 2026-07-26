import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";

/**
 * X1.4 account-name encryption — app-side AES-256-GCM. A cargo's account is
 * carried as a CLASS until its fixture releases the name; the encrypted form
 * sits on the market_cargoes row so even a service-role SQL session cannot
 * read it casually, and the reveal (single-match rule, lib/market/release.ts)
 * decrypts it into account_name when the stem fixes.
 *
 * Key: env MARKET_ACCOUNT_KEY (any opaque string; sha256-derived to 32 bytes).
 * FAIL-CLOSED: no key → encrypt returns null → the caller DROPS the name and
 * warns, never stores plaintext. A missing key must never turn into a
 * plaintext account name on a shared row.
 */

function key(): Buffer | null {
  const k = process.env.MARKET_ACCOUNT_KEY;
  if (!k) return null;
  return createHash("sha256").update(k).digest();
}

export function encryptAccountName(name: string): string | null {
  const k = key();
  if (!k) return null;
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", k, iv);
  const ct = Buffer.concat([c.update(name, "utf8"), c.final()]);
  return `v1:${iv.toString("hex")}:${c.getAuthTag().toString("hex")}:${ct.toString("hex")}`;
}

export function decryptAccountName(enc: string): string | null {
  const k = key();
  if (!k) return null;
  const [v, iv, tag, ct] = enc.split(":");
  if (v !== "v1" || !iv || !tag || !ct) return null;
  try {
    const d = createDecipheriv("aes-256-gcm", k, Buffer.from(iv, "hex"));
    d.setAuthTag(Buffer.from(tag, "hex"));
    return Buffer.concat([d.update(Buffer.from(ct, "hex")), d.final()]).toString("utf8");
  } catch {
    return null; // wrong key or tampered ciphertext — say nothing, not garbage
  }
}
