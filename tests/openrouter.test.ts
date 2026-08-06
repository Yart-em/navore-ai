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
  responses: { status: number; body: string; headers?: Record<string, string>; delayMs?: number }[],
  run: () => Promise<unknown>,
): Promise<{ calls: Call[]; error: Error | null }> {
  const calls: Call[] = [];
  const real = globalThis.fetch;
  let i = 0;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    const r = responses[Math.min(i++, responses.length - 1)];

    /*
     * HONOUR THE ABORT SIGNAL, because the thing most worth asserting about a
     * timeout is that it actually stops the request. A stub that returns
     * instantly regardless makes every deadline look correct — the budget can
     * be wrong by a factor of four and no test can tell.
     */
    if (r.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const sig = init.signal as AbortSignal | undefined;
        const timer = setTimeout(() => { sig?.removeEventListener("abort", onAbort); resolve(); }, r.delayMs);
        function onAbort() {
          clearTimeout(timer);
          reject(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }));
        }
        if (sig?.aborted) onAbort();
        else sig?.addEventListener("abort", onAbort, { once: true });
      });
    }
    /*
     * A REAL BODY IS SINGLE-USE, so this one is too. The stub used to hand back
     * the same string however many times it was asked, which makes a
     * double-read — the exact bug that appears when a response is inspected in
     * one branch and re-read in another — invisible in tests and fatal in
     * production, where the second read yields "".
     */
    let consumed = false;
    const readOnce = () => {
      if (consumed) throw new TypeError("Body has already been consumed.");
      consumed = true;
      return r.body;
    };
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      headers: new Headers(r.headers ?? {}),
      text: async () => readOnce(),
      json: async () => JSON.parse(readOnce()),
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

test("X42.13 call shape: the models array carries the fallback, bounded reasoning rides, and Luna never sees temperature (pre-seeded from the bench)", async () => {
  const { calls, error } = await withFetch([ok({ text: "hi" })], () =>
    chatJson({
      model: "openai/gpt-5.6-luna", system: "s", user: "u", jsonSchema: SCHEMA,
      fallbackModels: ["deepseek/deepseek-v4-flash"], reasoning: { effort: "low" },
    }));
  assert.equal(error, null);
  assert.equal(calls.length, 1, "the pre-seed means NO learning round-trip for Luna's temperature rejection");
  assert.deepEqual(calls[0].body.models, ["openai/gpt-5.6-luna", "deepseek/deepseek-v4-flash"], "the native fallback chain rides the body");
  assert.equal("model" in calls[0].body, false, "`model` is absent when the array rides");
  assert.equal("temperature" in calls[0].body, false, "pre-seeded from Artem's bench: the GPT-5.x family rejects temperature outright");
  assert.deepEqual(calls[0].body.reasoning, { effort: "low" }, "reasoning STAYS, bounded (Artem: bound it, don't disable it)");
  assert.deepEqual(calls[0].body.provider, { require_parameters: true }, "no pin — the capability filter does the pin's old job");
});

test("X42.13: a 404 drops reasoning after temperature and remembers it — the learn-and-omit rule covers the new hint", async () => {
  const noEndpoints = {
    status: 404,
    body: JSON.stringify({ error: { message: "No endpoints found that can handle the requested parameters.", code: 404 } }),
  };
  const { calls, error } = await withFetch([noEndpoints, noEndpoints, ok({ text: "hi" })], () =>
    chatJson({
      model: "probe/rejects-both-hints", system: "s", user: "u", jsonSchema: SCHEMA,
      temperature: 0.2, reasoning: { effort: "medium" },
    }));
  assert.equal(error, null);
  assert.equal(calls.length, 3);
  assert.equal("temperature" in calls[1].body, false, "the optional hint goes first");
  assert.deepEqual(calls[1].body.reasoning, { effort: "medium" }, "reasoning survives the first drop");
  assert.equal("reasoning" in calls[2].body, false, "then reasoning goes — the capability filter stays to the end");
  assert.deepEqual(calls[2].body.provider, { require_parameters: true });
  // and the NEXT call remembers both drops — one round-trip, not three
  const again = await withFetch([ok({ text: "hi" })], () =>
    chatJson({
      model: "probe/rejects-both-hints", system: "s", user: "u", jsonSchema: SCHEMA,
      temperature: 0.2, reasoning: { effort: "medium" },
    }));
  assert.equal(again.error, null);
  assert.equal(again.calls.length, 1);
  assert.equal("temperature" in again.calls[0].body, false);
  assert.equal("reasoning" in again.calls[0].body, false);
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

  /*
   * A DISTINCT MODEL ID PER RUNG, because the client REMEMBERS which parameters
   * a model rejected — that memo is what turns the two-round-trip recovery into
   * one from the second call onward. It is process-global by design, so two
   * tests sharing an id share that memory and the second one skips a rung it
   * meant to exercise. Order-dependent tests pass in isolation and lie in a
   * suite.
   */
  const filterDropped = await withFetch([noEndpoints, noEndpoints, ok({ text: "hi" })], () =>
    chatJson({ model: "probe/rung-three", system: "s", user: "u", jsonSchema: SCHEMA }));
  assert.equal(filterDropped.error, null);
  assert.equal(filterDropped.calls.length, 3);
  assert.equal(filterDropped.calls[2].body.provider, undefined);
  assert.equal((filterDropped.calls[2].body.response_format as { type: string }).type, "json_schema");

  // Rung 4 — the format, last.
  const formatDropped = await withFetch([noEndpoints, noEndpoints, noEndpoints, ok({ text: "hi" })], () =>
    chatJson({ model: "probe/rung-four", system: "s", user: "u", jsonSchema: SCHEMA }));
  assert.equal(formatDropped.error, null);
  assert.equal(formatDropped.calls.length, 4, "four rungs, never five");
  assert.deepEqual(formatDropped.calls[3].body.response_format, { type: "json_object" });

  // Exhausted: name the model, say what was tried, do not call it an outage.
  const hopeless = await withFetch([noEndpoints, noEndpoints, noEndpoints, noEndpoints], () =>
    chatJson({ model: "probe/hopeless", system: "s", user: "u", jsonSchema: SCHEMA }));
  assert.ok(hopeless.error);
  assert.match(hopeless.error!.message, /probe\/hopeless/, "the model is named");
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

  // The GLM lanes live OUTSIDE MODELS (reply.ts / seat.ts hold their own
  // constants) — the catalogue check above never covered them, which is how a
  // bad composer slug could ship green. Same check, same bar.
  const { COPILOT_MODEL } = await import("../lib/chat/reply");
  const seatDefault = process.env.MODEL_SEAT ?? "z-ai/glm-5.2";
  for (const [role, id] of [["COPILOT_MODEL", COPILOT_MODEL], ["SEAT_MODEL", seatDefault]] as const) {
    const m = find(id);
    assert.ok(m, `${role} = ${id} is not in the OpenRouter catalogue`);
    const sp = m!.supported_parameters ?? [];
    assert.ok(sp.includes("structured_outputs"), `${role} = ${id} has no structured_outputs`);
    const eps = await endpointsOf(id);
    assert.ok(
      eps.some((e) => (e.supported_parameters ?? []).includes("structured_outputs")),
      `${role} = ${id}: no ENDPOINT advertises structured_outputs`,
    );
  }

  // THE PINS THEMSELVES (X20.3): a pin is only as good as its members —
  // if every pinned provider drops the model, the "some endpoint serves it"
  // check above stays green while every pinned call 404s. Assert at least
  // one member of each pin serves the pinned model with structured outputs.
  // (X42.13/Artem: the EXTRACTION pin is DELETED — require_parameters covers
  // the schema hazard; only the composer pin remains to check here.)
  const { COMPOSER_PROVIDER_ORDER } = await import("../lib/openrouter");
  const epsForComposer = await endpointsOf(COPILOT_MODEL);
  assert.ok(
    epsForComposer.some((e) =>
      COMPOSER_PROVIDER_ORDER.some((p: string) => (e.provider_name ?? "").toLowerCase().replace(/\s+/g, "-") === p.toLowerCase()) &&
      (e.supported_parameters ?? []).includes("structured_outputs")),
    `COMPOSER_PROVIDER pin (${COMPOSER_PROVIDER_ORDER}) serves no structured-outputs endpoint for ${COPILOT_MODEL} — the pin is wrong, not the model`,
  );
  // the extraction fleet's models (Luna primary + v4-flash fallback) each
  // need at least one structured-outputs endpoint ANYWHERE — routing decides
  // the provider, the capability filter keeps the call servable
  for (const id of [MODELS.extractionBulk, MODELS.extractionFallback]) {
    const eps = await endpointsOf(id);
    assert.ok(
      eps.some((e) => (e.supported_parameters ?? []).includes("structured_outputs")),
      `${id}: no structured-outputs endpoint — the per-message fleet cannot serve a schema call from it`,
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

  // The chat path passes its OWN timeout, because the global default is sized
  // for the 30-60s worker routes. Read what the CHAT route actually sends, not
  // the default it does not use.
  const reply = readFileSync(join(ROOT, "lib/chat/reply.ts"), "utf8");
  const timeoutMs = Number(/REPLY_CALL_TIMEOUT_MS = ([\d_]+)/.exec(reply)?.[1].replace(/_/g, ""));
  const wrapperMs = Number(/REPLY_TIMEOUT_MS = ([\d_]+)/.exec(reply)?.[1].replace(/_/g, ""));
  const maxDurationS = Number(/export const maxDuration = (\d+)/.exec(turn)?.[1]);

  assert.ok(Number.isFinite(timeoutMs), "the chat path timeoutMs not found");
  assert.ok(Number.isFinite(wrapperMs), "REPLY_TIMEOUT_MS not found");
  assert.ok(Number.isFinite(maxDurationS), "chat/turn maxDuration not found");
  // Strictly nested, innermost first: model client < wrapper < platform. Any
  // inversion makes the inner one unreachable and the failure less specific.
  assert.ok(
    timeoutMs < wrapperMs,
    `the model call (${timeoutMs}ms) must abort before its wrapper (${wrapperMs}ms), or the ` +
    `desk gets a generic "reply exceeded" instead of the specific reason`,
  );
  assert.ok(
    wrapperMs < maxDurationS * 1000,
    `REPLY_TIMEOUT_MS ${wrapperMs}ms exceeds chat/turn maxDuration ${maxDurationS}s — the ` +
    `platform kills the function first, so a slow model becomes a 504 and the degradation ` +
    `path is skipped`,
  );
  // And enough is left for the writes AFTER generation: a reply produced and
  // then never persisted is worse than no reply.
  assert.ok(
    maxDurationS * 1000 - wrapperMs >= 15_000,
    `only ${maxDurationS * 1000 - wrapperMs}ms left after the reply budget for appendMessage ` +
    `and recordAssembly`,
  );
});

test("a model that rejected a parameter is not asked again", async () => {
  /*
   * The ladder RECOVERS a call that over-asks; without memory it recovers it
   * EVERY TIME. `moonshotai/kimi-k3` advertises `temperature: false`, so every
   * chat reply paid two HTTP round-trips — measured at ~4.5s for a trivial call,
   * and it is what pushed a real reply past its budget and produced
   * "reply exceeded 25000ms".
   *
   * A model's parameter support does not change between two calls a second
   * apart, so the first 404 is worth remembering.
   */
  const noEndpoints = {
    status: 404,
    body: JSON.stringify({ error: { message: "No endpoints found that can handle the requested parameters.", code: 404 } }),
  };
  const MODEL = "probe/remembers-temperature";

  // First call learns it the expensive way: two round-trips.
  const first = await withFetch([noEndpoints, ok({ text: "hi" })], () =>
    chatJson({ model: MODEL, system: "s", user: "u", jsonSchema: SCHEMA, temperature: 0.3 }));
  assert.equal(first.error, null);
  assert.equal(first.calls.length, 2, "the first call pays for the discovery");
  assert.equal(first.calls[0].body.temperature, 0.3, "and it did ask, the first time");

  // Every call after omits it from the start — ONE round-trip, and the
  // capability filter is still in place because it was never the problem.
  const second = await withFetch([ok({ text: "hi" })], () =>
    chatJson({ model: MODEL, system: "s", user: "u", jsonSchema: SCHEMA, temperature: 0.3 }));
  assert.equal(second.error, null);
  assert.equal(second.calls.length, 1, "the second call must not repeat the discovery");
  assert.equal(
    "temperature" in second.calls[0].body, false,
    "the parameter it already learned is unsupported must not be sent again",
  );
  assert.deepEqual(second.calls[0].body.provider, { require_parameters: true });

  // The memo is PER MODEL. A different id has learned nothing and still asks.
  const other = await withFetch([ok({ text: "hi" })], () =>
    chatJson({ model: "probe/unrelated", system: "s", user: "u", jsonSchema: SCHEMA, temperature: 0.3 }));
  assert.equal(other.calls[0].body.temperature, 0.3, "one model's limit is not another's");
});

test("a reply cut off at the token ceiling is reported as a size limit, not bad JSON", async () => {
  /*
   * The failure this prevents is a MISDIAGNOSIS. Truncated output arrives as
   * 200 OK with content, so the only thing distinguishing it from a model that
   * ignored the schema is `finish_reason` — and if nobody reads it, the error
   * that reaches a human says the JSON was malformed and points at the prompt.
   */
  const truncated = {
    status: 200,
    body: JSON.stringify({
      model: "deepseek/deepseek-v3.2-exp",
      usage: { completion_tokens: 65536 },
      choices: [{
        finish_reason: "length",
        // Valid JSON right up to the cut, exactly as a real truncation looks.
        message: { content: '{"text":"a very long answer that ran out of ro' },
      }],
    }),
  };

  const cut = await withFetch([truncated], () =>
    chatJson({ model: "deepseek/deepseek-v3.2-exp", system: "s", user: "u", jsonSchema: SCHEMA }));

  assert.ok(cut.error, "a truncated answer is still a failed call");
  assert.match(cut.error!.message, /output-token ceiling/, "it names the real cause");
  assert.match(cut.error!.message, /65536/, "and how much was generated");
  assert.match(cut.error!.message, /deepseek\/deepseek-v3\.2-exp/, "and which model hit it");
  assert.doesNotMatch(
    cut.error!.message, /Unexpected end of JSON|Unexpected token/,
    "the raw parse error must NOT be what surfaces — that is the misdiagnosis",
  );

  // The stricter half: truncation throws even when the fragment parses cleanly,
  // because a complete-looking object missing half its facts is the dangerous
  // case — it gets extracted from and believed.
  const parseable = {
    status: 200,
    body: JSON.stringify({
      model: "m/m",
      usage: { completion_tokens: 12 },
      choices: [{ finish_reason: "length", message: { content: '{"text":"short"}' } }],
    }),
  };
  const silent = await withFetch([parseable], () =>
    chatJson({ model: "m/m", system: "s", user: "u", jsonSchema: SCHEMA }));
  assert.ok(silent.error, "valid JSON does not make a truncated generation complete");
  assert.match(silent.error!.message, /truncated/);

  // A cap hit at zero completion tokens must not be reported as "empty content".
  const empty = {
    status: 200,
    body: JSON.stringify({
      model: "m/m", usage: { completion_tokens: 0 },
      choices: [{ finish_reason: "length", message: { content: "" } }],
    }),
  };
  const none = await withFetch([empty], () =>
    chatJson({ model: "m/m", system: "s", user: "u", jsonSchema: SCHEMA }));
  assert.match(none.error!.message, /output-token ceiling/);
  assert.doesNotMatch(none.error!.message, /empty content/, "the ordering of the two guards matters");

  // And a normal stop is untouched — this guard must not reject good replies.
  const fine = await withFetch([{
    status: 200,
    body: JSON.stringify({
      model: "m/m", usage: { completion_tokens: 5 },
      choices: [{ finish_reason: "stop", message: { content: '{"text":"hi"}' } }],
    }),
  }], () => chatJson({ model: "m/m", system: "s", user: "u", jsonSchema: SCHEMA }));
  assert.equal(fine.error, null);
});

test("a transient upstream 429 is retried, honouring the provider's own hint", async () => {
  /*
   * The exact payload OpenRouter returned when Moonshot was briefly saturated.
   * It says "retry shortly" and names one second — and we threw it away, which
   * cost seat inference an entire turn.
   */
  const rateLimited = {
    status: 429,
    headers: { "retry-after": "0" },
    body: JSON.stringify({
      error: {
        message: "Provider returned error", code: 429,
        metadata: { raw: "moonshotai/kimi-k3 is temporarily rate-limited upstream.", retry_after_seconds: 0 },
      },
    }),
  };

  const recovered = await withFetch([rateLimited, rateLimited, ok({ text: "hi" })], () =>
    chatJson({ model: "probe/rate-limited", system: "s", user: "u", jsonSchema: SCHEMA, timeoutMs: 20_000 }));
  assert.equal(recovered.error, null, "two transient 429s must not fail the call");
  assert.equal(recovered.calls.length, 3, "it retried rather than giving up");

  // Bounded: a provider that is genuinely down must not be retried forever.
  const persistent = await withFetch(Array(12).fill(rateLimited), () =>
    chatJson({ model: "probe/always-limited", system: "s", user: "u", jsonSchema: SCHEMA, timeoutMs: 20_000 }));
  assert.ok(persistent.error, "a persistent 429 still fails");
  assert.match(persistent.error!.message, /429/, "and is reported AS a rate limit");
  assert.match(persistent.error!.message, /attempt/, "naming how many attempts were made");
  assert.ok(persistent.calls.length <= 4, `bounded retries, got ${persistent.calls.length}`);

  // The 429 body must survive into the message — it is the only place the
  // provider explains itself, and it is single-use.
  assert.match(persistent.error!.message, /temporarily rate-limited upstream/);
});

test("the whole call, retries included, stays inside ONE budget", async () => {
  /*
   * Each attempt used to get a FRESH timeout, so the 404 ladder's four attempts
   * could run to four times the budget — straight through the reply wrapper and
   * the platform ceiling meant to contain them. A deadline that every attempt
   * and every backoff spends from is the only version of that promise that is
   * actually true.
   */
  const rateLimited = {
    status: 429,
    headers: { "retry-after": "30" },   // longer than the budget below
    body: JSON.stringify({ error: { message: "slow down", code: 429 } }),
  };

  const started = Date.now();
  const r = await withFetch([rateLimited, ok({ text: "hi" })], () =>
    chatJson({ model: "probe/budget", system: "s", user: "u", jsonSchema: SCHEMA, timeoutMs: 2_000 }));

  assert.ok(r.error, "a backoff that cannot fit the budget must not be waited out");
  assert.ok(
    Date.now() - started < 2_000,
    "it must fail fast rather than sleeping past the deadline to reach the same failure",
  );
  assert.match(r.error!.message, /429/, "and still be reported as the rate limit it was");
  assert.equal(r.calls.length, 1, "no second attempt was affordable");
});


test("the 404 ladder's attempts share the budget rather than each getting a fresh one", async () => {
  /*
   * THE FAILURE THIS CATCHES IS INVISIBLE ON THE HAPPY PATH. Every rung of the
   * ladder used to open its own `AbortSignal.timeout(timeoutMs)`, so a call
   * budgeted at 270s could legitimately spend four times that against a slow
   * provider — sailing past the 280s reply wrapper and the 300s platform
   * ceiling, and surfacing as a 504 instead of our own degradation message.
   *
   * The nesting asserted elsewhere in this file is only meaningful if the
   * innermost number bounds the WHOLE call, retries included. That is what this
   * measures: with a 1s budget and 600ms per response, a second attempt cannot
   * complete, so the ladder must stop rather than run all four rungs.
   */
  const slowNoEndpoints = {
    status: 404,
    delayMs: 600,
    body: JSON.stringify({ error: { message: "No endpoints found that can handle the requested parameters.", code: 404 } }),
  };

  const started = Date.now();
  const r = await withFetch(Array(4).fill(slowNoEndpoints), () =>
    chatJson({ model: "probe/slow-ladder", system: "s", user: "u", jsonSchema: SCHEMA, temperature: 0.3, timeoutMs: 1_000 }));
  const elapsed = Date.now() - started;

  assert.ok(r.error, "the call fails — the point is HOW LONG it took to");
  assert.ok(
    elapsed < 1_500,
    `the whole call must stay inside its 1s budget, took ${elapsed}ms — ` +
    "a per-attempt timeout would let the four rungs run to ~2400ms",
  );
  assert.ok(
    r.calls.length <= 2,
    `only what the budget affords should be attempted, got ${r.calls.length} attempts`,
  );
});
