-- 0053: read_all for position_checks + signals_predictions (X12.1, same
-- class as 0052's port_calls fix).
--
-- Both tables are platform-shared telemetry with no tenant dimension
-- (vessel-vs-claim verdicts; signal hit records), RLS-enabled with ZERO
-- policies — so every authenticated read returned empty, silently. The
-- copilot's RLS-scoped vessel_lookup and timing_verdict read both, and an
-- empty read there presents as "no data", not "no access" — the exact
-- failure class 0052 healed for port_calls. Writers are unchanged: the AIS
-- worker and the backtest worker, both service role.

drop policy if exists read_all on position_checks;
create policy read_all on position_checks for select using (auth.role() = 'authenticated');

drop policy if exists read_all on signals_predictions;
create policy read_all on signals_predictions for select using (auth.role() = 'authenticated');
