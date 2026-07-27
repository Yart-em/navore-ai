import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseSentryDsn, buildSentryEnvelope, captureException,
  buildLangfuseBatch, traceLlmGeneration,
} from "../lib/telemetry";

/**
 * X11.5 telemetry. The builders are pure and carry the contract; the posters
 * are tested through their no-key no-op (the "dev stays silent" half) and
 * their never-throws guarantee. Env is mutated per-test and restored — this
 * file runs in its own process under node --test.
 */

const DSN = "https://0123456789abcdef0123456789abcdef@o123.ingest.sentry.io/456";

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  try { fn(); } finally { for (const k of Object.keys(vars)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}

test("parseSentryDsn: real DSN → parts; garbage → null", () => {
  assert.deepEqual(parseSentryDsn(DSN), { publicKey: "0123456789abcdef0123456789abcdef", host: "o123.ingest.sentry.io", projectId: "456" });
  assert.equal(parseSentryDsn("not a dsn"), null);
  assert.equal(parseSentryDsn("https://key@host/notanumber"), null);
  assert.equal(parseSentryDsn(""), null);
});

test("sentry envelope: endpoint, auth, three-line body, tags carry route + tenant id only", () => {
  const built = buildSentryEnvelope(
    parseSentryDsn(DSN)!,
    new Error("something broke"),
    { route: "workers/extract", tenantId: "t-uuid-1" },
  );
  assert.equal(built.url, "https://o123.ingest.sentry.io/api/456/envelope/");
  assert.match(built.headers["x-sentry-auth"], /sentry_key=0123456789abcdef/);
  const [head, item, payload] = built.body.split("\n").map((l) => JSON.parse(l));
  assert.equal(head.event_id, payload.event_id);
  assert.equal(item.type, "event");
  assert.equal(payload.exception.values[0].type, "Error");
  assert.equal(payload.exception.values[0].value, "something broke");
  assert.equal(payload.tags.route, "workers/extract");
  assert.equal(payload.tags.tenant_id, "t-uuid-1");
  // no content fields anywhere — no request, no breadcrumbs, no contexts
  assert.equal(payload.request, undefined);
});

test("sentry message is truncated at 300 chars; non-Error throws get a type", () => {
  const long = buildSentryEnvelope(parseSentryDsn(DSN)!, new Error("x".repeat(500)), {});
  assert.equal(long.body.split("\n").map((l) => JSON.parse(l))[2].exception.values[0].value.length, 300);
  const str = buildSentryEnvelope(parseSentryDsn(DSN)!, "plain failure", {});
  assert.equal(str.body.split("\n").map((l) => JSON.parse(l))[2].exception.values[0].type, "NonErrorThrow");
});

test("captureException is a complete no-op without SENTRY_DSN — and never throws with a bad one", async () => {
  await withEnvAsync({ SENTRY_DSN: undefined }, () => captureException(new Error("x")));
  await withEnvAsync({ SENTRY_DSN: "http://unparseable" }, () => captureException(new Error("x")));
});

test("langfuse batch: no keys → null (dev silent); keys → ingestion shape with usage + metadata, never content", () => {
  withEnv({ LANGFUSE_PUBLIC_KEY: undefined, LANGFUSE_SECRET_KEY: undefined }, () => {
    assert.equal(buildLangfuseBatch({ feature: "extraction", model: "m", startedAt: new Date(), latencyMs: 1 }), null);
  });
  withEnv({ LANGFUSE_PUBLIC_KEY: "pk-test", LANGFUSE_SECRET_KEY: "sk-test", LANGFUSE_HOST: undefined }, () => {
    const t0 = new Date("2026-07-27T12:00:00Z");
    const built = buildLangfuseBatch({
      feature: "extraction", model: "deepseek/deepseek-chat-v3.1", startedAt: t0, latencyMs: 1250,
      usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 }, tenantId: "t-uuid-2",
    })!;
    assert.equal(built.url, "https://cloud.langfuse.com/api/public/ingestion");
    assert.equal(built.headers.authorization, `Basic ${Buffer.from("pk-test:sk-test").toString("base64")}`);
    const gen = JSON.parse(built.body).batch[0];
    assert.equal(gen.type, "generation-create");
    assert.equal(gen.body.name, "extraction");
    assert.equal(gen.body.model, "deepseek/deepseek-chat-v3.1");
    assert.equal(gen.body.startTime, t0.toISOString());
    assert.equal(gen.body.endTime, new Date(t0.getTime() + 1250).toISOString());
    assert.deepEqual(gen.body.usage, { input: 100, output: 40, total: 140, unit: "TOKENS" });
    assert.equal(gen.body.metadata.tenant_id, "t-uuid-2");
    assert.equal(gen.body.input, undefined);   // content never leaves
    assert.equal(gen.body.output, undefined);
    assert.equal(gen.body.level, undefined);   // no error → no ERROR level
  });
});

test("langfuse error trace carries level ERROR + truncated statusMessage", () => {
  withEnv({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk", LANGFUSE_HOST: "https://lf.example.com/" }, () => {
    const built = buildLangfuseBatch({
      feature: "triage", model: "m", startedAt: new Date(), latencyMs: 5, error: "E".repeat(400),
    })!;
    assert.equal(built.url, "https://lf.example.com/api/public/ingestion"); // trailing slash stripped
    const gen = JSON.parse(built.body).batch[0];
    assert.equal(gen.body.level, "ERROR");
    assert.equal(gen.body.statusMessage.length, 300);
  });
});

test("traceLlmGeneration no-ops without keys and never throws", async () => {
  await withEnvAsync({ LANGFUSE_PUBLIC_KEY: undefined, LANGFUSE_SECRET_KEY: undefined }, () =>
    traceLlmGeneration({ feature: "extraction", model: "m", startedAt: new Date(), latencyMs: 1 }));
});

async function withEnvAsync(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  try { await fn(); } finally { for (const k of Object.keys(vars)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}

// ---------- round-2: chatJson error trace carries the ACTUAL model + billed usage ----------

test("chatJson: a rerouted model returning garbage is traced once, as itself, with its usage", async () => {
  const calls: { url: string; body?: string }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
    const url = String(input);
    calls.push({ url, body: init?.body });
    if (url.includes("openrouter.ai")) {
      return new Response(JSON.stringify({
        model: "actual/rerouted-9000",
        usage: { prompt_tokens: 10, completion_tokens: 1290, total_tokens: 1300 },
        choices: [{ message: { content: "NOT VALID JSON {" } }],
      }), { status: 200 });
    }
    return new Response("ok", { status: 200 }); // langfuse
  }) as typeof fetch;
  const saved = { k: process.env.OPENROUTER_API_KEY, p: process.env.LANGFUSE_PUBLIC_KEY, s: process.env.LANGFUSE_SECRET_KEY };
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.LANGFUSE_PUBLIC_KEY = "pk";
  process.env.LANGFUSE_SECRET_KEY = "sk";
  try {
    const { chatJson } = await import("../lib/openrouter");
    await assert.rejects(chatJson({
      model: "requested/model-1", system: "s", user: "u",
      jsonSchema: { name: "t", schema: {} }, trace: { feature: "extraction", tenantId: "t-1" },
    }), /Unexpected token/);
    // exactly ONE generation trace: not the old success+error double
    const traces = calls.filter((c) => c.url.includes("langfuse"));
    assert.equal(traces.length, 1);
    const gen = JSON.parse(traces[0].body!).batch[0];
    assert.equal(gen.body.model, "actual/rerouted-9000"); // the culprit, not the requested model
    assert.equal(gen.body.level, "ERROR");
    assert.deepEqual(gen.body.usage, { input: 10, output: 1290, total: 1300, unit: "TOKENS" }); // billed tokens are not lost
  } finally {
    globalThis.fetch = realFetch;
    if (saved.k === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = saved.k;
    if (saved.p === undefined) delete process.env.LANGFUSE_PUBLIC_KEY; else process.env.LANGFUSE_PUBLIC_KEY = saved.p;
    if (saved.s === undefined) delete process.env.LANGFUSE_SECRET_KEY; else process.env.LANGFUSE_SECRET_KEY = saved.s;
  }
});
