-- 0073: X37 — reply-confirmed contacts.
--
-- An enriched address is a guess until the counterparty ANSWERS. Per contact:
-- really engaged (the chip), replied "wrong contact" (remove), replied with a
-- redirect (update to the right person), never replied (never primary again).
-- The confirmation is an LLM verdict on the reply's CONTENT — "the
-- conversation started" does not mean we reached the right person.

alter table contacts add column if not exists reply_status text;
comment on column contacts.reply_status is 'X37.1: confirmed (replied with business content — the chip) | redirected (replied "not me, talk to X" — X captured) | wrong_contact (replied "wrong contact" — removed, tombstoned) | unresponsive (we wrote, nothing ever came back — never auto-primary again) | pending (contacted, too early to judge). NULL = never contacted. Verdicts are per-tenant (X37.7) and an LLM reads the reply''s content — the conversation starting does not mean we reached the right person.';

alter table contacts add column if not exists confirmation_evidence jsonb;
comment on column contacts.confirmation_evidence is 'X37.2: {verdict, message_ref, quoted_line, at, model_id, referral?, conversation_open?} — WHICH message decided the status and WHAT was inside, always quotable (the X29 rule). conversation_open = the desk owes the next turn (the Kyra case); decay never demotes a thread that ends on THEIR message.';

create index if not exists contacts_reply_status_idx on contacts (tenant_id, reply_status) where reply_status is not null;

-- X37.2's watermark rides the mining cursor (per-tenant, like mined/graphed)
alter table mining_cursor add column if not exists replied_before timestamptz;
comment on column mining_cursor.replied_before is 'X37.2: the reply-resolution worker''s watermark — inbound messages newer than this have not been reply-judged.';

notify pgrst, 'reload schema';
