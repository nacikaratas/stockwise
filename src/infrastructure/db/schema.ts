import { ColumnType, Generated } from 'kysely';

/** NUMERIC columns come back from pg as strings (exact); they are never parsed to float on the way. */
type Numeric = ColumnType<string, string | number, string | number>;
type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;

export interface WarehousesTable {
  id: Generated<string>;
  code: string;
  name: string;
  created_at: Generated<Date>;
}

export interface ProductsTable {
  id: Generated<string>;
  sku: string;
  name: string;
  costing_method: 'FIFO' | 'WAC';
  lead_time_days: number;
  reorder_point: number;
  created_at: Generated<Date>;
}

export interface StockLevelsTable {
  product_id: string;
  warehouse_id: string;
  qty: number;
  avg_cost: Numeric;
}

export interface StockMovementsTable {
  id: Generated<number>;
  product_id: string;
  warehouse_id: string;
  kind: 'RECEIPT' | 'ISSUE' | 'TRANSFER_OUT' | 'TRANSFER_IN';
  qty: number;
  unit_cost: Numeric;
  total_cost: Numeric;
  transfer_id: string | null;
  reference: string | null;
  occurred_at: Timestamp;
}

export interface CostLayersTable {
  id: Generated<number>;
  product_id: string;
  warehouse_id: string;
  movement_id: number;
  received_at: Timestamp;
  unit_cost: Numeric;
  received_qty: number;
  remaining_qty: number;
}

export interface LayerConsumptionsTable {
  movement_id: number;
  layer_id: number;
  qty: number;
  unit_cost: Numeric;
}

export interface BomLinesTable {
  id: Generated<number>;
  parent_id: string;
  component_id: string;
  qty_per: Numeric;
  valid_during: string;
}

export interface ReorderSuggestionsTable {
  product_id: string;
  computed_at: Timestamp;
  model: string;
  history_days: number;
  horizon_days: number;
  avg_daily_demand: Numeric;
  demand_sigma: Numeric;
  lead_time_days: number;
  service_level: Numeric;
  safety_stock: number;
  suggested_reorder_point: number;
  forecast: unknown;
  model_errors: unknown;
}

export interface Database {
  warehouses: WarehousesTable;
  products: ProductsTable;
  stock_levels: StockLevelsTable;
  stock_movements: StockMovementsTable;
  cost_layers: CostLayersTable;
  layer_consumptions: LayerConsumptionsTable;
  bom_lines: BomLinesTable;
  reorder_suggestions: ReorderSuggestionsTable;
}
