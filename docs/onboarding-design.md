# Onboarding: who is this desk, and will they connect a mailbox?

Design grounded in real products via Refero, not invented. Written before the
code so the decisions are reviewable separately from the implementation.

## The two jobs

1. **Establish what this user is** — broker, owner's office, charterer, operator.
   Artem's constraint: *"sometimes they could be all three or two"*. So it is
   **multi-select**, not a single role.
2. **Get a mailbox connected.** Without it there is no ingest, so there is no
   product — and under Market-Execution-SOW X1.7 there is no market plane read
   either. This is the activation event, and everything else is decoration.

## What the references say

| Product | Pattern | What we take |
|---|---|---|
| **Rox** (AI tool, dark) | Chip toggles for role + a live right-hand panel previewing what gets personalised | The **"what this opens" panel**. Artem asked for capabilities to visibly open as seats are picked; Rox proves it in a dark two-column layout close to ours. |
| **VSCO** | *"What best describes you?"* — explicitly **one or more**, with Skip | Multi-select is a real pattern, and **Skip must exist**. A broker who will not answer must still reach the product. |
| **Figma** | *"What kind of work do you do?"* chips + progress bar | Chips over radio cards when the count is small; progress so the flow feels finite. |
| **Mercury** | Onboarding **checklist with visible progress**, dashboard reachable throughout | The connect step is a checklist item, not a wall. |
| **Contra** | Role selection immediately after verification, before profile | Ask the seat **early** — it changes what every later screen means. |
| **Mapbox** | Blocking modal, Submit disabled until valid | **Rejected.** See below. |

## Decisions

**Multi-select seats, not a role.** `broker | owner | charterer | operator`.
The word "role" is already taken by `users.role` (owner/member/analyst — the
permission model). These are *seats at the table*, which is the vocabulary
`lib/negotiation/seat.ts` and `acting_for` already use. Reusing the same word
for two different things is how the desk-visibility confusion started.

**It seeds `acting_for`, and nothing else.** The seat decides whether walk-away
is a floor or a ceiling and which way the strategy pushes — already true in
`lib/negotiation/options.ts`. Onboarding sets the default so the negotiation
view opens on the right side of the table. It grants no permission and hides no
data: capabilities *shown* change, capabilities *enforced* do not.

**Not a blocking modal.** Mapbox blocks until submitted; we do not. The one
thing a broker must be able to do on day one is look. A seat we guessed wrong
is recoverable; a broker who bounced at a modal is not.

**The connect step is the point, and it is not skippable-by-accident.** Skipping
is allowed and stated, with the consequence named: no connected inbox means no
ingest and no market-plane read (X1.7). The checklist stays visible until done.

**The checklist is the predicate, rendered.** `lib/market/participation.ts`
already returns `{terms_accepted, inbox_connected, allowed}` — the same values
0036's RLS gate enforces. The onboarding checklist reads those, so what the
screen says and what the database enforces cannot drift.

## Sign-in with Google / Microsoft

Supabase Auth OAuth providers, not a bespoke flow. Two reasons beyond
convenience:

1. The mailbox we want connected is almost always the same account. Signing in
   with Google and then being asked to connect Gmail is one identity, twice —
   the second ask lands far better right after the first succeeded.
2. It removes the password from the product entirely for most users.

**Sign-in ≠ ingest consent.** OAuth sign-in grants identity only. Reading a
mailbox is a separate Unipile grant with its own scopes, and the copy must not
let one imply the other — a broker who thinks "sign in with Google" gave us
their mail would be right to be angry.
