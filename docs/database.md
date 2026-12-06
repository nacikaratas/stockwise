# Database design

PostgreSQL 16. Schema is built only by versioned SQL migrations (`migrations/`, node-pg-migrate); queries
are written with Kysely and raw SQL. Extension: `btree_gist` (for the BOM `EXCLUDE` constraint).

## ER diagram

```mermaid
erDiagram
    warehouses ||--o{ stock_levels : holds
    products ||--o{ stock_levels : "stocked as"
    products ||--o{ stock_movements : "journal of"
    warehouses ||--o{ stock_movements : "booked in"
    stock_movements ||--o{ cost_layers : "receipt creates"
    stock_movements ||--o{ layer_consumptions : "issue consumes"
    cost_layers ||--o{ layer_consumptions : "consumed by"
    products ||--o{ bom_lines : "parent"
    products ||--o{ bom_lines : "component"
    products ||--o| reorder_suggestions : "latest forecast"

    products {
        uuid id PK
        text sku UK
        text costing_method "FIFO | WAC"
        int lead_time_days
        int reorder_point
    }
    stock_levels {
        uuid product_id PK
        uuid warehouse_id PK
        bigint qty "CHECK >= 0"
        numeric avg_cost "NUMERIC(18,4), WAC only"
    }
    stock_movements {
        bigint id PK
        text kind "RECEIPT|ISSUE|TRANSFER_OUT|TRANSFER_IN"
        bigint qty
        numeric unit_cost
        numeric total_cost "NUMERIC(20,4)"
        uuid transfer_id
        timestamptz occurred_at
    }
    cost_layers {
        bigint id PK
        timestamptz received_at
        numeric unit_cost
        bigint received_qty
        bigint remaining_qty "0..received_qty"
    }
    layer_consumptions {
        bigint movement_id PK
        bigint layer_id PK
        bigint qty
        numeric unit_cost
    }
    bom_lines {
        bigint id PK
        uuid parent_id
        uuid component_id
        numeric qty_per
        daterange valid_during "EXCLUDE overlap"
    }
    reorder_suggestions {
        uuid product_id PK
        text model
        int safety_stock
        int suggested_reorder_point
        jsonb forecast
    }
```

`stock_valuation` is a view: FIFO value = sum of `remaining_qty * unit_cost` over open layers, WAC value =
`qty * avg_cost`. API and BOM cost roll-up share that one definition.

## Constraints that carry business rules

| Rule | Mechanism |
|---|---|
| Stock never negative | `stock_levels.qty CHECK (qty >= 0)` plus a lock-and-check in the service |
| A layer cannot be over-consumed | `CHECK (remaining_qty >= 0 AND remaining_qty <= received_qty)` |
| Movements are history | `BEFORE UPDATE OR DELETE` trigger raises `restrict_violation` |
| A transfer movement has a transfer id, others do not | `CHECK ((kind IN ('TRANSFER_OUT','TRANSFER_IN')) = (transfer_id IS NOT NULL))` |
| One costing method per product | `CHECK (costing_method IN ('FIFO','WAC'))` |
| No overlapping BOM revisions | `EXCLUDE USING gist (parent_id WITH =, component_id WITH =, valid_during WITH &&)` |
| No self-referencing BOM line | `CHECK (parent_id <> component_id)` |
| Money is exact | `NUMERIC(18,4)` unit costs, `NUMERIC(20,4)` totals, never float |
| Forecast sanity | `CHECK (service_level > 0 AND service_level < 1)`, non-negative stock figures |

## Indexes and why

| Index | Serves | Rationale |
|---|---|---|
| `stock_levels` PK `(product_id, warehouse_id)` | the per-position lock | every command locks exactly one or two rows by key |
| `cost_layers_open_idx (product_id, warehouse_id, received_at, id) WHERE remaining_qty > 0` | FIFO consumption | **partial**: finished layers are never read again. In the benchmark below it is 16 kB instead of 13 MB for a full index, and it hands the locking read its layers already in FIFO order |
| `stock_movements_demand_idx (product_id, occurred_at) WHERE kind = 'ISSUE'` | demand history for forecasting | only ISSUE rows are demand; receipts and transfers are excluded from the index |
| `stock_movements_product_idx (product_id, id DESC)` | recent movements per product | `ORDER BY id DESC LIMIT n` becomes a backward index scan |
| `stock_movements_transfer_idx (transfer_id) WHERE transfer_id IS NOT NULL` | pairing transfer legs | partial: most rows have no transfer |
| `bom_lines_parent_idx`, `bom_lines_component_idx` | explosion (down) and where-used (up) | the recursive term joins on `parent_id` every level |
| `bom_no_overlapping_versions` (gist, implicit) | overlap prevention | the exclusion constraint is backed by a GiST index |

## Benchmark (scratch database, produced by `npm run screenshots`)

300,000 stock movements, 200,000 cost layers of which 40 are still open, a BOM with 8 levels and 3-way
fan-out (3,279 tree rows). Full output: [explain-queries.txt](explain-queries.txt).

### FIFO consumption of 25 units (window function, rolled back)

```
CTE Scan on upd (actual time=0.945..1.012 rows=3 loops=1)
  CTE locked
    ->  LockRows (actual time=0.023..0.046 rows=40 loops=1)
          ->  Index Scan using cost_layers_open_idx on cost_layers (rows=40)
                Index Cond: ((product_id = ...) AND (warehouse_id = ...))
  CTE upd
    ->  Update on cost_layers l
          ->  Nested Loop
                ->  Subquery Scan on p (Filter: (p.take > 0), Rows Removed by Filter: 37)
                      ->  WindowAgg  ->  Sort (quicksort, 27kB)  ->  CTE Scan on locked
                ->  Index Scan using cost_layers_pkey on cost_layers l (rows=1 loops=3)
Execution Time: ~1.3 ms
```

200,000 layers exist, yet the statement touches 40 index entries and updates 3 rows.

### BOM explosion (recursive CTE)

```
Recursive Union (actual time=0.011..5.088 rows=3279 loops=1)
  ->  Seq Scan on bom_lines (base term: the root's 3 children)
  ->  Hash Join (rows=468 loops=7)   -- one iteration per level
Execution Time: ~8 ms for 3,279 tree rows
```

At 210 BOM lines the planner prefers a sequential scan and a hash join per level over the indexes; the
`parent_id` index takes over as the table grows.

### Daily demand history (gap-filled)

```
Nested Loop Left Join (rows=120 loops=1)
  ->  Function Scan on generate_series g
  ->  Index Scan using stock_movements_demand_idx on stock_movements m (loops=120)
        Index Cond: (product_id = ... AND occurred_at >= ... AND occurred_at < ...)
Execution Time: ~2 ms for 120 days
```

One index probe per day, 120 zero-filled rows out: the shape the forecaster needs.

## Concurrency model

1. `INSERT ... ON CONFLICT DO NOTHING` the needed `stock_levels` rows (sorted by warehouse id).
2. `SELECT ... FOR UPDATE` them (sorted): opposing transfers cannot deadlock.
3. Cost (FIFO window statement or WAC `UPDATE`), journal insert, level update, all in one transaction.

Tested with 100 parallel issues against 60 units (exactly 60 succeed, COGS equals purchase cost) and 80
opposing transfers (no deadlock, stock and value conserved). See ADR 0001.
