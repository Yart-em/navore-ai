/**
 * The assistant's turn — generation on top of the assembled window (SOW F14/F12).
 *
 * Everything before this is deterministic: compaction, conservation, assembly.
 * This is the one step where a model speaks to the desk, and the whole design
 * question is how to let it speak without letting it invent.
 *
 * THE NUMBERS ARE CHECKED, NOT TRUSTED. The reply comes back schema-forced with
 * every figure it used listed separately, and `verifyNumbers` then walks the
 * prose and requires each number to appear in the context the model was given.
 * A figure that is in the answer but not in the window is FABRICATED — and in a
 * chartering conversation a fabricated rate is indistinguishable from a real one
 * until money moves. The SOW's rule is "the LLM never computes money numbers";
 * this is that rule with an enforcement mechanism instead of a prompt line.
 *
 * Generation is additive and degradable. A model failure returns `null` with a
 * stated reason and the turn still delivers its assembled context — the same
 * bias as the hot path, where an honest partial answer beats a late one.
 */

import { z } from "zod";
import { chatJson, MODELS } from "@/lib/openrouter";

export const REPLY_VERSION = "chat-reply-v1.0";

/** Budget for the reply. Chat is not the hot path, but it is a live surface. */
export const REPLY_TIMEOUT_MS = 25_000;

/**
 * The SOW routes copilot/negotiation/drafting to Claude Sonnet. The slug is left
 * to env rather than hardcoded: an unrecognised OpenRouter slug fails at call
 * time, and defaulting to this repo's known-good backbone degrades to a working
 * answer instead of a broken one. Set MODEL_COPILOT once the slug is confirmed.
 */
export const COPILOT_MODEL = process.env.MODEL_COPILOT ?? MODELS.backbone;

const ReplyResult = z.object({
  reply: z.string(),
  /** Stage-outcome / artifact ids the answer leans on, for the citation chain. */
  cited_ids: z.array(z.string()),
  /**
   * Every figure stated in the prose, with where it came from. The model listing
   * its own numbers is what makes them checkable — prose alone would have to be
   * parsed for intent.
   */
  used_numbers: z.array(z.object({ value: z.string(), from: z.string() })),
  /** Set when the answer asks the desk something rather than asserting. */
  asked: z.string().nullable(),
});

const REPLY_SCHEMA = {
  name: "assistant_reply",
  schema: {
    type: "object",
    properties: {
      reply: { type: "string" },
      cited_ids: { type: "array", items: { type: "string" } },
      used_numbers: {
        type: "array",
        items: {
          type: "object",
          properties: {
            value: { type: "string", description: "The figure exactly as written in the reply" },
            from: { type: "string", description: "Where it came from: an id, or the layer that carried it" },
          },
          required: ["value", "from"],
          additionalProperties: false,
        },
      },
      asked: { type: ["string", "null"] },
    },
    required: ["reply", "cited_ids", "used_numbers", "asked"],
    additionalProperties: false,
  },
};

const INSTRUCTION = [
  "Answer the desk using ONLY what the context above contains.",
  "",
  "- Never state a number that is not already in the context. Not a rate, not a",
  "  distance, not a cost, not a date. If the desk needs one you do not have, say",
  "  which one is missing and what would produce it.",
  "- Never compute. The engine and the deterministic modules produce every figure;",
  "  you assemble and explain them.",
  "- List every figure you state in `used_numbers`, with where it came from.",
  "- Cite the stage outcomes you leaned on in `cited_ids`.",
  "- If an ASK FIRST item is present, ask it before giving directional advice.",
  "- Outbound messages are drafts. Never claim anything has been sent.",
  "- If the context is thin, say so plainly. A short honest answer beats a",
  "  confident one built on gaps.",
].join("\n");

export interface AssistantReply {
  text: string;
  cited_ids: string[];
  asked: string | null;
  model_id: string;
  latency_ms: number;
  reply_version: string;
  /** Figures in the prose that are NOT in the context — fabricated. */
  unverified_numbers: string[];
}

export interface ReplyOutcome {
  reply: AssistantReply | null;
  /** Why there is no reply, when there is none. */
  reason: string | null;
  warnings: string[];
}

/** Numbers as a reader would see them; ids and years are filtered separately. */
const NUM_RE = /(?<![\w.-])(\d[\d,]*(?:\.\d+)?)/g;

const norm = (n: string): string => n.replace(/,/g, "").replace(/\.0+$/, "");

/**
 * Every figure in the reply must already exist in the context.
 *
 * Deliberately compares against the RAW assembled prompt rather than a curated
 * list: the prompt is exactly what the model could see, so anything outside it
 * had no source. Small integers are exempt — "2 candidates", "the 3 options" are
 * counting words, not claims about money, and flagging them would bury the real
 * signal in noise.
 */
export function verifyNumbers(replyText: string, contextPrompt: string): string[] {
  const inContext = new Set<string>();
  for (const m of contextPrompt.matchAll(NUM_RE)) inContext.add(norm(m[1]));

  const unverified: string[] = [];
  for (const m of replyText.matchAll(NUM_RE)) {
    const raw = m[1];
    const n = norm(raw);
    // Counting words, not figures.
    if (!/[.,]/.test(raw) && Number(n) <= 20) continue;
    if (inContext.has(n)) continue;
    if (!unverified.includes(raw)) unverified.push(raw);
  }
  return unverified;
}

/**
 * Generate the assistant's turn.
 *
 * Never throws. The turn's value is the assembled context and the memory state;
 * a missing reply degrades that, it does not invalidate it.
 */
export async function generateReply(contextPrompt: string): Promise<ReplyOutcome> {
  const startedAt = Date.now();
  const warnings: string[] = [];

  try {
    const raw = await withTimeout(
      chatJson<unknown>({
        model: COPILOT_MODEL,
        // The assembled window IS the system context — it already carries the
        // honesty rules, the glossary and the elision declarations.
        system: `${contextPrompt}\n\n---\n${INSTRUCTION}`,
        user: "Reply to the current turn.",
        jsonSchema: REPLY_SCHEMA,
        temperature: 0.3,
      }),
      REPLY_TIMEOUT_MS,
    );
    const parsed = ReplyResult.parse(raw.data);

    const unverified = verifyNumbers(parsed.reply, contextPrompt);
    if (unverified.length > 0) {
      // Surfaced, not swallowed, and not silently stripped either: editing the
      // model's prose to hide a fabricated figure would leave a sentence whose
      // meaning no longer matches its numbers.
      warnings.push(
        `assistant reply states ${unverified.length} figure(s) not present in its context ` +
        `(${unverified.join(", ")}) — treat as unsourced and do not quote them onward`,
      );
    }

    return {
      reply: {
        text: parsed.reply,
        cited_ids: parsed.cited_ids,
        asked: parsed.asked,
        model_id: raw.modelId,
        latency_ms: Date.now() - startedAt,
        reply_version: REPLY_VERSION,
        unverified_numbers: unverified,
      },
      reason: null,
      warnings,
    };
  } catch (e) {
    return {
      reply: null,
      reason: `assistant reply unavailable (${(e as Error).message}) — the assembled context ` +
        `and memory state below are unaffected`,
      warnings,
    };
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`reply exceeded ${ms}ms`)), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}
