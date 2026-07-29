/**
 * X11.5 — server-side telemetry. Zero-dependency by design: both sinks have
 * public HTTP ingestion APIs, and a hand-rolled poster is (a) testable
 * offline, (b) incapable of breaking the build or the hot path, (c) honest
 * about exactly what leaves the process. The official SDKs add breadcrumbs
 * and tracing this codebase does not yet use; swapping this file for them
 * later is a one-import change at each call site.
 *
 * Hard rules (the acceptance criteria, made structural):
 *  - NEVER THROWS. Telemetry failure must not take down a route, a worker,
 *    or an error path that was already handling a failure. Every public
 *    function swallows and logs.
 *  - NO CONTENT. Sentry gets the exception type + a truncated message, the
 *    commit sha, the route, and the tenant UUID — never request bodies,
 *    never message text. Langfuse gets model/latency/token-counts/feature —
 *    never prompts or completions.
 *  - Key-gated: no SENTRY_DSN / no LANGFUSE_* → complete no-op, not even a
 *    log line (dev stays quiet).
 */

// ──────────────────────────── Sentry ────────────────────────────

export interface SentryContext {
  route?: string;      // e.g. "workers/extract"
  tenantId?: string;   // uuid only — never a name
  extra?: Record<string, string | number | boolean>;
}

export interface ParsedDsn {
  publicKey: string;
  host: string;
  projectId: string;
}

/** `https://<key>@<host>[:port]/<project>` → parts. Null on anything unexpected. */
export function parseSentryDsn(dsn: string): ParsedDsn | null {
  const m = /^https:\/\/([0-9a-f]+)@([0-9A-Za-z.-]+(?::\d+)?)\/(\d+)$/.exec(dsn.trim());
  return m ? { publicKey: m[1], host: m[2], projectId: m[3] } : null;
}

const release = (): string => process.env.VERCEL_GIT_COMMIT_SHA ?? "dev";
const eventId = (): string => crypto.randomUUID().replace(/-/g, "");

/** Pure envelope builder — the unit-testable half. */
export function buildSentryEnvelope(
  dsn: ParsedDsn,
  err: unknown,
  ctx: SentryContext,
): { url: string; headers: Record<string, string>; body: string } {
  const id = eventId();
  const isErr = err instanceof Error;
  const event = {
    event_id: id,
    platform: "node",
    level: "error",
    release: release(),
    environment: process.env.VERCEL_ENV ?? "development",
    timestamp: new Date().toISOString(),
    tags: {
      ...(ctx.route ? { route: ctx.route } : {}),
      ...(ctx.tenantId ? { tenant_id: ctx.tenantId } : {}),
    },
    exception: {
      values: [{
        type: isErr ? err.name : "NonErrorThrow",
        // 300 chars: enough to diagnose, too short to carry a message body
        value: (isErr ? err.message : String(err)).slice(0, 300),
      }],
    },
    ...(ctx.extra ? { extra: ctx.extra } : {}),
  };
  return {
    url: `https://${dsn.host}/api/${dsn.projectId}/envelope/`,
    headers: {
      "content-type": "application/x-sentry-envelope",
      "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${dsn.publicKey}, sentry_client=navore-server/1.0`,
    },
    body: [
      JSON.stringify({ event_id: id, sent_at: new Date().toISOString() }),
      JSON.stringify({ type: "event" }),
      JSON.stringify(event),
    ].join("\n"),
  };
}

/** Fire-and-forget exception capture. Await it in workers (cron latency is
 *  free); routes may `.catch(() => {})` it — it never rejects anyway. */
export async function captureException(err: unknown, ctx: SentryContext = {}): Promise<void> {
  try {
    const raw = process.env.SENTRY_DSN;
    if (!raw) return;
    const dsn = parseSentryDsn(raw);
    if (!dsn) {
      // "absent" is silent by design; "present but malformed" is a
      // misconfiguration and must say so, once per occurrence, in the log.
      console.error(`[telemetry] SENTRY_DSN is set but unparseable — exception capture is OFF`);
      return;
    }
    const { url, headers, body } = buildSentryEnvelope(dsn, err, ctx);
    const res = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(3_000) });
    if (!res.ok) console.error(`[telemetry] sentry ${res.status}: ${(await res.text()).slice(0, 120)}`);
  } catch (e) {
    console.error(`[telemetry] sentry post failed: ${(e as Error).message}`);
  }
}

// ──────────────────────────── Langfuse ────────────────────────────

export interface LlmTrace {
  /** what the call was for: "extraction" | "fixture-detection" | "copilot"… */
  feature: string;
  model: string;          // the ACTUAL model id returned, never the requested one
  startedAt: Date;
  latencyMs: number;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cache_read_input_tokens?: number; prompt_cache_hit_tokens?: number; cached_tokens?: number };
  tenantId?: string;      // uuid only — this is the COGS-per-desk join key
  error?: string;         // truncated; presence marks the trace LEVEL=ERROR
}

/** Pure payload builder — the unit-testable half. */
export function buildLangfuseBatch(t: LlmTrace): { url: string; headers: Record<string, string>; body: string } | null {
  const pk = process.env.LANGFUSE_PUBLIC_KEY;
  const sk = process.env.LANGFUSE_SECRET_KEY;
  if (!pk || !sk) return null;
  // `||` not `??`: an empty-string host is unset, not configured. Strip ALL
  // trailing slashes — "//" would land a double-slash path on the API.
  const host = (process.env.LANGFUSE_HOST || "https://cloud.langfuse.com").replace(/\/+$/, "");
  const id = crypto.randomUUID();
  // btoa with a Buffer fallback: this module is imported by chat-adjacent
  // code paths; if one ever lands on the edge runtime, Buffer is gone.
  const creds = `${pk}:${sk}`;
  const basic = typeof Buffer !== "undefined" ? Buffer.from(creds).toString("base64") : btoa(creds);
  return {
    url: `${host}/api/public/ingestion`,
    headers: {
      "content-type": "application/json",
      authorization: `Basic ${basic}`,
    },
    body: JSON.stringify({
      batch: [{
        id,
        type: "generation-create",
        timestamp: new Date().toISOString(),
        body: {
          id,
          name: t.feature,
          model: t.model,
          startTime: t.startedAt.toISOString(),
          endTime: new Date(t.startedAt.getTime() + t.latencyMs).toISOString(),
          // deliberately NOT a completionCreate with input/output — content
          // never leaves the process; metadata and cost signals only
          ...(t.usage ? {
            usage: {
              // EXCLUSIVE buckets (Langfuse's contract): cache reads are a
              // SUBSET of prompt_tokens, so inclusive input + cache bucket
              // double-counts cost — input is the uncached remainder
              input: Math.max(0, (t.usage.prompt_tokens ?? 0) - cacheRead(t.usage)),
              output: t.usage.completion_tokens ?? null,
              total: t.usage.total_tokens ?? null,
              unit: "TOKENS",
            },
            // X21.7: the affordability metric — cache-hit rate per call is an
            // ops metric (what makes 100k × rework loops fit the 300k budget)
            usageDetails: {
              input_cache_read: cacheRead(t.usage),
            },
          } : {}),
          metadata: {
            ...(t.tenantId ? { tenant_id: t.tenantId } : {}),
            feature: t.feature,
            release: release(),
          },
          ...(t.error ? { level: "ERROR", statusMessage: t.error.slice(0, 300) } : {}),
        },
      }],
    }),
  };
}

/** Fire-and-forget LLM generation trace (X11.5: model, latency, token cost
 *  per tenant — the COGS-per-desk view the pricing model needs). */
/** All cache-read shapes (deepseek prompt_cache_hit_tokens, OpenAI
 *  cache_read_input_tokens, Anthropic cached_tokens + the nested
 *  prompt_tokens_details variant) folded to one number. */
function cacheRead(u: LlmTrace["usage"]): number {
  if (!u) return 0;
  const nested = (u as { prompt_tokens_details?: { cached_tokens?: number } }).prompt_tokens_details?.cached_tokens ?? 0;
  return (u.cache_read_input_tokens ?? 0) + (u.prompt_cache_hit_tokens ?? 0) + (u.cached_tokens ?? 0) + nested;
}

export async function traceLlmGeneration(t: LlmTrace): Promise<void> {
  try {
    const built = buildLangfuseBatch(t);
    if (!built) return;
    const res = await fetch(built.url, { method: "POST", headers: built.headers, body: built.body, signal: AbortSignal.timeout(3_000) });
    if (!res.ok) console.error(`[telemetry] langfuse ${res.status}: ${(await res.text()).slice(0, 120)}`);
  } catch (e) {
    console.error(`[telemetry] langfuse post failed: ${(e as Error).message}`);
  }
}
