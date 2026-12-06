-- Up Migration

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ============================================================================
-- Master data
-- ============================================================================
CREATE TABLE warehouses (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code       text NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9-]{2,16}$'),
  name       text NOT NULL CHECK (length(btrim(name)) > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE products (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sku            text NOT NULL UNIQUE CHECK (sku ~ '^[A-Z0-9-]{2,32}$'),
  name           text NOT NULL CHECK (length(btrim(name)) > 0),
  -- One costing method per product: mixing methods inside one product would make valuation ambiguous.
  costing_method text NOT NULL CHECK (costing_method IN ('FIFO', 'WAC')),
  lead_time_days integer NOT NULL DEFAULT 7 CHECK (lead_time_days BETWEEN 0 AND 365),
  reorder_point  integer NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- ============================================================================
-- Stock position per (product, warehouse). The row is the lock that serialises all writers.
-- ============================================================================
CREATE TABLE stock_levels (
  product_id   uuid NOT NULL REFERENCES products (id),
  warehouse_id uuid NOT NULL REFERENCES warehouses (id),
  -- Physical impossibility enforced by the database: stock can never go negative, whatever the app does.
  qty          bigint NOT NULL DEFAULT 0 CHECK (qty >= 0),
  -- Moving weighted-average unit cost (only meaningful for WAC products), exact NUMERIC, never float.
  avg_cost     numeric(18, 4) NOT NULL DEFAULT 0 CHECK (avg_cost >= 0),
  PRIMARY KEY (product_id, warehouse_id)
);

-- ============================================================================
-- Immutable movement journal (what happened) ...
-- ============================================================================
CREATE TABLE stock_movements (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id  uuid NOT NULL REFERENCES products (id),
  warehouse_id uuid NOT NULL REFERENCES warehouses (id),
  kind        text NOT NULL CHECK (kind IN ('RECEIPT', 'ISSUE', 'TRANSFER_OUT', 'TRANSFER_IN')),
  qty         bigint NOT NULL CHECK (qty > 0),
  -- Receipts: purchase cost. Issues / transfers out: weighted cost of what was consumed (total_cost / qty).
  unit_cost   numeric(18, 4) NOT NULL CHECK (unit_cost >= 0),
  total_cost  numeric(20, 4) NOT NULL CHECK (total_cost >= 0),
  transfer_id uuid,
  reference   text,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT transfer_kind_has_transfer_id
    CHECK ((kind IN ('TRANSFER_OUT', 'TRANSFER_IN')) = (transfer_id IS NOT NULL))
);

-- Demand history for forecasting reads only ISSUE rows of one product by time: a partial index keeps it tiny.
CREATE INDEX stock_movements_demand_idx ON stock_movements (product_id, occurred_at) WHERE kind = 'ISSUE';
CREATE INDEX stock_movements_product_idx ON stock_movements (product_id, id DESC);
CREATE INDEX stock_movements_transfer_idx ON stock_movements (transfer_id) WHERE transfer_id IS NOT NULL;

CREATE FUNCTION stock_movements_forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'stock_movements is append-only (% attempted)', TG_OP USING ERRCODE = 'restrict_violation';
END $$;

CREATE TRIGGER stock_movements_immutable
  BEFORE UPDATE OR DELETE ON stock_movements
  FOR EACH ROW EXECUTE FUNCTION stock_movements_forbid_mutation();

-- ... and FIFO cost layers (what is left, at what cost).
CREATE TABLE cost_layers (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id    uuid NOT NULL REFERENCES products (id),
  warehouse_id  uuid NOT NULL REFERENCES warehouses (id),
  movement_id   bigint NOT NULL REFERENCES stock_movements (id),
  received_at   timestamptz NOT NULL,
  unit_cost     numeric(18, 4) NOT NULL CHECK (unit_cost >= 0),
  received_qty  bigint NOT NULL CHECK (received_qty > 0),
  remaining_qty bigint NOT NULL CHECK (remaining_qty >= 0 AND remaining_qty <= received_qty)
);

-- The FIFO scan only ever looks at layers that still have stock, oldest first.
CREATE INDEX cost_layers_open_idx
  ON cost_layers (product_id, warehouse_id, received_at, id)
  WHERE remaining_qty > 0;

-- Which layers each issue consumed: the audit trail behind every cost of goods sold figure.
CREATE TABLE layer_consumptions (
  movement_id bigint NOT NULL REFERENCES stock_movements (id),
  layer_id    bigint NOT NULL REFERENCES cost_layers (id),
  qty         bigint NOT NULL CHECK (qty > 0),
  unit_cost   numeric(18, 4) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (movement_id, layer_id)
);

-- ============================================================================
-- Bill of materials: multi-level, time-versioned
-- ============================================================================
CREATE TABLE bom_lines (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  parent_id    uuid NOT NULL REFERENCES products (id),
  component_id uuid NOT NULL REFERENCES products (id),
  qty_per      numeric(18, 4) NOT NULL CHECK (qty_per > 0),
  valid_during daterange NOT NULL DEFAULT daterange(current_date, NULL, '[)') CHECK (NOT isempty(valid_during)),
  CONSTRAINT bom_no_self_reference CHECK (parent_id <> component_id),
  -- A component can be listed once per parent at any given date: validity periods may not overlap.
  CONSTRAINT bom_no_overlapping_versions
    EXCLUDE USING gist (parent_id WITH =, component_id WITH =, valid_during WITH &&)
);
CREATE INDEX bom_lines_parent_idx ON bom_lines (parent_id);
CREATE INDEX bom_lines_component_idx ON bom_lines (component_id);

-- ============================================================================
-- Forecast output (one latest suggestion per product)
-- ============================================================================
CREATE TABLE reorder_suggestions (
  product_id            uuid PRIMARY KEY REFERENCES products (id),
  computed_at           timestamptz NOT NULL DEFAULT now(),
  model                 text NOT NULL,
  history_days          integer NOT NULL CHECK (history_days > 0),
  horizon_days          integer NOT NULL CHECK (horizon_days > 0),
  avg_daily_demand      numeric(18, 4) NOT NULL CHECK (avg_daily_demand >= 0),
  demand_sigma          numeric(18, 4) NOT NULL CHECK (demand_sigma >= 0),
  lead_time_days        integer NOT NULL CHECK (lead_time_days >= 0),
  service_level         numeric(5, 4) NOT NULL CHECK (service_level > 0 AND service_level < 1),
  safety_stock          integer NOT NULL CHECK (safety_stock >= 0),
  suggested_reorder_point integer NOT NULL CHECK (suggested_reorder_point >= 0),
  forecast              jsonb NOT NULL,
  model_errors          jsonb NOT NULL DEFAULT '{}'::jsonb
);

-- ============================================================================
-- Valuation: one definition, used by the API and by reports.
--   FIFO -> sum of remaining layer value (exact, layer by layer)
--   WAC  -> qty x moving average cost
-- ============================================================================
CREATE VIEW stock_valuation AS
SELECT sl.product_id,
       sl.warehouse_id,
       sl.qty,
       CASE p.costing_method
         WHEN 'FIFO' THEN COALESCE((SELECT sum(cl.remaining_qty * cl.unit_cost)
                                      FROM cost_layers cl
                                     WHERE cl.product_id = sl.product_id
                                       AND cl.warehouse_id = sl.warehouse_id
                                       AND cl.remaining_qty > 0), 0)
         ELSE sl.qty * sl.avg_cost
       END AS value
  FROM stock_levels sl
  JOIN products p ON p.id = sl.product_id;

-- Down Migration
DROP VIEW stock_valuation;
DROP TABLE reorder_suggestions, bom_lines, layer_consumptions, cost_layers, stock_movements, stock_levels, products, warehouses;
DROP FUNCTION stock_movements_forbid_mutation();
