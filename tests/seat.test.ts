import test from "node:test";
import assert from "node:assert/strict";
import { inferSeat, SEAT_MIN_TURNS, SEAT_MIN_CONFIDENCE, MAX_PARTY_CHARS } from "../lib/chat/seat";
import type { ChatMessage } from "../lib/chat/types";

/*
 * `acting_for` decides whether a rate is good news or bad news. The module's
 * own docstring puts it plainly — a wrong seat inverts verdict, breakeven and
 * negotiation direction — and it had NO tests at all, so every rule below was
 * asserted only by a comment.
 *
 * These stub at the fetch layer rather than mocking `chatJson`, so the real
 * client, the real schema and the real parse all run. What varies is only what
 * the model is imagined to have said.
 */

const turn = (i: number, role: ChatMessage["role"], content: string): ChatMessage => ({
  id: `m${i}`, thread_id: "t", role, content, outcome_ids: [],
  created_at: new Date(Date.UTC(2026, 6, 27, 10, i)).toISOString(),
});

const TURNS: ChatMessage[] = [
  turn(1, "user", "I'm a broker."),
  turn(2, "assistant", "Noted."),
  turn(3, "user", "any tonnage Mersin to Mombasa, 30k grains?"),
];

type SeatSay = {
  acting_for: string; broker_for: string | null;
  confidence: number; evidence: string | null; desk_is_broker: boolean;
};

/** Run `inferSeat` against a model that says exactly this. */
async function whenModelSays(
  say: SeatSay | { httpStatus: number },
  turns: ChatMessage[] = TURNS,
): Promise<Awaited<ReturnType<typeof inferSeat>> & { callCount: number }> {
  const real = globalThis.fetch;
  let callCount = 0;
  globalThis.fetch = (async (url: unknown) => {
    if (!String(url).includes("openrouter.ai")) return new Response("ok", { status: 200 });
    callCount++;
    if ("httpStatus" in say) return new Response("upstream exploded", { status: say.httpStatus });
    return new Response(JSON.stringify({
      model: "moonshotai/kimi-k3",
      usage: { total_tokens: 10 },
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify(say) } }],
    }), { status: 200 });
  }) as typeof fetch;

  const prev = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "test-key";
  try {
    return { ...(await inferSeat(turns)), callCount };
  } finally {
    globalThis.fetch = real;
    if (prev === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prev;
  }
}

test("a broker who has not named a side gets a declaration, never a recorded guess", async () => {
  /*
   * THE REPORTED BUG. A desk opened with "I'm a broker" and the thread came back
   * seatless. Worse, an earlier reading invented one: it recorded
   * `broker_for_charterer` at 0.85 because the desk had asked for tonnage — but
   * asking for tonnage is what broking a cargo LOOKS like, whichever side you
   * are mandated by. A fabricated mandate is not a small error; it silently
   * flips the direction of every number that follows.
   *
   * So: no seat, and no silence either. The desk is TOLD what we think and
   * given the correction, which is the spec's declare-don't-interrogate rule.
   */
  const r = await whenModelSays({
    acting_for: "broker", broker_for: null,
    confidence: 0.9, evidence: "I'm a broker.", desk_is_broker: true,
  });

  assert.equal(r.acting_for, null, "a broker with no side is not a usable seat");
  assert.equal(r.provenance, null, "and nothing is recorded about it");
  assert.ok(r.ask, "silence is the worse failure — the desk must be told");
  assert.match(r.ask!, /owners/i);
  assert.match(r.ask!, /charterers/i, "both chairs are named, so it can be answered");

  /*
   * DECLARE, DON'T INTERROGATE — and the difference is not cosmetic. Naming the
   * two chairs is not enough on its own: the generic fallback question does that
   * too, so an assertion that stops there cannot tell whether a desk we have
   * READ as a broker got our reading back. It must state what we concluded, so
   * the desk can contradict a wrong conclusion instead of answering a quiz.
   */
  assert.match(r.ask!, /brok/i, "the reading is stated, not withheld behind a question");
  assert.match(r.reason!, /desk reads as broker/, "and the branch is recorded");

  // The reason must not blame the confidence floor: it was cleared by 0.20.
  assert.doesNotMatch(
    r.reason!, /floor/,
    "0.90 cleared the floor — blaming it sends the reader to the wrong place",
  );
  assert.match(r.reason!, /no side was named/, "it names the real cause");
});

test("a broker who names their side gets that seat", async () => {
  const r = await whenModelSays({
    acting_for: "broker", broker_for: "Cargill",
    confidence: 0.95, evidence: "acting for Cargill", desk_is_broker: true,
  });
  assert.equal(r.acting_for, "broker_for_cargill");
  assert.equal(r.provenance?.confirmed_by_user, false, "inferred is never presented as confirmed");
  assert.equal(r.provenance?.source, "model");
  assert.equal(r.provenance?.confidence, 0.95);
});

test("a counterparty name is bounded, and non-Latin names survive", async () => {
  /*
   * Two failures that shared a line. The seat is rendered into a neverDrop
   * header with a 400-token cap, and an unbounded name measured 1,632 tokens on
   * its own — one inference could evict every obligation in the window. But the
   * first bound stripped to [a-z0-9], which turned 中远海运 into the empty string
   * and merged every non-Latin counterparty into ONE seat.
   */
  const long = await whenModelSays({
    acting_for: "broker", broker_for: "A".repeat(400),
    confidence: 0.95, evidence: null, desk_is_broker: true,
  });
  const side = long.acting_for!.slice("broker_for_".length);
  assert.ok(side.length <= MAX_PARTY_CHARS, `party bounded, got ${side.length}`);

  const cjk = await whenModelSays({
    acting_for: "broker", broker_for: "中远海运",
    confidence: 0.95, evidence: null, desk_is_broker: true,
  });
  assert.equal(cjk.acting_for, "broker_for_中远海运", "a non-Latin name is a name");

  const greek = await whenModelSays({
    acting_for: "broker", broker_for: "Τσάκος",
    confidence: 0.95, evidence: null, desk_is_broker: true,
  });
  assert.notEqual(greek.acting_for, cjk.acting_for, "distinct names must not collapse into one seat");
});

test("below the confidence floor, nothing is recorded and the reason says so", async () => {
  const r = await whenModelSays({
    acting_for: "charterer", broker_for: null,
    confidence: SEAT_MIN_CONFIDENCE - 0.1, evidence: "asked for tonnage", desk_is_broker: false,
  });
  assert.equal(r.acting_for, null);
  assert.match(r.reason!, /floor/, "here the floor IS the cause, and is named");
  assert.match(r.reason!, /charterer/, "and so is what was read");
  assert.ok(r.ask, "an unresolved seat always asks");
});

test("'unknown' is honoured rather than coerced into a seat", async () => {
  const r = await whenModelSays({
    acting_for: "unknown", broker_for: null,
    confidence: 0.99, evidence: null, desk_is_broker: false,
  });
  assert.equal(r.acting_for, null, "high confidence in 'unknown' is still not a seat");
  assert.ok(r.ask);
});

test("a failed inference does not fail the turn, and does not go quiet", async () => {
  const r = await whenModelSays({ httpStatus: 500 });
  assert.equal(r.acting_for, null);
  assert.match(r.reason!, /inference failed/);
  assert.ok(r.ask, "a broken call must still leave the desk a way to state the seat");
});

test("a thread too short to read is not sent to the model at all", async () => {
  const r = await whenModelSays(
    { acting_for: "owner", broker_for: null, confidence: 1, evidence: null, desk_is_broker: false },
    [turn(1, "user", "hi")],
  );
  assert.ok(SEAT_MIN_TURNS > 1);
  assert.equal(r.callCount, 0, "no seat is worth an LLM call on a one-line thread");
  assert.equal(r.acting_for, null);
  assert.match(r.reason!, /fewer than/);
});

test("the plain seats pass through unchanged", async () => {
  for (const seat of ["charterer", "owner", "operator"] as const) {
    const r = await whenModelSays({
      acting_for: seat, broker_for: null,
      confidence: 0.95, evidence: "e", desk_is_broker: false,
    });
    assert.equal(r.acting_for, seat);
  }
});
