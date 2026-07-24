/**
 * OpenRouter client — the single router for ALL models (SOW §5.2).
 * Every call returns the actual model_id used, which MUST be stamped on
 * every evidence row (silent-drift forensics).
 *
 * Model IDs are env-configurable with v0 defaults — VERIFY the defaults
 * against the live OpenRouter model list before production traffic; the
 * eval suite (Eval-Suite-Design v0.2) is what earns each assignment.
 */

export const MODELS = {
  injectionScreen: process.env.MODEL_INJECTION_SCREEN ?? "google/gemini-2.5-flash-lite",
  triage: process.env.MODEL_TRIAGE ?? "google/gemini-2.5-flash-lite",
  extractionBulk: process.env.MODEL_EXTRACTION_BULK ?? "deepseek/deepseek-chat-v3.1",
  backbone: process.env.MODEL_BACKBONE ?? "moonshotai/kimi-k2",
} as const;

interface ChatJsonOptions {
  model: string;
  system: string;
  user: string;
  jsonSchema: { name: string; schema: Record<string, unknown> };
  temperature?: number;
}

export async function chatJson<T>(opts: ChatJsonOptions): Promise<{ data: T; modelId: string }> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OPENROUTER_API_KEY not configured");

  const body: Record<string, unknown> = {
    model: opts.model,
    temperature: opts.temperature ?? 0,
    messages: [
      { role: "system", content: opts.system },
      { role: "user", content: opts.user },
    ],
    response_format: {
      type: "json_schema",
      json_schema: { name: opts.jsonSchema.name, strict: true, schema: opts.jsonSchema.schema },
    },
  };

  let res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      "http-referer": "https://navore-ai.vercel.app",
      "x-title": "Navore AI cold-path worker",
    },
    body: JSON.stringify(body),
  });

  // Some models don't support strict json_schema — fall back to json_object
  if (res.status === 400) {
    body.response_format = { type: "json_object" };
    res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "http-referer": "https://navore-ai.vercel.app",
        "x-title": "Navore AI cold-path worker",
      },
      body: JSON.stringify(body),
    });
  }

  if (!res.ok) {
    throw new Error(`OpenRouter ${res.status}: ${(await res.text()).slice(0, 500)}`);
  }

  const payload = await res.json();
  const content = payload.choices?.[0]?.message?.content;
  if (!content) throw new Error("OpenRouter returned empty content");

  return {
    data: JSON.parse(content) as T,
    modelId: payload.model ?? opts.model, // actual routed model, for evidence stamping
  };
}
