/**
 * Token estimation for the context assembler.
 *
 * There is no tokenizer in the dependency set, and adding one would put a
 * model-specific artifact in the hot path of a deterministic assembler. So this
 * is an ESTIMATE — and it is deliberately biased to over-count.
 *
 * The asymmetry matters. Under-counting silently overruns the window and the
 * provider truncates from wherever it likes, which is the exact "half-cut data"
 * failure F14 exists to prevent. Over-counting merely admits one item fewer,
 * and the elision is logged and retrievable. So: when unsure, over-count.
 *
 * Calibration: English prose runs ~4 chars/token; dense JSON with punctuation,
 * quotes and ids runs closer to ~2.8. We use 3.2 as a blended divisor and add a
 * per-unit overhead for the separators and headers the assembler emits. Against
 * cl100k this reads ~8-15% high on prose and ~5% high on JSON, which is the
 * direction we want.
 */

/** Characters per token, blended prose/JSON, biased low so the count comes out high. */
const CHARS_PER_TOKEN = 3.2;

/** Per-unit framing the assembler adds (newlines, bullet, header). */
const UNIT_OVERHEAD_TOKENS = 4;

/**
 * Estimated tokens for a string. Monotonic in length, so the assembler's
 * "does the smaller form fit" logic is always sound.
 *
 * ASCII and non-ASCII are counted separately, and that is not a refinement —
 * without it the over-count bias INVERTS on non-Latin text. Dividing raw
 * `.length` by 3.2 scored 19 characters of Chinese at 6 tokens where a real
 * tokenizer charges 20-30, a 3-5x UNDER-count. On a desk that trades with CJK
 * and Greek counterparties that is the silent window overrun this whole module
 * is meant to prevent. Non-ASCII code points are therefore charged at ~1 token
 * each, which is roughly right for CJK and conservative for Greek/Cyrillic; the
 * `·`, `—` and `→` separators the renderers emit get charged honestly too.
 *
 * ASTRAL-PLANE code points are charged more again. Iterating by code point
 * counted an emoji or a rare CJK extension character as ONE token, but each is
 * four UTF-8 bytes and a real tokenizer charges two to four — so the same
 * inversion the paragraph above describes was still live for anything outside
 * the BMP, in a module whose entire argument is "when unsure, over-count".
 */
const ASTRAL_TOKENS = 4;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let wide = 0;
  let astral = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp < 128) ascii++;
    else if (cp >= 0x10000) astral++;
    else wide++;
  }
  return Math.ceil(ascii / CHARS_PER_TOKEN) + wide + astral * ASTRAL_TOKENS;
}

/** Estimated tokens for a unit rendered into a layer, including its framing. */
export function estimateUnitTokens(text: string): number {
  return estimateTokens(text) + UNIT_OVERHEAD_TOKENS;
}

/**
 * Budget for a whole assembled prompt. The SOW targets ~10–14k input tokens
 * regardless of model window — the window is not the budget, cost and recall
 * are. Sum of the per-layer caps is ~8.1k; the remainder is deliberate slack so
 * layer 2's fresh retrieval can breathe on a heavy turn.
 */
/**
 * Default context window (X21.7, 2026-07-29): raised 12k → 100k. Per-layer
 * caps scale PROPORTIONALLY off the 12k base, so a 12k request assembles
 * byte-identically to the pre-raise behavior and only the default moved.
 * The elision machinery is unchanged — long threads still compact, and
 * prompt caching on the stable prefix (layer 1) is what makes 100k × many
 * rework loops affordable against TASK_TOKEN_BUDGET.
 */
export const DEFAULT_BUDGET_TOKENS = 100_000;

/** The base the layer caps were tuned against — scaling keeps them proportional. */
export const LAYER_CAP_SCALE_BASE = 12_000;
