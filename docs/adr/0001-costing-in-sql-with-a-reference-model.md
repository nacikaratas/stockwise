# ADR 0001: Do the costing arithmetic in SQL, prove it with a reference model

- Status: accepted
- Date: 2026-12-06

## Context

Inventory valuation is money. Two things can go wrong: rounding drift (floats, or inconsistent rounding
between layers) and lost updates (two concurrent issues pricing the same layer).

Options considered:

1. **Read layers into the app, compute in TypeScript, write back.** Simple to unit test, but every
   issue becomes read-modify-write over several round trips. Correctness then rests entirely on locking
   discipline, and `number` cannot hold `NUMERIC(18,4)` exactly.
2. **Compute in SQL under a row lock.** One statement per step, exact `NUMERIC`, no round trips while
   locks are held. Harder to unit test, and the logic lives in a second language.

## Decision

Option 2, with a safety net:

- `stock_levels (product_id, warehouse_id)` is the lock. Every command first inserts the row if missing,
  then `SELECT ... FOR UPDATE`s it (rows in `warehouse_id` order for transfers, so opposite transfers
  cannot deadlock). Everything after that is serialised per product and warehouse.
- FIFO consumption is one statement: lock the open layers, a window function
  (`SUM(remaining_qty) OVER (ORDER BY received_at, id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)`)
  computes how much of the issue is already satisfied by older layers, `LEAST/GREATEST` turns that into a
  per-layer `take`, and an `UPDATE ... FROM plan` applies it.
- The weighted average is `ROUND((qty*avg + q*cost) / (qty+q), 4)` in the `UPDATE` itself.
- `src/domain/costing.ts` holds the same two algorithms as pure functions over bigint "ticks" (1/10000).
  The application does **not** call them; they are the **reference model**. A differential
  integration test runs 150 random receipts and issues (6 seeds) through PostgreSQL and through the
  model and requires every cost and every balance to match to the last tick.
- Constraints make the invariants impossible to violate even through a bug or a manual `UPDATE`:
  `CHECK (qty >= 0)`, `CHECK (remaining_qty BETWEEN 0 AND received_qty)`, append-only movement trigger.

## Consequences

- Correctness is demonstrable (differential test + 100-way concurrency test) rather than asserted.
- The pure model doubles as living documentation of the rules.
- Two implementations must be kept in step; the differential test is what makes that cheap.
- A row lock per (product, warehouse) caps write throughput for a single hot SKU. Acceptable for ERP
  stock movements; the escape hatch would be sharding layers by lot, not removing the lock.
