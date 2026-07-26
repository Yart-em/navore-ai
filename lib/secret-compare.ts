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
