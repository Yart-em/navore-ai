/**
 * X42.18(a) — the backbone dead-man's ladder.
 *
 * The desk's model choice holds: **kimi-k3 primary** (MODELS.backbone), and
 * the "fallback" is first simply RETRYING kimi — the second model,
 * **`qwen/qwen3.8-max`**, enters ONLY after kimi has failed the SAME call
 * across 2 attempts (a dead-man's switch, not a preference). Provider pin:
 * DROPPED (Artem, 2026-08-06: the routing decision goes to OpenRouter) —
 * `require_parameters: true` (the chatJson default) filters the nine kimi-k3
 * upstreams to the schema-capable ones automatically. D1's determinism need
 * is met by RECORDING instead of pinning: the served model id AND the serving
 * provider come back on every result, so the canary sees upstream drift
 * without the front door depending on one queue.
 *
 * Two shapes, one rule:
 *
 *   - `backboneModelForAttempt(n)` — the CHAINED turn's shape: one call per
 *     hop, the hop chain is the retry mechanism (attempts 1-2 kimi, 3+ qwen).
 *   - `chatJsonBackbone` — the in-place shape for the seats that have no hops
 *     (seat-inference escalation, contact adjudication, market contradiction):
 *     kimi, kimi again on a fresh request (a new provider roll, not a cached
 *     failure), then qwen. Usage merges across attempts — the task ledger
 *     counts the burned tokens too (X21.7).
 */

import { chatJson, MODELS, type ModelUsage } from "@/lib/openrouter";

/** The dead-man's model (Artem, 2026-08-06): 1M context (parity with kimi-k3),
 *  structured_outputs + response_format both supported, $2/$6 per M. */
export const BACKBONE_FALLBACK_MODEL = "qwen/qwen3.8-max";

/** How many kimi attempts precede the dead-man's switch. */
export const BACKBONE_KIMI_ATTEMPTS = 2;

/** The chained turn's per-hop model: attempts 1..2 are kimi, attempt 3+ is
 *  the dead-man's model. Pure — the hop counts, this decides. */
export function backboneModelForAttempt(attempt: number): string {
  return attempt <= BACKBONE_KIMI_ATTEMPTS ? MODELS.backbone : BACKBONE_FALLBACK_MODEL;
}

function mergeUsage(parts: (ModelUsage | null | undefined)[]): ModelUsage | null {
  const seen = parts.some((u) => u != null);
  if (!seen) return null;
  const sum = (k: keyof ModelUsage) => parts.reduce((a, u) => a + (u?.[k] ?? 0), 0);
  return {
    prompt_tokens: sum("prompt_tokens"),
    completion_tokens: sum("completion_tokens"),
    total_tokens: sum("total_tokens"),
    cache_read_tokens: sum("cache_read_tokens"),
  };
}

export interface BackboneResult<T> {
  data: T;
  modelId: string;
  /** the serving provider OpenRouter reports — recorded, never pinned (D1's
   *  drift detection lives on this field being persisted by the caller) */
  provider: string | null;
  /** merged across every attempt the ladder made */
  usage: ModelUsage | null;
  /** how many calls the ladder made (1 = kimi first try) */
  attempts: number;
}

/** Test seam — the production default is chatJson; tests inject failures. */
type ChatJsonFn = typeof chatJson;

export async function chatJsonBackbone<T>(
  opts: Omit<Parameters<ChatJsonFn>[0], "model"> & { model?: string },
  callFn?: ChatJsonFn,
): Promise<BackboneResult<T>> {
  const call = callFn ?? chatJson;
  const primary = opts.model ?? MODELS.backbone;
  const burned: (ModelUsage | null)[] = [];
  const errors: string[] = [];
  for (let attempt = 1; ; attempt++) {
    const model = attempt <= BACKBONE_KIMI_ATTEMPTS ? primary : BACKBONE_FALLBACK_MODEL;
    try {
      const raw = await call({ ...opts, model });
      return {
        data: raw.data as T,
        modelId: raw.modelId,
        provider: raw.provider ?? null,
        usage: mergeUsage([...burned, raw.usage]),
        attempts: attempt,
      };
    } catch (e) {
      burned.push((e as Error & { usage?: ModelUsage | null }).usage ?? null);
      errors.push(`attempt ${attempt} (${model}): ${(e as Error).message.slice(0, 200)}`);
      if (attempt >= BACKBONE_KIMI_ATTEMPTS + 1) {
        const err = new Error(
          `backbone ladder exhausted — ${errors.join(" | ")}`,
        ) as Error & { usage?: ModelUsage | null };
        err.usage = mergeUsage(burned);
        throw err;
      }
      // otherwise: next attempt — kimi again (a fresh provider roll), then qwen
    }
  }
}
