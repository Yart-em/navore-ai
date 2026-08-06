/**
 * OpenRouter client — the single router for ALL models (SOW §5.2).
 * Every call returns the actual model_id used, which MUST be stamped on
 * every evidence row (silent-drift forensics).
 *
 * Review fixes baked in:
 *   - 20s AbortSignal timeout per call (cron maxDuration budget)
 *   - json_object fallback ONLY when the 400 body actually complains about
 *     response_format — other 400s are real errors, not downgrade triggers
 *
 * Model IDs are env-configurable with v0 defaults — VERIFY against the live
 * OpenRouter model list; the eval suite earns each assignment.
 */

import { traceLlmGeneration } from "@/lib/telemetry";
import { llmBudget } from "@/lib/concurrency-budget";

export const MODELS = {
  /*
   * X42.13 (Artem, 2026-08-06, bench-confirmed): gpt-5.6-luna is PRIMARY for
   * the per-message fleet — 4.4s/call vs v4-flash's 31.1s avg (69.5s max) on
   * identical folder circulars, SAME 21 facts, ~equal cost (extraction is
   * input-heavy). At v4-flash's latency the T+60min connect-time digestion
   * budget was aspiration; at Luna's it is arithmetic. v4-flash stays as the
   * fallback (OpenRouter's models array — see chatJson's fallbackModels).
   * Every MODEL_* env var moves its lane back without a deploy.
   */
  injectionScreen: process.env.MODEL_INJECTION_SCREEN ?? "openai/gpt-5.6-luna",
  triage: process.env.MODEL_TRIAGE ?? "openai/gpt-5.6-luna",
  extractionBulk: process.env.MODEL_EXTRACTION_BULK ?? "openai/gpt-5.6-luna",
  /** The per-message fleet's fallback, ridden via the models array. v4-flash
   *  kept per Artem — its spikes (~70s on 2.4k bodies, effort:low) are why
   *  the lane timeout is 75s, not 30s. */
  extractionFallback: process.env.MODEL_EXTRACTION_FALLBACK ?? "deepseek/deepseek-v4-flash",
  /*
   * VERIFY EVERY ID AGAINST THE LIVE MODEL LIST BEFORE CHANGING IT.
   *
   * The note above is not decoration. The default here was `moonshotai/kimi-k2`
   * (undated), which supports NEITHER `response_format` NOR
   * `structured_outputs` — and every call through `chatJson` demands a JSON
   * schema, so chat reply, seat inference and the copilot were pointed at a
   * model physically incapable of the only request shape this client makes. It
   * surfaced as a 400 from whichever provider routing happened to pick, which
   * reads as a provider fault rather than a model one.
   *
   * `tests/openrouter.test.ts` now performs that check against the live list
   * whenever OPENROUTER_API_KEY is present, so the next wrong id fails a test
   * rather than a chat turn.
   *
   * kimi-k3: 1M context, structured outputs, $3.00/$15.00 — roughly 5x k2-0905
   * on input and 6x on output, and this runs on EVERY desk turn plus seat
   * inference. That is a deliberate quality-for-cost trade, not an oversight;
   * `MODEL_BACKBONE` moves it back without a deploy if the bill argues.
   */
  backbone: process.env.MODEL_BACKBONE ?? "moonshotai/kimi-k3",
} as const;

/**
 * How long ONE model call may take, PER CALLER.
 *
 * There is no single right number, because the bound is not ours — Vercel kills
 * the function at the route's `maxDuration` whatever we set, and when it does
 * the caller gets a platform 504 instead of its own degradation. For the chat
 * turn that degradation is what stops a failed generation ALSO costing the desk
 * its compaction and state work, so a timeout above the route's ceiling is
 * worse than no timeout: it guarantees the ugly failure.
 *
 * The routes disagree by an order of magnitude —
 *
 *   app/api/chat/turn       300s   a desk waiting for an answer
 *   app/api/sof/parse        90s
 *   app/api/workers/extract  60s   batch, retried on the next cron
 *   app/api/negotiation/*    30s   live, "deliberately short"
 *
 * — so one global constant was wrong for all of them. It was 20s, which was
 * under every ceiling and cut off working calls; raising it to 300s put it
 * ABOVE four of the five, which silently made it unreachable there.
 *
 * The default below is safe for the tightest realistic caller. A route with
 * more room passes its own.
 */
const DEFAULT_CALL_TIMEOUT_MS = 25_000;

interface ChatJsonOptions {
  model: string;
  system: string;
  user: string;
  jsonSchema: { name: string; schema: Record<string, unknown> };
  temperature?: number;
  /** X12/D1: extra OpenRouter provider preferences, merged OVER the default
   *  `{ require_parameters: true }` — e.g. `{ order: ["Moonshot AI"],
   *  allow_fallbacks: false }` pins the copilot to one upstream so a silent
   *  reroute cannot change planner behavior between identical asks. */
  provider?: Record<string, unknown>;
  /** X42.13: OpenRouter's native fallback chain — `models: [primary, …]`
   *  replaces `model` in the body; the served id comes back in payload.model
   *  and is what we stamp (never the requested id). */
  fallbackModels?: string[];
  /** X42.13/Artem: reasoning STAYS, bounded — `{effort: "low"}` for the
   *  per-message fleet ("it needs to be resolved by reasoning" — bound it,
   *  don't disable it). Models that reject the parameter are learned by the
   *  same 404-drop mechanism as temperature. */
  reasoning?: { effort: "low" | "medium" | "high" };
  /** X11.5: presence opts the call into Langfuse generation tracing
   *  (model/latency/tokens/tenant — never content). Absent = untraced. */
  trace?: { feature: string; tenantId?: string };
  /**
   * Abort after this long. MUST be under the calling route's `maxDuration`,
   * with room for whatever that route does after the call returns — see
   * `DEFAULT_CALL_TIMEOUT_MS`. Omit to take the safe default.
   */
  timeoutMs?: number;
}

/**
 * Parameters a given model turned out not to accept, remembered.
 *
 * The 404 ladder below recovers a call that over-asks, but it recovers it EVERY
 * TIME: `moonshotai/kimi-k3` advertises `temperature: false`, so every chat
 * reply paid two HTTP round-trips — measured at 4.5s for a trivial call, and it
 * is what pushed a real reply past its 25s budget.
 *
 * A model's parameter support does not change between two calls a second apart,
 * so the first 404 is worth remembering. Process-local and unbounded only by
 * the number of distinct model ids, which is six.
 *
 * Deliberately NOT persisted: a wrong entry would outlive the deploy that
 * caused it, and OpenRouter's per-endpoint support genuinely does change
 * between releases. Losing it on restart costs one extra call.
 */
const droppedParams = new Map<string, Set<string>>();

/*
 * Pre-seeded from Artem's 2026-08-06 bench: the GPT-5.x family REJECTS
 * `temperature` outright (with require_parameters the call 404s and
 * OpenRouter reports no endpoint). A measured fact should not cost one
 * production 404 per instance per deploy to re-learn. Everything else still
 * learns at runtime, per the note above.
 */
droppedParams.set("openai/gpt-5.6-luna", new Set(["temperature"]));

function knownUnsupported(model: string, param: string): boolean {
  return droppedParams.get(model)?.has(param) ?? false;
}

function rememberUnsupported(model: string, param: string): void {
  const set = droppedParams.get(model) ?? new Set<string>();
  set.add(param);
  droppedParams.set(model, set);
}

/** Upstream 429s are retried this many times before we give up. */
const MAX_RATE_LIMIT_RETRIES = 3;
/** No single backoff wait exceeds this, however long the provider asks for. */
const MAX_BACKOFF_MS = 8_000;
/** A retry is pointless unless this much of the budget survives the backoff. */
const MIN_ATTEMPT_MS = 1_000;

/**
 * How long to wait before retrying a 429, from what the provider actually told
 * us. OpenRouter passes the upstream hint through in two places and neither is
 * guaranteed, so both are tried before falling back to exponential backoff.
 *
 * `Retry-After` is defined as either seconds or an HTTP-date; we accept both.
 * A hint we cannot parse is not a reason to hammer the endpoint, so anything
 * unrecognised falls through to the backoff rather than to zero.
 */
function retryAfterMs(res: Response, bodyText: string, attempt: number): number {
  const header = res.headers.get("retry-after");
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, MAX_BACKOFF_MS);
    const at = Date.parse(header);
    if (Number.isFinite(at)) return Math.min(Math.max(0, at - Date.now()), MAX_BACKOFF_MS);
  }
  try {
    const hint = JSON.parse(bodyText)?.error?.metadata?.retry_after_seconds;
    if (Number.isFinite(hint) && hint >= 0) return Math.min(hint * 1000, MAX_BACKOFF_MS);
  } catch { /* a non-JSON body is normal for a gateway 429 */ }
  return Math.min(500 * 2 ** attempt, MAX_BACKOFF_MS);
}

/**
 * One HTTP call, retrying transient upstream rate limits.
 *
 * WHY THIS EXISTS. A 429 here is almost never "you are over your quota" — it is
 * the chosen provider being briefly saturated, and OpenRouter says so
 * explicitly: `"kimi-k3 is temporarily rate-limited upstream. Please retry
 * shortly"` with `retry_after_seconds: 1`. Without a retry that one second cost
 * the whole turn: seat inference caught it, swallowed it as "inference failed",
 * and the thread ran on with no seat at all. Every caller in the codebase had
 * the same hole, because nothing above this function retried either.
 *
 * WHY A DEADLINE AND NOT A PER-CALL TIMEOUT. Each attempt used to get a fresh
 * `AbortSignal.timeout(timeoutMs)`, and the 404 ladder above can make four
 * attempts — so a call budgeted at 270s could legitimately run past 1000s and
 * blow through the wrapper and the platform ceiling that are supposed to
 * contain it. The budget is now an ABSOLUTE deadline shared by every attempt
 * and every backoff, so the nesting the timeouts promise
 * (call < wrapper < maxDuration) actually holds no matter which path is taken.
 */
async function postChat(body: Record<string, unknown>, apiKey: string, deadline: number): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("OpenRouter: call budget exhausted before a response arrived");

    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      signal: AbortSignal.timeout(remaining),
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "http-referer": "https://navore-ai.vercel.app",
        "x-title": "Navore AI cold-path worker",
      },
      body: JSON.stringify(body),
    });

    if (res.status !== 429) return res;

    // X42.14(b): the FIRST 429 halves the global budget (AIMD multiplicative
    // back-off) — a saturation signal even when the retry succeeds. The trace
    // the SOW asks for is a back-off, never a stall.
    llmBudget.rateLimited();

    // Read it here rather than returning it: the body is single-use, and a 429
    // we hand back would be read again by the ladder above and come up empty.
    const text = await res.text();
    const waitMs = retryAfterMs(res, text, attempt);

    /*
     * Only wait if BOTH the wait and a response can still fit. Sleeping until
     * the deadline and then issuing a request that is instantly aborted burns
     * the whole budget to reach the same failure, and reports it as a timeout
     * rather than as the rate limit it actually was.
     */
    if (attempt >= MAX_RATE_LIMIT_RETRIES || waitMs + MIN_ATTEMPT_MS > deadline - Date.now()) {
      throw new Error(
        `OpenRouter 429 after ${attempt + 1} attempt(s): ${text.slice(0, 300)}`,
      );
    }
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

/**
 * X20.3: tolerant JSON extraction. A weaker-JSON-mode ladder rung permits
 * markdown decoration, and GLM-class models sometimes fence anyway —
 * "```json {…}" then fails a naive JSON.parse over THREE BACKTICKS, and a
 * generated reply is discarded over decoration. Order: raw parse → one
 * fence wrapper stripped → the outermost BALANCED {…} (string-aware) →
 * throw the honest error. Truncation is caught upstream (finish_reason)
 * and never reaches here.
 */
export function extractJson(content: string): unknown {
  const s = content.trim();
  let firstError: unknown;
  try { return JSON.parse(s); } catch (e) { firstError = e; }
  const fenced = s.match(/^```(?:json|JSON)?\s*\n?([\s\S]*?)\s*```$/);
  if (fenced) {
    try { return JSON.parse(fenced[1]); } catch { /* next rung */ }
  }
  // prose-wrapped JSON: balanced objects, string-aware, tried LAST-FIRST —
  // a model's preamble can carry junk brace pairs (a schema example, "{}"),
  // and the payload is what trails it (bounty: first-parseable won)
  let start = -1, depth = 0, inStr = false, esc = false;
  const candidates: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === "{") { if (depth === 0) start = i; depth++; }
    else if (c === "}") {
      // a stray closer at depth 0 is PROSE ("smile :) } then …"), not
      // structure — ignoring it keeps the real object extractable
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) candidates.push(s.slice(start, i + 1));
      }
    }
  }
  for (let i = candidates.length - 1; i >= 0; i--) {
    try { return JSON.parse(candidates[i]); } catch { /* try the previous one */ }
  }
  // a stray OPENER can swallow the payload into one dead outer candidate
  // ("unbalanced { then {…}"): strip one brace level and try once more
  if (candidates.length > 0) {
    const inner = candidates[candidates.length - 1].slice(1, -1);
    try { return extractJson(inner); } catch { /* the original error stands */ }
  }
  // the ORIGINAL parse error, not a new shape: consumers (and tests) pin its
  // message — tolerance must not become a new failure mode of its own
  throw firstError;
}

export interface ModelUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /** vendor-billed cache reads (deepseek prompt_cache_hit_tokens /
   *  OpenAI cache_read_input_tokens) — the X21.7 affordability metric */
  cache_read_tokens: number;
}

/** Usage shapes differ per provider; the ledger wants four numbers, never the blob. */
export function normalizeUsage(u: unknown): ModelUsage | null {
  if (!u || typeof u !== "object") return null;
  const o = u as Record<string, unknown>;
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
  return {
    prompt_tokens: n(o.prompt_tokens),
    completion_tokens: n(o.completion_tokens),
    total_tokens: n(o.total_tokens) || n(o.prompt_tokens) + n(o.completion_tokens),
    cache_read_tokens:
      n(o.cache_read_input_tokens) + n(o.prompt_cache_hit_tokens) + n(o.cached_tokens) +
      n((o.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens),
  };
}

export async function chatJson<T>(opts: ChatJsonOptions): Promise<{ data: T; modelId: string; provider: string | null; usage: ModelUsage | null }> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OPENROUTER_API_KEY not configured");
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  // X42.14(b): every LLM call in the process passes the shared AIMD budget
  // first (the provider ceiling is the bound, not the invocation count). The
  // queue wait rides the same budget as the call itself; the finally at the
  // end of this function releases the slot on every path.
  const release = await llmBudget.acquire(timeoutMs);
  // ONE budget for the whole call — every retry, every rung of the 404 ladder
  // and every backoff spends from it. See `postChat`.
  const deadline = Date.now() + timeoutMs;
  const startedAt = new Date();
  let actualModel: string | undefined;
  let actualUsage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | undefined;

  const body: Record<string, unknown> = {
    messages: [
      { role: "system", content: opts.system },
      { role: "user", content: opts.user },
    ],
    response_format: {
      type: "json_schema",
      json_schema: { name: opts.jsonSchema.name, strict: true, schema: opts.jsonSchema.schema },
    },
    /*
     * ROUTE ONLY TO PROVIDERS THAT SUPPORT WHAT WE ASKED FOR.
     *
     * A model id on OpenRouter is served by SEVERAL providers, and routing
     * picks one per call. Not all of them implement structured outputs — a
     * live chat turn on `moonshotai/kimi-k2` was routed to Novita and came
     * back `400 INVALID_REQUEST_BODY: model features structured outputs not
     * support`. Nothing about the request was wrong; the same body succeeds on
     * the next provider in the pool.
     *
     * `require_parameters` filters the pool to providers that support every
     * parameter in the request, which is the documented fix for exactly this
     * and is the only one that does not depend on guessing a provider name.
     * Without it the failure is INTERMITTENT and looks like a model problem —
     * the worst shape to debug, because retrying often "fixes" it.
     *
     * Artem, 2026-08-06: NO provider pins for the extraction fleet — "I just
     * let OpenRouter decide what is the best." The pin's job (never route a
     * schema call to a schema-incapable endpoint) is this filter's job, and
     * the filter needs no provider name to do it.
     */
    provider: { require_parameters: true, ...(opts.provider ?? {}) },
  };
  // The fallback chain replaces `model`: OpenRouter tries the array in order.
  if (opts.fallbackModels?.length) body.models = [opts.model, ...opts.fallbackModels];
  else body.model = opts.model;
  // Omitted from the start once we have learned this model rejects it — see
  // `droppedParams`. Sending it anyway costs a guaranteed extra round-trip.
  if (!knownUnsupported(opts.model, "temperature")) {
    body.temperature = opts.temperature ?? 0;
  }
  // X42.13: bounded reasoning (Artem: "bound it, don't disable it") — same
  // learn-and-omit mechanism as temperature for models that reject it.
  if (opts.reasoning && !knownUnsupported(opts.model, "reasoning")) {
    body.reasoning = opts.reasoning;
  }

  try {
    let res = await postChat(body, apiKey, deadline);

    if (res.status === 400) {
      const errText = await res.text();
      /*
       * PROVIDERS PHRASE THIS DIFFERENTLY, and the pattern only knew our own
       * vocabulary. Novita says "model features structured outputs not
       * support" — no `response_format`, no `json_schema`, no "json object" —
       * so the downgrade never ran and the throw below told the operator
       * "not a format issue" about a message whose entire content is that the
       * format is not supported. A diagnostic that confidently denies the
       * cause is worse than a bare 400.
       *
       * Reachable in production even with `require_parameters` above: routing
       * metadata can be stale, and a provider can accept the parameter and
       * then reject the call.
       */
      const formatUnsupported =
        /response_format|json_schema|json object|structured output/i.test(errText);
      if (formatUnsupported) {
        // genuinely unsupported format — downgrade once
        body.response_format = { type: "json_object" };
        res = await postChat(body, apiKey, deadline);
      } else {
        // Name the provider when OpenRouter tells us which one it was: an
        // intermittent 400 that is really one bad provider in the pool is
        // otherwise read as a broken model or a broken request body.
        const provider = /"provider_name"\s*:\s*"([^"]+)"/.exec(errText)?.[1];
        throw new Error(
          `OpenRouter 400${provider ? ` from provider ${provider}` : ""} ` +
          `(not recognised as a response-format problem): ${errText.slice(0, 300)}`,
        );
      }
    }

    /*
     * A 404 HERE IS A CAPABILITY STATEMENT, NOT A MISSING MODEL.
     *
     * With `require_parameters` the pool is filtered to providers supporting
     * every parameter we sent, so "No endpoints found that can handle the
     * requested parameters" means: nothing serving this model can do structured
     * outputs. That is a fact about the MODEL, and OpenRouter's own message
     * does not say which one — an operator reading it goes looking for a
     * routing outage instead of at `supported_parameters`.
     *
     * One retry at the weaker format first, because a model may support
     * `response_format` without `json_schema`. If that is 404 too, the model
     * supports neither and the message says so by name.
     */
    /*
     * A 404 MEANS WE SENT A PARAMETER THIS MODEL DOES NOT TAKE.
     *
     * `require_parameters` filters routing to endpoints advertising EVERY
     * parameter in the request — and it is right to. `deepseek-chat-v3.1` is
     * served by eight providers and SambaNova's endpoint reports
     * `structured_outputs: false`; the filter is the only thing keeping a
     * schema request off it.
     *
     * So a 404 is not the filter being wrong, it is us over-asking. The case
     * that took chat down: `moonshotai/kimi-k3` has ONE endpoint and it
     * advertises `temperature: false`. We send `temperature: 0` on every call,
     * so nothing matched — nothing to do with JSON at all. Measured:
     *
     *   k3  temperature:0  + require_parameters   404
     *   k3  NO temperature + require_parameters   ok
     *
     * The ladder therefore drops what we can most afford to lose FIRST, and
     * keeps the capability filter as long as possible:
     *
     *   1. everything
     *   2. minus `temperature`  — an optional hint; see the note below on why
     *                             losing it costs nothing here
     *   3. minus the filter     — the advertisement really is incomplete
     *   4. `json_object`        — the format itself was the obstacle
     *
     * Dropping the filter BEFORE temperature would have been the wrong order:
     * it trades a guarantee (never route a schema request to SambaNova) for a
     * hint, and the hint is the thing that was actually unsupported.
     *
     * ON DETERMINISM: `temperature: 0` is not lost here, because an endpoint
     * advertising `temperature: false` was never applying it. Sending it bought
     * us nothing but a 404 — the reproducibility we believed the backbone had
     * was already imaginary. Rung 2 makes the request honest about that rather
     * than changing what the model does.
     */
    if (res.status === 404) {
      const errText = await res.text();
      if (/No endpoints found/i.test(errText)) {
        const pinned = opts.provider && (opts.provider as { allow_fallbacks?: boolean }).allow_fallbacks === false;
        // Rung 2 — an unsupported optional hint is the likeliest cause, PINNED
        // CALLS INCLUDED: Moonshot's single k3 endpoint takes no temperature,
        // so a pinned request with temperature:0 404s for a reason that has
        // nothing to do with the pin. Dropping the hint FIRST is what keeps a
        // correct pin alive (production proof: planner dead-on-arrival before
        // this ordering — the fail-loud guard fired before this rung).
        if ("temperature" in body) {
          delete body.temperature;
          rememberUnsupported(opts.model, "temperature");
          res = await postChat(body, apiKey, deadline);
        }

        // Rung 2b — `reasoning` is the next optional hint (X42.13's bounded
        // thinking): thinking-model endpoints can reject it, and the same
        // learn-and-omit rule applies. Dropped before the capability filter,
        // which is the guarantee, never the hint.
        if (res.status === 404 && "reasoning" in body) {
          delete body.reasoning;
          rememberUnsupported(opts.model, "reasoning");
          res = await postChat(body, apiKey, deadline);
        }

        if (res.status === 404 && pinned) {
          // Pinned: the provider is the POINT — never delete it. The format
          // may still downgrade WITHIN the same provider (the pin governs
          // WHERE, not how strict the JSON mode is).
          body.response_format = { type: "json_object" };
          res = await postChat(body, apiKey, deadline);
          if (!res.ok) {
            throw new Error(
              `OpenRouter ${res.status} with a provider-pinned request (${JSON.stringify(opts.provider)}): ` +
              `the pin is wrong, the endpoint is gone, or the provider cannot serve this call even without ` +
              `temperature and with the weaker JSON mode. Refusing to unpin and misroute silently — fix the ` +
              `pin (EXTRACTION_PROVIDER_ORDER / COMPOSER_PROVIDER_ORDER / COPILOT_PROVIDER_ORDER, whichever this lane reads) or unset it: ${(await res.text()).slice(0, 200)}`,
            );
          }
        } else if (res.status === 404) {
          // Rung 3 (unpinned) — the endpoint's advertisement is genuinely incomplete.
          delete body.provider;
          res = await postChat(body, apiKey, deadline);
        }

        // Rung 4 (unpinned) — the format.
        if (!pinned && (res.status === 404 || res.status === 400)) {
          body.response_format = { type: "json_object" };
          res = await postChat(body, apiKey, deadline);
        }

        if (!res.ok) {
          if (pinned) {
            // a pinned call can land here when the retry after the temperature
            // drop came back non-404 (e.g. 400) — the unpinned diagnosis below
            // would claim drops that never happened and never names the pin
            throw new Error(
              `OpenRouter ${res.status} with a provider-pinned request (${JSON.stringify(opts.provider)}): ` +
              `only the temperature hint was dropped before this — the pin stayed, the JSON mode stayed. ` +
              `The pinned provider is rejecting the call itself: ${(await res.text()).slice(0, 200)}`,
            );
          }
          throw new Error(
            `OpenRouter ${res.status}: no provider serves "${opts.model}" with the request this ` +
            `call makes, even after dropping ${["temperature", ...(opts.reasoning ? ["reasoning"] : []), "the capability filter and the JSON schema"].join(", ")}. ` +
            `That is a property of the model, not an outage — check its endpoints for ` +
            `response_format/structured_outputs and set the matching MODEL_* env var.`,
          );
        }
      } else {
        throw new Error(`OpenRouter 404: ${errText.slice(0, 500)}`);
      }
    }

    if (!res.ok) {
      throw new Error(`OpenRouter ${res.status}: ${(await res.text()).slice(0, 500)}`);
    }

    const payload = await res.json();
    // Hoisted BEFORE the content checks: the actual (possibly rerouted) model
    // id and the billed usage must reach the ERROR trace too — a rerouted
    // model returning garbage is otherwise blamed on the requested model,
    // and billed tokens on failed calls vanish from the cost view.
    const modelId = payload.model ?? opts.model;
    actualModel = modelId;
    actualUsage = payload.usage;
    const choice = payload.choices?.[0];
    const content = choice?.message?.content;

    /*
     * TRUNCATION IS NOT A PARSE FAILURE, and it must not be reported as one.
     *
     * We deliberately send no `max_tokens`, so the ceiling is whatever the
     * chosen provider defaults to — and providers differ by two orders of
     * magnitude on the same model (deepseek-v3.2-exp: 65,536 on Novita,
     * 163,840 on SiliconFlow). When generation hits that ceiling the response
     * is still 200 OK, still has `content`, and that content is a JSON
     * document cut off mid-token. `JSON.parse` then throws "Unexpected end of
     * JSON input", which reads as "the model ignored the schema and returned
     * prose" — the one diagnosis that sends you to fix the prompt, when the
     * answer was simply longer than the room it was given.
     *
     * Checked BEFORE the empty-content guard, because a cap hit at zero
     * completion tokens produces empty content too and "returned empty
     * content" is just as wrong an explanation.
     *
     * Length truncation THROWS even when the fragment happens to parse: a
     * structured-output guarantee covers the shape of a COMPLETE generation.
     * Half a document that is coincidentally valid JSON is missing facts, and
     * silently extracting from it is worse than failing loudly.
     */
    const finish = choice?.finish_reason ?? choice?.native_finish_reason;
    if (finish === "length") {
      throw new Error(
        `OpenRouter: "${modelId}" hit its output-token ceiling mid-answer ` +
        `(finish_reason=length, ${payload.usage?.completion_tokens ?? "?"} completion tokens). ` +
        "The reply is truncated, not malformed — this is a size limit, not a schema failure. " +
        "Send less input, or route to a provider with a higher completion cap.",
      );
    }
    if (!content) throw new Error("OpenRouter returned empty content");

    // Parse BEFORE the success trace: a non-JSON content is a failed call,
    // and tracing success-then-error would record ONE call twice (a 100%
    // parse failure reading as 50% in the cost view). X20.3: extraction is
    // tolerant — markdown fences and wrapping prose are stripped first (a
    // reply must never be discarded over three backticks).
    const data = extractJson(content) as T;
    // AIMD additive ramp: a completed call earns the budget a slot back over time.
    llmBudget.success();
    if (opts.trace) {
      void traceLlmGeneration({
        feature: opts.trace.feature, model: modelId, startedAt,
        latencyMs: Date.now() - startedAt.getTime(),
        usage: payload.usage, tenantId: opts.trace.tenantId,
      });
    }
    return { data, modelId, provider: typeof payload.provider === "string" ? payload.provider : null, usage: normalizeUsage(payload.usage) };
  } catch (e) {
    if (opts.trace) {
      void traceLlmGeneration({
        feature: opts.trace.feature, model: actualModel ?? opts.model, startedAt,
        latencyMs: Date.now() - startedAt.getTime(), tenantId: opts.trace.tenantId,
        usage: actualUsage, error: (e as Error).message,
      });
    }
    // the tokens a failed call BURNED ride the error — the task ledger
    // understates by exactly this much when it only counts survivors (X21.7)
    (e as Error & { usage?: ModelUsage | null }).usage = normalizeUsage(actualUsage);
    throw e;
  } finally {
    release();
  }
}

/**
 * COMPOSER pin (X20.3, live-verified 2026-07-29): z-ai/glm-5.2 has 33
 * endpoints and SEVEN lack structured_outputs (Novita, AkashML, Sail
 * Research, DigitalOcean, SiliconFlow, AtlasCloud, Z.AI first-party) — the
 * kimi-k2 lesson on the composer path. Unpinned routing lands the fenced-
 * JSON weaker-mode ladder on those; the pin keeps the composer on big-cap
 * schema-capable upstreams. Env override: comma-separated provider slugs.
 */
export const COMPOSER_PROVIDER_ORDER: string[] = (process.env.COMPOSER_PROVIDER_ORDER ?? "fireworks,alibaba,deepinfra,together")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

export const COMPOSER_PROVIDER: Record<string, unknown> = {
  order: COMPOSER_PROVIDER_ORDER,
  allow_fallbacks: false,
};
