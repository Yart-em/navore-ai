/**
 * `runTurn`, RUN.
 *
 * This file exists because of a specific and embarrassing finding: `runTurn`
 * had ZERO test coverage — `grep -r runTurn tests/` returned nothing — and a
 * commit message claimed its headline fix was "verified non-vacuous by
 * mutation". It was not. The test written for that fix re-implemented it
 * inline: it called `compactThread`, `minimumBudgetTokens` and
 * `assembleContext` directly and asserted a property of the ASSEMBLER, which
 * held before the fix too. It never called `runTurn`, so it could not observe
 * which state `runTurn` passes to the floor — the entire content of the fix.
 *
 * That is the round-15 defect class turned on the round-15 headline: a fix
 * validated only through a harness that cannot observe the thing being fixed.
 * The remedy is not a better assertion, it is testing the orchestration.
 *
 * What is covered here: the refuse-before-write contract, which state the floor
 * is measured on, the tail/foldable arithmetic across the write, and that a
 * turn at or above its floor stays inside it. Generation is skipped — there is
 * no model here, and assembly is the auditable half.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { assembleContext, minimumBudgetTokens } from "../lib/chat/assembler";
import { compactThread } from "../lib/chat/compaction";
import {
  SYSTEM_LAYER, renderCurrentUnits, renderStateUnits,
} from "../lib/chat/prompt";
import { runTurn, SEAT_QUESTION_ALLOWANCE, VERBATIM_TAIL } from "../lib/chat/turn";
import { emptyThreadState } from "../lib/chat/types";
import { fakeSupabase, type FakeRows } from "./fake-supabase";

const TENANT = "11111111-1111-4111-8111-111111111111";
const THREAD = "22222222-2222-4222-8222-222222222222";

const backlogMessage = (i: number, content: string) => ({
  id: `m${String(i).padStart(3, "0")}`,
  tenant_id: TENANT,
  thread_id: THREAD,
  role: i % 2 === 0 ? "user" : "assistant",
  content,
  outcome_ids: [],
  created_at: new Date(Date.parse("2026-01-01T00:00:00.000Z") + i * 60_000).toISOString(),
});

/**
 * A thread whose BACKLOG is large, which is the whole point: compaction folds
 * it into state, and the `state` layer is `neverDrop`, so it overruns its cap
 * rather than dropping. The gap between the state before that fold and after it
 * is what the floor was measured on the wrong side of.
 */
function busyThread(n = 46): FakeRows {
  const messages = Array.from({ length: n }, (_, i) =>
    backlogMessage(i, i === 20
      ? "QUESTIONNAIRE: " + Array.from({ length: 40 }, (_, k) =>
          `owners require item ${k} max ${k + 10} yrs on this stem.`).join(" ")
      : `desk needs max age ${15 + i} yrs and ${12 + i} kn laden.`));

  return {
    chat_threads: [{
      id: THREAD, tenant_id: TENANT, desk_id: null, title: null,
      kind: "adhoc", linked_refs: {}, archived_at: null,
      created_at: "2026-01-01T00:00:00.000Z",
    }],
    chat_messages: messages,
    thread_state: [],
    stage_outcomes: [],
    client_profiles: [],
    chat_assemblies: [],
    audit_log: [],
  };
}

/** What the floor WOULD have been, measured on the pre-compaction state. */
function staleFloor(): number {
  return minimumBudgetTokens(SYSTEM_LAYER, "", {
    state: renderStateUnits(emptyThreadState(THREAD)),
    current: renderCurrentUnits("what's the TCE?", [], "00000000-0000-4000-8000-000000000000"),
  });
}

test("a budget below the floor is refused BEFORE the message is persisted", async () => {
  const fake = fakeSupabase(busyThread());
  await assert.rejects(
    () => runTurn(fake.db, {
      tenant_id: TENANT, thread_id: THREAD,
      user_message: "what's the TCE?", budget_tokens: 10, skip_reply: true,
    }),
    /budget/i,
  );
  // The contract is not "it throws", it is "it throws having changed nothing".
  // Assembly runs at the END of a turn, so a late refusal left the transcript
  // grown and the compaction cursor advanced, and repeating the call filled the
  // thread with turns that failed.
  assert.deepEqual(fake.to("chat_messages"), [], "no message was written");
  assert.deepEqual(fake.to("thread_state"), [], "and the cursor did not move");
});

test("the floor is measured on the COMPACTED state, and refuses a budget that would overrun", async () => {
  // THE REGRESSION TEST FOR THE FIX ITSELF, driven through `runTurn` rather
  // than re-derived beside it. `compactThread` folds the backlog into state and
  // is append-only, so a floor measured before the fold is far too low: on this
  // thread it is out by an order of magnitude. A caller handed that number
  // passed it, was accepted, and blew its budget.
  const rows = busyThread();
  const stale = staleFloor();

  // Sanity: this budget really is above the old floor, so the old code accepted it.
  const compacted = compactThread(emptyThreadState(THREAD), rows.chat_messages.slice(0, -(VERBATIM_TAIL - 1)) as never, []);
  const honest = minimumBudgetTokens(SYSTEM_LAYER, "", {
    state: renderStateUnits(compacted.state),
    current: renderCurrentUnits("what's the TCE?", [], "00000000-0000-4000-8000-000000000000"),
  });
  assert.ok(honest > stale + 500, `the two floors must differ materially: ${stale} vs ${honest}`);

  const fake = fakeSupabase(rows);
  await assert.rejects(
    () => runTurn(fake.db, {
      tenant_id: TENANT, thread_id: THREAD,
      user_message: "what's the TCE?", budget_tokens: stale, skip_reply: true,
    }),
    /budget/i,
    "a budget at the old floor must now be refused",
  );
  assert.deepEqual(fake.to("chat_messages"), [], "and refused before the write");
});

test("a turn at its own floor completes and stays inside the budget", async () => {
  // The other half: the floor must not be an over-estimate that refuses turns
  // which would have fitted. Ask `runTurn` for the number it reports, then run
  // at exactly that.
  const rows = busyThread();
  let floor = 0;
  try {
    await runTurn(fakeSupabase(rows).db, {
      tenant_id: TENANT, thread_id: THREAD,
      user_message: "what's the TCE?", budget_tokens: 1, skip_reply: true,
    });
  } catch (e) {
    floor = Number(/(\d+)\D*$/.exec((e as Error).message)?.[1] ?? 0);
  }
  assert.ok(floor > 0, "the refusal must say what the floor is");

  const fake = fakeSupabase(rows);
  const result = await runTurn(fake.db, {
    tenant_id: TENANT, thread_id: THREAD,
    user_message: "what's the TCE?", budget_tokens: floor, skip_reply: true,
  });
  assert.ok(
    result.context.used_tokens <= floor,
    `assembled ${result.context.used_tokens} against the floor it reported, ${floor}`,
  );
  assert.equal(fake.to("chat_messages").length, 1, "and the turn actually happened");
});

test("the seat-question allowance is not slack the floor can spend twice", async () => {
  // `SEAT_QUESTION_ALLOWANCE` was unpinnable by construction in the test that
  // shipped with it: the assertion added the same constant to both sides, so
  // any value passed — including zero, which is the under-estimate its own
  // docstring calls "the silent overrun this whole check exists to prevent".
  // Driving `runTurn` makes it observable: the reported floor must exceed the
  // bare assembler minimum by at least the allowance.
  const rows = busyThread(4);
  let floor = 0;
  try {
    await runTurn(fakeSupabase(rows).db, {
      tenant_id: TENANT, thread_id: THREAD,
      user_message: "who are we acting for?", budget_tokens: 1, skip_reply: true,
    });
  } catch (e) {
    floor = Number(/(\d+)\D*$/.exec((e as Error).message)?.[1] ?? 0);
  }

  const bare = minimumBudgetTokens(SYSTEM_LAYER, "", {
    state: renderStateUnits(emptyThreadState(THREAD)),
    current: renderCurrentUnits("who are we acting for?", [], "00000000-0000-4000-8000-000000000000"),
  });
  assert.ok(
    floor >= bare + SEAT_QUESTION_ALLOWANCE,
    `the floor (${floor}) must carry the allowance over the bare minimum (${bare})`,
  );
});

test("the message this turn appends is not also folded away", async () => {
  // The tail arithmetic across the write. `foldable` is computed BEFORE the
  // insert, from `tailBefore.slice(-(VERBATIM_TAIL - 1))` — one slot reserved
  // for the message about to land. Off by one in either direction and this
  // turn's own words are either folded on the turn they were said, or an older
  // turn never folds at all.
  const fake = fakeSupabase(busyThread(60));
  const result = await runTurn(fake.db, {
    tenant_id: TENANT, thread_id: THREAD,
    user_message: "and what about the Med run?", skip_reply: true,
  });

  assert.equal(fake.to("chat_messages").length, 1);
  const appended = fake.to("chat_messages")[0].row as Record<string, unknown>;
  assert.equal(appended.content, "and what about the Med run?");

  // The turn just said is in the window verbatim, and not in the folded set.
  assert.ok(
    result.context.prompt.includes("and what about the Med run?"),
    "the model must be able to see the message it is answering",
  );
  assert.equal(
    result.conservation.folded_message_ids.includes(appended.id as string), false,
    "this turn's own message must not be folded on the turn it was said",
  );

  // And the fold DID happen for the backlog — otherwise this test would pass on
  // a thread where nothing was compacted at all.
  assert.ok(
    result.conservation.folded_message_ids.length > 0,
    "the backlog is what gets folded",
  );
});

test("a thread shorter than the verbatim tail folds nothing", async () => {
  // The boundary the reserved slot changes. With fewer than VERBATIM_TAIL
  // messages, every existing turn is still in the tail after the write, so
  // nothing is foldable — an off-by-one here would fold the oldest one.
  const fake = fakeSupabase(busyThread(VERBATIM_TAIL - 1));
  const result = await runTurn(fake.db, {
    tenant_id: TENANT, thread_id: THREAD,
    user_message: "still here?", skip_reply: true,
  });
  assert.deepEqual(
    result.conservation.folded_message_ids, [],
    "nothing older than the tail exists yet",
  );
});

test("the assembled window never silently exceeds a budget it accepted", async () => {
  // A sweep rather than a single case: whatever the budget, if `runTurn` did
  // not refuse it, the window it built must fit inside it.
  for (const n of [2, 8, 20, 46]) {
    const rows = busyThread(n);
    for (const budget of [800, 2_000, 6_000, 12_000]) {
      const fake = fakeSupabase(rows);
      let result;
      try {
        result = await runTurn(fake.db, {
          tenant_id: TENANT, thread_id: THREAD,
          user_message: "what's the TCE?", budget_tokens: budget, skip_reply: true,
        });
      } catch {
        // Refused — which is the honest outcome and is asserted elsewhere.
        assert.deepEqual(fake.to("chat_messages"), [], `n=${n} budget=${budget}: refused after writing`);
        continue;
      }
      assert.ok(
        result.context.used_tokens <= budget,
        `n=${n} budget=${budget}: accepted then spent ${result.context.used_tokens}`,
      );
    }
  }
});

test("an unknown thread is refused without touching anything", async () => {
  const fake = fakeSupabase({ chat_threads: [] });
  await assert.rejects(
    () => runTurn(fake.db, {
      tenant_id: TENANT, thread_id: THREAD, user_message: "hello", skip_reply: true,
    }),
    /not found for this tenant/,
  );
  assert.deepEqual(fake.writes, [], "no write of any kind");
});

test("the assembler's own refusal still cannot happen after a write", async () => {
  // `assembleContext` throws outright when the budget cannot hold the FIXED
  // layers. That throw is downstream of the message insert, so the floor check
  // has to catch it first — otherwise the transcript grows and the caller gets
  // an error. Belt and braces: prove the floor is at or above the assembler's
  // own hard minimum.
  const rows = busyThread(2);
  const fake = fakeSupabase(rows);
  await assert.rejects(
    () => runTurn(fake.db, {
      tenant_id: TENANT, thread_id: THREAD,
      user_message: "hi", budget_tokens: 200, skip_reply: true,
    }),
  );
  assert.deepEqual(fake.to("chat_messages"), [], "refused before the write, not by the assembler");
  assert.throws(
    () => assembleContext({
      system: SYSTEM_LAYER, profile: "", state: [], outcomes: [], turns: [],
      current: renderCurrentUnits("hi", [], "x"), budgetTokens: 200,
    }),
    /cannot hold the fixed layers/,
    "…and the assembler would indeed have thrown",
  );
});

test("the tail reserves exactly one slot for the message about to land", async () => {
  // THE BOUNDARY the reserved slot is visible at, and the reason it has to be
  // tested here rather than beside the arithmetic. `foldable` is computed
  // before the insert, so the tail must be modelled as it will be AFTER it —
  // one slot occupied by this turn. At exactly VERBATIM_TAIL existing messages
  // that means precisely one message falls out of the tail and folds.
  //
  // Off by one and it is zero, and the oldest turn stays verbatim for one turn
  // longer, every turn, forever. That is invisible in any single-turn
  // assertion that does not sit exactly on this boundary — which is why the
  // first attempt at these tests missed it.
  const rows: FakeRows = {
    chat_threads: [{
      id: THREAD, tenant_id: TENANT, desk_id: null, title: null,
      kind: "adhoc", linked_refs: {}, archived_at: null,
      created_at: "2026-01-01T00:00:00.000Z",
    }],
    // The oldest is a pleasantry so its conservation verdict is not in question:
    // what is under test is whether it is OFFERED to compaction at all.
    chat_messages: Array.from({ length: VERBATIM_TAIL }, (_, i) =>
      backlogMessage(i, i === 0 ? "thanks" : `owners want max age ${15 + i} yrs`)),
    thread_state: [],
    stage_outcomes: [],
    client_profiles: [],
    chat_assemblies: [],
    audit_log: [],
  };

  const fake = fakeSupabase(rows);
  const result = await runTurn(fake.db, {
    tenant_id: TENANT, thread_id: THREAD,
    user_message: "and the Med run?", skip_reply: true,
  });

  assert.deepEqual(
    result.conservation.folded_message_ids, ["m000"],
    "exactly the one message the arriving turn pushes out of the tail",
  );
});

test("an identical user turn inside 120 s is reused, never double-persisted (the detached-era retry rule)", async () => {
  const fresh = new Date().toISOString(); // inside the dedupe window by construction
  const { db, writes } = fakeSupabase({
    chat_threads: [{ id: THREAD, tenant_id: TENANT, desk_id: null, linked_refs: null, private: false }],
    thread_state: [],
    chat_messages: [
      { id: "m1", tenant_id: TENANT, thread_id: THREAD, role: "user", content: "same ask", created_at: fresh },
    ],
    stage_outcomes: [],
    client_profiles: [],
  });
  const before = writes.filter((w) => w.table === "chat_messages").length;
  const result = await runTurn(db, { tenant_id: TENANT, thread_id: THREAD, user_message: "same ask", skip_reply: true });
  const after = writes.filter((w) => w.table === "chat_messages").length;
  assert.equal(after, before, "no second insert for a retry inside the window");
  assert.equal(result.message.id, "m1", "the existing row is reused");
  assert.ok(result.warnings.some((w) => /reused, not double-persisted/.test(w)));
});
