/**
 * Query-string parsing that treats an EMPTY value as an absent one.
 *
 * `p.get("limit") ?? "100"` looks like it defaults, and does — but only when the
 * key is MISSING. `?limit=` returns `""`, `??` does not fire, `Number("")` is
 * `0`, and `0` is finite, so every guard downstream passed it through to a clamp
 * that turned it into 1. Both chat read endpoints answered a list request with a
 * single row and `truncated: true`, which a client reads as "there is one, and
 * there are more" — a wrong answer, delivered with confidence, from a URL a form
 * with an empty input produces by accident.
 *
 * So the rule is stated once and tested once, rather than re-derived at each
 * call site. An explicit `?limit=0` is still a request for zero and still meets
 * whatever clamp the caller applies; only "the parameter is there but says
 * nothing" is treated as not-supplied.
 */

/**
 * A numeric query parameter, or `fallback` when it is missing, blank, or not a
 * number. Clamping is deliberately left to the caller: the bounds differ per
 * endpoint and belong next to the query they bound.
 */
export function numberParam(raw: string | null | undefined, fallback: number): number {
  if (raw === null || raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (trimmed === "") return fallback;
  const n = Number(trimmed);
  // NaN and ±Infinity both. `?limit=Infinity` is finite-adjacent enough to slip
  // past a `!Number.isNaN` check and then survives `Math.floor` unchanged.
  return Number.isFinite(n) ? n : fallback;
}
