# ADR 0002: Bill of materials as a time-versioned edge table, exploded with a recursive CTE

- Status: accepted
- Date: 2026-12-06

## Context

A product structure is a directed acyclic graph with diamonds (a bolt used by the frame and the seat).
Engineering revises it over time: "from 1 October a frame takes 12 bolts, not 10". Production planning
needs to know what a build of N units consumed or will consume, as of a date.

Options: (a) adjacency list + app-side recursion, (b) materialised path / nested sets, (c) adjacency list
+ `WITH RECURSIVE`.

## Decision

Adjacency list (`bom_lines`: parent, component, `qty_per`, `valid_during daterange`) exploded with a
**recursive CTE**:

- one query regardless of depth, quantities are multiplied down the tree in `NUMERIC`;
- `valid_during @> :asOf` in both the base and the recursive term gives revision-correct explosions;
- a `path uuid[]` column and `component_id <> ALL (path)` are the cycle guard, plus a depth cap of 20;
- leaves (components with no children valid at that date) are aggregated into the raw-material
  requirement list and joined with `stock_valuation` for on-hand, shortage and rolled-up cost.

Integrity lives in the schema, not the app:

- `EXCLUDE USING gist (parent_id WITH =, component_id WITH =, valid_during WITH &&)` (via `btree_gist`)
  forbids overlapping revisions of the same line; adjacent ranges (`[a,b)` then `[b,)`) are legal;
- `CHECK (parent_id <> component_id)`;
- inserting a line that would close a loop is rejected (`BOM_CYCLE`, HTTP 422) by a second recursive
  query that walks everything below the new component looking for the parent.

Materialised paths make reads trivial but make every revision a bulk rewrite and cannot express
diamonds; a recursive CTE on a table this size (thousands of lines) plans as a hash join per level.

## Consequences

- Explosion cost is proportional to the number of tree rows (3,279 rows in 8 ms in the benchmark in
  `docs/database.md`), not to depth.
- The pure `explodeLeaves` function in the domain is checked against the SQL on random layered BOMs.
- Quantities are exact only up to the precision of the multiplied `NUMERIC`; the API returns them as strings.
