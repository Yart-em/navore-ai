import { test } from "node:test";
import assert from "node:assert/strict";
import { chatJson } from "../lib/openrouter";

/**
 * The 404 ladder with a provider pin (production incident 2026-07-27):
 * Moonshot's single k3 endpoint rejects temperature, so a PINNED planner
 * call with temperature:0 404s — the fail-loud guard fired BEFORE the
 * temperature rung and the planner was dead on arrival. The ladder now
 * drops temperature first for pinned calls too, never deletes the pin, and
 * throws only after the pinned provider has failed without the hint AND
 * with the weaker JSON mode.
 */

const noEndpoints = () => new Response(JSON.stringify({ error: { message: "No endpoints found for moonshotai/kimi-k3.", code: 404 } }), { status: 404 });
const okPayload = () => new Response(JSON.stringify({
  model: "moonshotai/kimi-k3",
  choices: [{ message: { content: "{\"ok\":true}" } }],
}), { status: 200 });

const schema = { name: "t", schema: { type: "object" } };
const PIN = { order: ["moonshotai"], allow_fallbacks: false };

function stubFetch(responses: Response[]) {
  const bodies: Record<string, unknown>[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_input: unknown, init?: { body?: string }) => {
    if (init?.body) bodies.push(JSON.parse(init.body));
    return responses.shift() ?? okPayload();
  }) as typeof fetch;
  return { bodies, restore: () => { globalThis.fetch = real; } };
}

test("pinned: 404 → temperature dropped (pin KEPT) → success", async () => {
  process.env.OPENROUTER_API_KEY = "test";
  const { bodies, restore } = stubFetch([noEndpoints(), okPayload()]);
  try {
    const r = await chatJson({ model: "moonshotai/kimi-k3", provider: PIN, system: "s", user: "u", jsonSchema: schema });
    assert.deepEqual(r.data, { ok: true });
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1].temperature, undefined, "temperature dropped");
    assert.deepEqual(bodies[1].provider, { require_parameters: true, order: ["moonshotai"], allow_fallbacks: false }, "the pin rides the retry");
  } finally { restore(); }
});

test("pinned: persistent 404 throws AFTER temperature+format rungs, naming the pin — never unpins", async () => {
  process.env.OPENROUTER_API_KEY = "test";
  const { bodies, restore } = stubFetch([noEndpoints(), noEndpoints(), noEndpoints(), noEndpoints()]);
  try {
    await assert.rejects(
      // a distinct slug: the droppedParams cache is process-local and the
      // first test already taught it about kimi-k3's temperature
      chatJson({ model: "moonshotai/kimi-k3-pincheck", provider: PIN, system: "s", user: "u", jsonSchema: schema }),
      /provider-pinned request/,
    );
    // temperature dropped (2), format downgraded within the SAME provider (3) — no unpin anywhere
    assert.equal(bodies.length, 3);
    for (const b of bodies.slice(1)) {
      const p = b.provider as { allow_fallbacks?: boolean } | undefined;
      assert.equal(p?.allow_fallbacks, false, "the pin is never deleted");
    }
    assert.deepEqual((bodies[2].response_format as { type: string }).type, "json_object");
  } finally { restore(); }
});

test("unpinned: the classic ladder still climbs (temperature → provider → format)", async () => {
  process.env.OPENROUTER_API_KEY = "test";
  const { bodies, restore } = stubFetch([noEndpoints(), noEndpoints(), okPayload()]);
  try {
    const r = await chatJson({ model: "moonshotai/kimi-k3", system: "s", user: "u", jsonSchema: schema });
    assert.deepEqual(r.data, { ok: true });
    assert.equal(bodies.length, 3);
    assert.equal(bodies[1].temperature, undefined);
    assert.equal(bodies[2].provider, undefined, "unpinned path still drops the capability filter as rung 3");
  } finally { restore(); }
});
