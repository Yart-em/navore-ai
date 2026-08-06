-- 0088: X42.15(c) — role-partitioned ownership slots on vessel_ownership.
--
-- SEAS LAND was not a hallucination: multiple REAL parties hold DIFFERENT
-- roles on one hull (HIGHLAND-A: MagicPort's ISM/commercial manager is AJ
-- Maritime, the fleet-page/registered-owner side is Highseas/Seas Land).
-- One commercial_manager column made every other party read as a conflict.
-- Slots are role-partitioned; X39.1 conflict rules apply WITHIN a slot only;
-- the desk may legitimately approach more than one party.

alter table vessel_ownership add column if not exists registered_owner text;
alter table vessel_ownership add column if not exists registered_owner_imo bigint;
alter table vessel_ownership add column if not exists registered_owner_country text;
alter table vessel_ownership add column if not exists ism_manager text;
alter table vessel_ownership add column if not exists ism_manager_imo bigint;
alter table vessel_ownership add column if not exists ism_manager_country text;
alter table vessel_ownership add column if not exists web_listed_operator text;
alter table vessel_ownership add column if not exists web_listed_operator_imo bigint;
alter table vessel_ownership add column if not exists web_listed_operator_domain text;

comment on column vessel_ownership.registered_owner is 'X42.15(c): the hull''s legal owner slot (vendor beneficial_owner). Role-partitioned: never conflicts with commercial_manager — they are different jobs.';
comment on column vessel_ownership.ism_manager is 'X42.15(c): the DOC/ISM manager slot (vendor technical_manager/operator).';
comment on column vessel_ownership.web_listed_operator is 'X42.15(c): the operator a FLEET PAGE lists (0b web resolution) — a real party, not a competitor of the registry''s commercial_manager.';
comment on column vessel_ownership.web_listed_operator_domain is 'X42.15(a): the web-resolved company domain (0b-lite, class-guarded) — persisted so enrich-contacts'' domain gate can read it.';

notify pgrst, 'reload schema';
