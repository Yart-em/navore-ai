-- 0052: port_calls read policy for authenticated (X12.1).
--
-- The copilot's port_call_history capability executes on the turn's RLS-scoped
-- client — "the copilot can read exactly what the signed-in desk can read" —
-- but port_calls had RLS enabled with ZERO policies (0024), so every
-- authenticated read returned empty. The table is platform-shared AIS
-- telemetry with no tenant dimension — the same class as vessels,
-- vessel_positions, ports and insurance_context, which 0001 gave `read_all`.
-- The write path is unchanged: the AIS worker (service role) is the only
-- writer; this adds SELECT for authenticated users and nothing else.

drop policy if exists read_all on port_calls;
create policy read_all on port_calls for select using (auth.role() = 'authenticated');
