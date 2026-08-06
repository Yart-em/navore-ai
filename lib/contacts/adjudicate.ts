/**
 * X40.11e — the two adjudication gates, split by SCOPE not by difficulty:
 *
 *   Pre-submission screen (DeepSeek, ONE record, before any vendor spend):
 *     the three questions no regex can answer — does this domain plausibly
 *     belong to this company (or a broker/agent/ISP)? does this title carry
 *     chartering/operations authority? is the name specific enough to match
 *     on, or so common only a LinkedIn URL makes it safe? Verdict:
 *     submit | submit_without_domain | hold.
 *
 *   Pre-ingestion adjudication (K3, the WHOLE batch at once, before anything
 *     is written to the graph): do these records contradict each other or the
 *     world? Batch context is the point — same person at two companies, one
 *     company under two spellings, a desk shared across firms are invisible
 *     one record at a time.
 *
 * The bounds (X40.11d) are CONSTRUCTION, not policy: the outputs carry no
 * confirmation tier (a verdict can only demote — ingest derives tier from
 * provenance, never from a verdict); the schemas admit accept/quarantine/
 * reject + reason + proposed_rule and nothing else (the sentinel cannot add
 * an address, a person or a company); no credential is ever in the input;
 * and the deterministic verdicts ride in the input (X40.11f.4 — no model is
 * asked to re-derive what code already knows).
 */
import { z } from "zod";
import { chatJson, MODELS } from "@/lib/openrouter";
import { chatJsonBackbone } from "@/lib/llm/backbone";
import type { QualityInput, QualityVerdict } from "./quality";

/* ── the DeepSeek pre-submission screen ── */

export const ScreenVerdict = z.object({
  verdict: z.enum(["submit", "submit_without_domain", "hold"]),
  reason: z.string(),
});
export type ScreenVerdict = z.infer<typeof ScreenVerdict>;

const SCREEN_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["submit", "submit_without_domain", "hold"] },
    reason: { type: "string" },
  },
  required: ["verdict", "reason"],
  additionalProperties: false,
} as const;

export interface ScreenInput {
  record: QualityInput;
  /** the deterministic verdict, already attached (X40.11f.4) */
  deterministic: QualityVerdict;
}

/**
 * One record, three questions, zero vendor spend behind a "hold". Case 8
 * (Rajesh Nair, directory-sourced, common surname, wrong domain) is exactly
 * its job and dies here at zero cost. The deterministic layer ran FIRST —
 * its verdicts are in the prompt; the screen is never asked to re-derive them.
 */
export async function screenRecord(
  input: ScreenInput,
  opts?: { chat?: typeof chatJson },
): Promise<ScreenVerdict & { modelId: string }> {
  const chat = opts?.chat ?? chatJson;
  const r = input.record;
  const raw = await chat<unknown>({
    model: MODELS.extractionBulk,
    system:
      "You are the pre-submission screen for a ship-broking contact-enrichment lane. A vendor credit " +
      "will be spent ONLY if you say submit. Answer THREE questions with judgement a regex cannot have:\n" +
      "1. Does the domain plausibly belong to THIS company — or to a broker, agent, ISP or an unrelated " +
      "firm of a similar name? (An address harvested from a third-party vessel listing is structurally " +
      "the broker who circulated the ship.)\n" +
      "2. Does the person's title indicate chartering / operations / commercial-dry authority — or is it " +
      "finance, crewing, technical, HR?\n" +
      "3. Is the name specific enough to match on — or so common (think Rajesh Nair, Giorgos Papadopoulos) " +
      "that only a LinkedIn person URL makes enrichment safe?\n" +
      "Verdicts: submit (well-formed, spend the credit) | submit_without_domain (the person is real and " +
      "role-qualified but the domain is not evidenced) | hold (do not spend). The deterministic gates " +
      "already ran — their verdicts are in the input; NEVER re-litigate them, judge only what they cannot. " +
      "You may only judge, never invent: no new addresses, no new facts.",
    user: JSON.stringify({
      record: {
        name: r.name ?? null,
        title: r.title ?? null,
        email: r.email ?? null,
        linkedin_url: r.linkedin_url ?? null,
        company_name: r.company_name ?? null,
        company_domain: r.company_domain ?? null,
        domain_source: r.domain_source ?? null,
        name_source: r.name_source ?? null,
      },
      deterministic_verdict: { verdict: input.deterministic.verdict, reasons: input.deterministic.reasons },
    }),
    jsonSchema: { name: "contact_screen", schema: SCREEN_SCHEMA },
  });
  return { ...ScreenVerdict.parse(raw.data), modelId: raw.modelId };
}

/* ── the K3 pre-ingestion adjudication ── */

export const K3RecordVerdict = z.object({
  /** the lane's record index — the sentinel points at records, it never invents new ones */
  idx: z.number().int().nonnegative(),
  verdict: z.enum(["accept", "quarantine", "reject"]),
  reason: z.string(),
  proposed_rule: z.string().nullable(),
});
export type K3RecordVerdict = z.infer<typeof K3RecordVerdict>;

const K3_SCHEMA = {
  type: "object",
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          idx: { type: "integer" },
          verdict: { type: "string", enum: ["accept", "quarantine", "reject"] },
          reason: { type: "string" },
          proposed_rule: { type: ["string", "null"] },
        },
        required: ["idx", "verdict", "reason", "proposed_rule"],
        additionalProperties: false,
      },
    },
    batch_note: { type: ["string", "null"] },
  },
  required: ["verdicts", "batch_note"],
  additionalProperties: false,
} as const;

export interface AdjudicationRecord {
  idx: number;
  record: QualityInput;
  provenance: Record<string, unknown>;
  deterministic: QualityVerdict;
  screen: (ScreenVerdict & { modelId: string }) | null;
}

/**
 * The whole batch at once, WITH the deterministic verdicts attached and
 * provenance per field. The seed classes it exists for: the same person at
 * two "different" companies (merge candidate — quarantine both), one company
 * under two spellings, a desk address shared across firms, an address on a
 * domain unrelated to the company (which of the three is it: fine, ISP, or
 * wrong company), a sanctioned principal surfaced at operator resolution, a
 * lookalike domain with a wrong-function mailbox.
 *
 * Where it sees a CLASS rather than an instance it proposes the rule the
 * deterministic layer can absorb — the ratchet is the deliverable (X40.11c).
 * It runs ONCE per batch (MODELS.backbone, the planner tier), never per record.
 */
export async function adjudicateBatch(
  records: AdjudicationRecord[],
  opts?: { chat?: typeof chatJson },
): Promise<{ verdicts: K3RecordVerdict[]; batchNote: string | null; modelId: string }> {
  // X42.18(a): the dead-man's ladder — kimi, kimi again (fresh provider roll),
  // then qwen3.8-max. The opts.chat seam rides as the ladder's call function,
  // so injected fakes see the same single-call shape when they succeed.
  const raw = await chatJsonBackbone<unknown>({
    model: MODELS.backbone,
    system:
      "You are the pre-ingestion adjudication sentinel for a ship-broking contact-enrichment lane. You " +
      "see the WHOLE batch at once — the defects you exist for are invisible one record at a time: the " +
      "same person at two 'different' companies (one group under two names, or one attribution wrong — " +
      "quarantine both), one company under two spellings, a desk address shared across firms, an address " +
      "on a domain unrelated to the company (say WHICH: fine / ISP-or-relay / wrong company-or-agency), a " +
      "sanctioned principal surfacing at operator resolution, a lookalike domain one character from the " +
      "real one, a broker's mailbox ingested as the owner's desk.\n" +
      "Per record return accept | quarantine | reject with a reason. Where you see a CLASS rather than an " +
      "instance, add proposed_rule: a deterministic rule the code layer can absorb (the ratchet — today's " +
      "model judgement is tomorrow's free check).\n" +
      "BOUNDS (hard): you may only judge what the lane produced — NEVER add an address, a person or a " +
      "company; never invent facts; the deterministic gates already ran and their verdicts are in the " +
      "input — do not re-litigate them, and you cannot OVERRIDE a deterministic reject (code owns those " +
      "classes; your accept on a code-rejected record is itself a defect). A verdict can demote a record, " +
      "it can never upgrade its provenance tier.",
    user: JSON.stringify({
      records: records.map((r) => ({
        idx: r.idx,
        record: r.record,
        provenance: r.provenance,
        deterministic_verdict: { verdict: r.deterministic.verdict, reasons: r.deterministic.reasons },
        screen_verdict: r.screen ? { verdict: r.screen.verdict, reason: r.screen.reason } : null,
      })),
    }),
    jsonSchema: { name: "contact_adjudication", schema: K3_SCHEMA },
  }, opts?.chat);
  const parsed = z.object({ verdicts: z.array(K3RecordVerdict), batch_note: z.string().nullable() }).parse(raw.data);
  return { verdicts: parsed.verdicts, batchNote: parsed.batch_note, modelId: raw.modelId };
}
