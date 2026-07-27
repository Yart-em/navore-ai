/*
 * 0049 — indexes for the P&C denylist scan.
 *
 * `resolvePrivateDenylist()` (app/api/ops/anomalies/route.ts) is the first
 * thing the operator cockpit's DEFAULT tab does, and it pages four tables with
 * `where private order by id` and no time filter. Only `chat_threads` had an
 * index for it (0037). The other four had none: no index on `private`, and no
 * index on `id` alone.
 *
 * On `evidence` that is the expensive one. It is `partition by range
 * (extracted_at)` with `primary key (id, extracted_at)` (0001), so ordering by
 * `id` alone cannot use the PK — every page is a sequential scan of every
 * partition plus a sort, and paging makes it worse rather than better, because
 * `range(from, to)` becomes a growing OFFSET that the planner satisfies by
 * producing and discarding the rows it already produced last time. The route
 * carries `maxDuration = 60`.
 *
 * The denylist is a CONFIDENTIALITY filter and pages to exhaustion by design
 * (a partial denylist under-filters rather than under-displays), so its cost
 * grows with the number of privately-flagged rows on the platform. Making that
 * scan an index scan is what keeps the give-to-get escape hatch cheap enough to
 * stay unconditional.
 *
 * PARTIAL, on `private`, so each index holds only flagged rows — a few per
 * thousand — rather than a full copy of the id column. `id` is the leading and
 * only key because that is exactly what the scan orders by; no tenant column
 * here, because this reader is platform-wide service-role and 0037's
 * `(tenant_id, id)` shape would not serve an unfiltered `order by id`.
 *
 * `if not exists` on every statement: this file is re-runnable, and a partial
 * re-apply must not error on the half that already landed.
 *
 * ⚠️ LOCKING. These are plain `create index`, not `create index concurrently`,
 * which takes ACCESS EXCLUSIVE on each table for the duration — writes block
 * while they build. That is deliberate and it is the right trade HERE, but the
 * reason should be visible to whoever applies it:
 *
 *   - `concurrently` cannot run inside a transaction block, and the apply file
 *     these migrations are assembled into is a single transaction. Splitting it
 *     for one migration would mean a partial-apply state with no rollback.
 *   - `concurrently` is not supported on a PARTITIONED table directly anyway;
 *     `evidence` would have to be indexed partition by partition and then
 *     attached.
 *
 * The tables are small at this stage and the build is fast. If this is ever
 * applied to a large production `evidence`, do it out of band: build each
 * partition's index `concurrently`, then `create index ... on only evidence`
 * and `alter index ... attach partition`.
 */

create index if not exists evidence_private_idx
  on evidence (id) where private;

create index if not exists fixtures_private_idx
  on fixtures (id) where private;

create index if not exists cargo_orders_private_idx
  on cargo_orders (id) where private;

create index if not exists negotiations_private_idx
  on negotiations (id) where private;

/*
 * The other half of the same scan: `anomalies` reads private evidence filtered
 * by `extracted_at >= baselineStart` and ordered by `id`. That one CAN prune
 * partitions, so it wants the time column in the key rather than a bare `id`.
 */
create index if not exists evidence_private_window_idx
  on evidence (extracted_at, id) where private;
