-- 0114: X48.1 — unparsed signature phones, verbatim.
--
-- The loose-parse front end (parsePhoneCandidates, lib/contacts/phones.ts)
-- still drops what no reading can save — the "never store unparseable" wall
-- stands. But a drop is no longer only a truncated error-rail line: the
-- VERBATIM raw tokens persist on the message's claim row (the laycan-verbatim
-- doctrine — actionable later, when a better parser re-pulls).

alter table signature_mine_runs add column if not exists unparsed_phones jsonb not null default '[]'::jsonb;
comment on column signature_mine_runs.unparsed_phones is 'X48.1: the signature-phone tokens no parse reading could save, VERBATIM as the signer wrote them — a better parser re-pulls from here; never an error-rail-only drop.';

notify pgrst, 'reload schema';
