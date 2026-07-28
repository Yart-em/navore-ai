-- 0057: the operator lane (X16.1). Nothing in the system resolves a vessel
-- to its commercial operator today: Datalastic carries no owner/manager
-- fields (confirmed live 2026-07-28), Equasis has no API, and the licensed
-- feeds are a procurement decision. Until procured, the lane is MANUAL
-- entry, flagged by source — never inferred, never guessed.

alter table vessels add column if not exists operator_name text;
alter table vessels add column if not exists operator_source text;

comment on column vessels.operator_name is 'The vessel''s commercial operator as the desk knows it. X16.1: manual entry until an ownership feed is procured — never inferred from names or flags.';
comment on column vessels.operator_source is 'Provenance of operator_name: user_entered | datalastic_ownership_addon | licensed_feed. Required for every non-null operator_name — an operator without a source is a rumor.';

notify pgrst, 'reload schema';
