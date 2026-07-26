/**
 * The one name normalizer. Lives outside resolve.ts so both the resolver and
 * the market-identity layer can share it without an import cycle
 * (resolve ⇄ identity). Re-exported from resolve.ts for existing importers.
 */
export function normalizeName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
