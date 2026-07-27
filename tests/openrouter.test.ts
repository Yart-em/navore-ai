/**
 * The OpenRouter client — the request we send, and how we read a 400.
 *
 * This file exists because a live chat turn failed with
 *
 *   OpenRouter 400 (not a format issue): … "provider_name":"Novita" …
 *   "message":"model features structured outputs not support"
 *
 * and BOTH halves of that sentence were wrong. It was a format issue, and the
 * request that caused it was fine. `chatJson` had no test at all, which is how
 * a single function on the path of every model call in the product — chat
 * reply, extraction, triage, fixture detection — shipped two defects that only
 * appear against one provider in a routing pool.
 *
 * `fetch` is stubbed rather than called. What is under test is the body we
 * build and the branch we take on a 400; whether OpenRouter is up is not a
 * property of this codebase.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

import { chatJson, MODELS } from "../lib/openrouter";
import { SOF_OCR_A_DEFAULT, SOF_OCR_B_DEFAULT } from "../lib/pipeline/sof";

const SCHEMA = { name: "reply", schema: { type: "object", properties: {} } };

interface Call { url: string; body: Record<string, unknown> }

/**
 * Drive `chatJson` against a scripted sequence of responses.
 *
 * Returns every request body, because the ROUTING DIRECTIVE is a property of
 * the body — a test that only asserted the happy path could not see it.
 */
async function withFetch(
  responses: { status: number; body: string }[],
  run: () => Promise<unknown>,
): Promise<{ calls: Call[]; error: Error | null }> {
  const calls: Call[] = [];
  const real = globalThis.fetch;
  let i = 0;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    const r = responses[Math.min(i++, responses.length - 1)];
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      text: async () => r.body,
      json: async () => JSON.parse(r.body),
    } as unknown as Response;
  }) as unknown as typeof fetch;

  const prevKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "test-key";
  let error: Error | null = null;
  try {
    await run();
  } catch (e) {
    error = e as Error;
  } finally {
    globalThis.fetch = real;
    if (prevKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevKey;
  }
  return { calls, error };
}

const ok = (content: unknown) => ({
  status: 200,
  body: JSON.stringify({
    model: "moonshotai/kimi-k2",
    usage: { total_tokens: 10 },
    choices: [{ message: { content: JSON.stringify(content) } }],
  }),
});

/** The exact payload OpenRouter returned when it routed to Novita. */
const NOVITA_400 = {
  status: 400,
  body: JSON.stringify({
    error: {
      message: "Provider returned error",
      code: 400,
      metadata: {
        raw: '{"code":400, "reason":"INVALID_REQUEST_BODY", "message":"model features structured outputs not support", "metadata":{}}',
        provider_name: "Novita",
        is_byok: false,
      },
    },
  }),
};

test("every structured request pins routing to providers that support it", async () => {
  // THE ROOT CAUSE. A model id on OpenRouter is served by several providers and
  // routing picks one per call; not all implement structured outputs. Without
  // this directive the failure is INTERMITTENT and reads as a broken model,
  // which is the worst shape to debug because a retry often "fixes" it.
  const { calls, error } = await withFetch([ok({ text: "hi" })], () =>
    chatJson({ model: MODELS.backbone, system: "s", user: "u", jsonSchema: SCHEMA }));

  assert.equal(error, null);
  assert.equal(calls.length, 1);
  assert.deepEqual(
    calls[0].body.provider, { require_parameters: true },
    "a json_schema request must not be routable to a provider that cannot serve one",
  );
  // And the thing it is protecting is actually being asked for.
  assert.equal(
    (calls[0].body.response_format as { type: string }).type, "json_schema",
  );
});

test("a provider that phrases 'unsupported format' in its own words still downgrades", async () => {
  // The pattern only knew OUR vocabulary — `response_format`, `json_schema`,
  // "json object". Novita says "model features structured outputs not
  // support", none of which match, so the downgrade never ran and the throw
  // said "not a format issue" about a message whose whole content is that the
  // format is unsupported.
  const { calls, error } = await withFetch([NOVITA_400, ok({ text: "hi" })], () =>
    chatJson({ model: MODELS.backbone, system: "s", user: "u", jsonSchema: SCHEMA }));

  assert.equal(error, null, "the retry must succeed rather than surfacing the 400");
  assert.equal(calls.length, 2, "exactly one downgrade, never a loop");
  assert.deepEqual(
    calls[1].body.response_format, { type: "json_object" },
    "the second attempt drops to the weaker format the provider does support",
  );
});

test("the vocabularies we already knew about still downgrade", async () => {
  // Non-vacuity for the widened pattern: it must not have replaced the
  // original cases, only added to them.
  for (const phrasing of [
    '{"error":{"message":"response_format is not supported"}}',
    '{"error":{"message":"json_schema unsupported for this model"}}',
    '{"error":{"message":"only json object mode is available"}}',
  ]) {
    const { calls, error } = await withFetch(
      [{ status: 400, body: phrasing }, ok({ text: "hi" })],
      () => chatJson({ model: MODELS.backbone, system: "s", user: "u", jsonSchema: SCHEMA }),
    );
    assert.equal(error, null, phrasing);
    assert.equal(calls.length, 2, phrasing);
  }
});

test("a 400 that is NOT about format names the provider instead of denying the cause", async () => {
  // The old message asserted "not a format issue" — a diagnostic that
  // confidently denies the cause is worse than a bare 400. It must also say
  // WHICH provider, because an intermittent 400 that is really one bad member
  // of a routing pool otherwise reads as a broken model or a broken body.
  const badRequest = {
    status: 400,
    body: JSON.stringify({
      error: { message: "context length exceeded", metadata: { provider_name: "Fireworks" } },
    }),
  };
  const { calls, error } = await withFetch([badRequest], () =>
    chatJson({ model: MODELS.backbone, system: "s", user: "u", jsonSchema: SCHEMA }));

  assert.ok(error, "a genuine 400 still throws");
  // `from provider X`, not merely /Fireworks/ — the raw upstream JSON is
  // appended to this message and CONTAINS `"provider_name":"Fireworks"`, so a
  // bare name match passed even with the extraction deleted. The assertion has
  // to name the part this code actually produces.
  assert.match(error!.message, /from provider Fireworks/, "the provider is named by US");
  assert.match(error!.message, /context length exceeded/, "and the upstream text is kept");
  assert.doesNotMatch(
    error!.message, /not a format issue/,
    "it must not assert a cause it has not established",
  );
  assert.equal(calls.length, 1, "and it does not retry a request that was not a format problem");
});

test("the downgrade happens at most once", async () => {
  // A provider that rejects BOTH formats must surface, not loop. The second
  // response is still a 400, and the client must give up rather than retry
  // forever on the hot path of every chat turn.
  const { calls, error } = await withFetch([NOVITA_400, NOVITA_400], () =>
    chatJson({ model: MODELS.backbone, system: "s", user: "u", jsonSchema: SCHEMA }));

  assert.ok(error, "a second failure surfaces");
  assert.equal(calls.length, 2, "two attempts, never three");
});

test("a 404 drops the cheapest parameter first, and the capability filter LAST", async () => {
  /*
   * THE OUTAGE, AND ITS REAL CAUSE.
   *
   * `require_parameters` filters routing to endpoints advertising every
   * parameter in the request. When it 404s, the filter is not wrong — we are
   * over-asking. `moonshotai/kimi-k3` has ONE endpoint and it advertises
   * `temperature: false`; we send `temperature: 0` on every call, so nothing
   * matched. Nothing to do with JSON at all. Measured against the live API:
   *
   *   k3  temperature:0  + require_parameters   404
   *   k3  NO temperature + require_parameters   ok
   *
   * The first fix dropped the FILTER on a 404, which recovered k3 for the
   * wrong reason and gave up a real guarantee: `deepseek-chat-v3.1` is served
   * by eight providers and SambaNova's endpoint reports
   * `structured_outputs: false` — the filter is the only thing keeping a schema
   * request off it. Order is the whole content of this fix.
   */
  const noEndpoints = {
    status: 404,
    body: JSON.stringify({ error: { message: "No endpoints found that can handle the requested parameters.", code: 404 } }),
  };

  // Rung 2 — temperature goes, the FILTER STAYS.
  const tempDropped = await withFetch([noEndpoints, ok({ text: "hi" })], () =>
    chatJson({ model: "moonshotai/kimi-k3", system: "s", user: "u", jsonSchema: SCHEMA }));
  assert.equal(tempDropped.error, null);
  assert.equal(tempDropped.calls.length, 2);
  assert.equal(
    "temperature" in tempDropped.calls[1].body, false,
    "the unsupported hint is what goes first",
  );
  assert.deepEqual(
    tempDropped.calls[1].body.provider, { require_parameters: true },
    "and the capability filter MUST survive it — it is the guarantee, not the hint",
  );
  assert.equal(
    (tempDropped.calls[1].body.response_format as { type: string }).type, "json_schema",
    "the format is not weakened before it has been implicated",
  );

  // Rung 3 — only now does the filter go.
  const filterDropped = await withFetch([noEndpoints, noEndpoints, ok({ text: "hi" })], () =>
    chatJson({ model: "some/model", system: "s", user: "u", jsonSchema: SCHEMA }));
  assert.equal(filterDropped.error, null);
  assert.equal(filterDropped.calls.length, 3);
  assert.equal(filterDropped.calls[2].body.provider, undefined);
  assert.equal((filterDropped.calls[2].body.response_format as { type: string }).type, "json_schema");

  // Rung 4 — the format, last.
  const formatDropped = await withFetch([noEndpoints, noEndpoints, noEndpoints, ok({ text: "hi" })], () =>
    chatJson({ model: "some/model", system: "s", user: "u", jsonSchema: SCHEMA }));
  assert.equal(formatDropped.error, null);
  assert.equal(formatDropped.calls.length, 4, "four rungs, never five");
  assert.deepEqual(formatDropped.calls[3].body.response_format, { type: "json_object" });

  // Exhausted: name the model, say what was tried, do not call it an outage.
  const hopeless = await withFetch([noEndpoints, noEndpoints, noEndpoints, noEndpoints], () =>
    chatJson({ model: "moonshotai/kimi-k2", system: "s", user: "u", jsonSchema: SCHEMA }));
  assert.ok(hopeless.error);
  assert.match(hopeless.error!.message, /moonshotai\/kimi-k2/);
  assert.match(hopeless.error!.message, /dropping temperature, the capability filter and the JSON/);
  assert.match(hopeless.error!.message, /property of the model, not an outage/);
  assert.equal(hopeless.calls.length, 4);
});

test("no model default is a known-incapable id", () => {
  /*
   * The offline half. It cannot ask OpenRouter what a model can do, so it
   * asserts only what is knowable without the network: that no id we ship is
   * one we have already been burned by.
   *
   * The previous version of this test asserted the backbone matched
   * /-\d{4}$|\d+\.\d+/ — "pin a dated snapshot". That was a PROXY, and a bad
   * one in both directions: it would have rejected `moonshotai/kimi-k3`, which
   * is perfectly capable, and accepted any dated id that cannot do structured
   * outputs at all. A guard that answers a different question than the one that
   * failed is the shape this codebase keeps finding; the real check is below,
   * against the live list.
   */
  const KNOWN_INCAPABLE = [
    // Supports neither response_format nor structured_outputs. Was the
    // backbone default, and made every chatJson call impossible.
    "moonshotai/kimi-k2",
    // Same shape, one version behind its capable sibling — an easy mistype
    // when picking a Mistral doc reader.
    "mistralai/mistral-small-3.1-24b-instruct",
  ];
  for (const [role, id] of Object.entries(MODELS)) {
    assert.equal(
      KNOWN_INCAPABLE.includes(id), false,
      `MODELS.${role} = ${id} cannot produce JSON output — see the note on MODELS`,
    );
    assert.match(id, /^[\w.-]+\/[\w.-]+$/, `MODELS.${role} = ${id} is not an OpenRouter id`);
  }
});

test("every model default really supports what we ask of it (live)", async (t) => {
  /*
   * THE CHECK THAT WOULD HAVE CAUGHT IT, and the only one that can.
   *
   * `chatJson`'s single request shape is a JSON schema, so every id in MODELS
   * must support `response_format` AND `structured_outputs`. That is a fact
   * about OpenRouter's catalogue, not about this repo, so it cannot be asserted
   * offline — which is precisely why the wrong backbone survived: the file said
   * "VERIFY against the live OpenRouter model list" and nothing did.
   *
   * Skipped without a key so CI and offline work stay green. That makes it a
   * check, not a gate — run it before changing a model id, which is the moment
   * it matters.
   */
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return t.skip("OPENROUTER_API_KEY not set — capability check skipped");

  const res = await fetch("https://openrouter.ai/api/v1/models", {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(15_000),
  });
  assert.ok(res.ok, `model list unreachable: ${res.status}`);
  const catalogue = (await res.json()) as {
    data: { id: string; supported_parameters?: string[];
            architecture?: { input_modalities?: string[] } }[];
  };
  const find = (id: string) => catalogue.data.find((m) => m.id === id);

  /*
   * PER ENDPOINT, NOT THE MODEL-LEVEL LIST.
   *
   * `supported_parameters` on a model is the UNION across its providers, so it
   * says "somebody can do this", not "the endpoint you get can". That is
   * precisely why the first version of this test passed `moonshotai/kimi-k3`
   * while a live call 404'd: the union claimed `temperature`, and the one real
   * endpoint does not support it. A union flag proves nothing about routing.
   */
  const endpointsOf = async (id: string) => {
    const r2 = await fetch(`https://openrouter.ai/api/v1/models/${id}/endpoints`, {
      headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000),
    });
    const j = (await r2.json()) as { data?: { endpoints?: { provider_name?: string; supported_parameters?: string[] }[] } };
    return j.data?.endpoints ?? [];
  };

  for (const [role, id] of Object.entries(MODELS)) {
    const m = find(id);
    assert.ok(m, `MODELS.${role} = ${id} is not in the OpenRouter catalogue`);
    const sp = m!.supported_parameters ?? [];
    assert.ok(
      sp.includes("structured_outputs"),
      `MODELS.${role} = ${id} has no structured_outputs — every chatJson call sends a schema`,
    );
    assert.ok(sp.includes("response_format"), `MODELS.${role} = ${id} has no response_format`);

    // And at least ONE real endpoint must serve it, or routing has nowhere to
    // go — the union above cannot tell you that.
    const eps = await endpointsOf(id);
    assert.ok(
      eps.some((e) => (e.supported_parameters ?? []).includes("structured_outputs")),
      `MODELS.${role} = ${id}: no ENDPOINT advertises structured_outputs, only the model-level union`,
    );
  }

  // The SoF readers additionally have to SEE. A text-only model here fails at
  // runtime on the first scanned statement of facts, which is the worst place
  // to find out — laytime money is computed off what they read.
  // The DEFAULTS AS SHIPPED, imported rather than restated. Written inline
  // here once, and mutating `lib/pipeline/sof.ts` then changed nothing this
  // test could see — it was checking its own copy.
  const ocr = {
    MODEL_SOF_OCR_A: process.env.MODEL_SOF_OCR_A ?? SOF_OCR_A_DEFAULT,
    MODEL_SOF_OCR_B: process.env.MODEL_SOF_OCR_B ?? SOF_OCR_B_DEFAULT,
  };
  for (const [role, id] of Object.entries(ocr)) {
    const m = find(id);
    assert.ok(m, `${role} = ${id} is not in the OpenRouter catalogue`);
    assert.ok(
      (m!.architecture?.input_modalities ?? []).includes("image"),
      `${role} = ${id} cannot take an image`,
    );
    assert.ok(
      (m!.supported_parameters ?? []).includes("structured_outputs"),
      `${role} = ${id} has no structured_outputs`,
    );
  }

  // And they must be different VENDORS. Two readers exist to disagree; two
  // models from one family agree on the same mistakes, which is corroboration
  // that corroborates nothing.
  const vendor = (id: string) => id.split("/")[0];
  assert.notEqual(
    vendor(ocr.MODEL_SOF_OCR_A), vendor(ocr.MODEL_SOF_OCR_B),
    "the two SoF readers must come from different vendors to be independent",
  );
});

test("the call timeout is not larger than the route that has to survive it", () => {
  /*
   * A client timeout ABOVE the function's `maxDuration` is decorative: Vercel
   * kills the function first, the caller gets a platform 504, and the chat
   * route's degradation path — "reply unavailable, the assembled context and
   * memory state are unaffected" — never runs. That path is the reason a failed
   * generation does not cost the desk its compaction and state work, so losing
   * it is worse than losing the answer.
   *
   * Asserted as a RELATIONSHIP rather than as two numbers, because the failure
   * is that one moved without the other.
   */
  const client = readFileSync(join(ROOT, "lib/openrouter.ts"), "utf8");
  const turn = readFileSync(join(ROOT, "app/api/chat/turn/route.ts"), "utf8");

  const timeoutMs = Number(
    /const CALL_TIMEOUT_MS = ([\d_]+)/.exec(client)?.[1].replace(/_/g, ""),
  );
  const maxDurationS = Number(/export const maxDuration = (\d+)/.exec(turn)?.[1]);

  assert.ok(Number.isFinite(timeoutMs), "CALL_TIMEOUT_MS not found");
  assert.ok(Number.isFinite(maxDurationS), "chat/turn maxDuration not found");
  assert.ok(
    timeoutMs <= maxDurationS * 1000,
    `CALL_TIMEOUT_MS ${timeoutMs}ms exceeds chat/turn maxDuration ${maxDurationS}s — the ` +
    `client timeout can never fire, so a slow model becomes a platform 504 and the turn's ` +
    `degradation path is skipped`,
  );
});
