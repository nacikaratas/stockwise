import { StockStatus } from '../domain/stock-status';

export type CostingMethod = 'FIFO' | 'WAC';

export interface Clock {
  now(): Date;
}

export interface Warehouse {
  id: string;
  code: string;
  name: string;
}

export interface Product {
  id: string;
  sku: string;
  name: string;
  costingMethod: CostingMethod;
  leadTimeDays: number;
  reorderPoint: number;
}

export interface NewProduct {
  sku: string;
  name: string;
  costingMethod: CostingMethod;
  leadTimeDays: number;
  reorderPoint: number;
}

export interface ReceiptCommand {
  productId: string;
  warehouseId: string;
  qty: number;
  /** Decimal string with up to 4 fraction digits. */
  unitCost: string;
  occurredAt: Date;
  reference?: string;
}

export interface IssueCommand {
  productId: string;
  warehouseId: string;
  qty: number;
  occurredAt: Date;
  reference?: string;
}

export interface TransferCommand {
  productId: string;
  fromWarehouseId: string;
  toWarehouseId: string;
  qty: number;
  occurredAt: Date;
  reference?: string;
}

export interface LayerUse {
  layerId: number;
  qty: number;
  unitCost: string;
  receivedAt: Date;
}

export interface MovementResult {
  movementId: number;
  kind: 'RECEIPT' | 'ISSUE' | 'TRANSFER_OUT' | 'TRANSFER_IN';
  productId: string;
  warehouseId: string;
  qty: number;
  unitCost: string;
  totalCost: string;
  onHandAfter: number;
  /** FIFO issues/transfers: which layers were consumed, oldest first. */
  layersConsumed: LayerUse[];
}

export interface TransferResult {
  transferId: string;
  out: MovementResult;
  in: MovementResult;
}

export interface StockLevelView {
  productId: string;
  sku: string;
  productName: string;
  costingMethod: CostingMethod;
  warehouseId: string;
  warehouseCode: string;
  qty: number;
  avgCost: string;
  value: string;
}

export interface LayerView {
  id: number;
  warehouseId: string;
  warehouseCode: string;
  receivedAt: Date;
  unitCost: string;
  receivedQty: number;
  remainingQty: number;
  value: string;
  /** Running total of remaining units in FIFO order (window function). */
  cumulativeQty: number;
}

export interface MovementView {
  id: number;
  kind: MovementResult['kind'];
  warehouseId: string;
  warehouseCode: string;
  qty: number;
  unitCost: string;
  totalCost: string;
  transferId: string | null;
  reference: string | null;
  occurredAt: Date;
}

export interface NewBomLine {
  parentId: string;
  componentId: string;
  /** Decimal string, up to 4 fraction digits. */
  qtyPer: string;
  validFrom?: string;
  validTo?: string;
}

export interface BomTreeNode {
  parentId: string;
  parentSku: string;
  componentId: string;
  sku: string;
  name: string;
  depth: number;
  qty: string;
  isLeaf: boolean;
  path: string[];
}

export interface BomRequirement {
  componentId: string;
  sku: string;
  name: string;
  qty: string;
  onHand: number;
  shortage: string;
  unitCost: string | null;
  cost: string | null;
}

export interface BomExplosion {
  productId: string;
  quantity: number;
  asOf: string;
  tree: BomTreeNode[];
  requirements: BomRequirement[];
  /** Cost of raw materials at current valuation; null parts mean a component has no stock/cost yet. */
  rolledUpCost: string;
  missingCost: boolean;
}

export interface LowStockItem {
  productId: string;
  sku: string;
  name: string;
  onHand: number;
  reorderPoint: number;
  status: StockStatus;
  avgDailyDemand: number | null;
  daysOfCover: number | null;
  suggestedReorderPoint: number | null;
}

export interface DemandPoint {
  date: string;
  quantity: number;
}

export interface ReorderSuggestion {
  productId: string;
  computedAt: Date;
  model: string;
  historyDays: number;
  horizonDays: number;
  avgDailyDemand: number;
  demandSigma: number;
  leadTimeDays: number;
  serviceLevel: number;
  safetyStock: number;
  suggestedReorderPoint: number;
  currentReorderPoint: number;
  forecast: DemandPoint[];
  modelErrors: Record<string, number>;
}

export interface InventoryRepository {
  createWarehouse(input: { code: string; name: string }): Promise<Warehouse>;
  listWarehouses(): Promise<Warehouse[]>;
  createProduct(input: NewProduct): Promise<Product>;
  listProducts(): Promise<Product[]>;
  getProduct(id: string): Promise<Product | null>;
  setReorderPoint(productId: string, reorderPoint: number): Promise<void>;

  receive(command: ReceiptCommand): Promise<MovementResult>;
  issue(command: IssueCommand): Promise<MovementResult>;
  transfer(command: TransferCommand): Promise<TransferResult>;

  stockLevels(productId?: string): Promise<StockLevelView[]>;
  layers(productId: string, warehouseId?: string): Promise<LayerView[]>;
  movements(productId: string, limit: number): Promise<MovementView[]>;

  addBomLine(line: NewBomLine): Promise<{ id: number }>;
  explodeBom(productId: string, quantity: number, asOf: string): Promise<BomExplosion>;

  lowStock(): Promise<LowStockItem[]>;
  demandHistory(productId: string, from: string, to: string): Promise<DemandPoint[]>;
  saveSuggestion(suggestion: ReorderSuggestion): Promise<void>;
  getSuggestion(productId: string): Promise<ReorderSuggestion | null>;
}

export interface ForecastRequest {
  history: DemandPoint[];
  horizonDays: number;
  leadTimeDays: number;
  serviceLevel: number;
}

export interface ForecastResponse {
  model: string;
  forecast: DemandPoint[];
  avgDailyDemand: number;
  demandSigma: number;
  safetyStock: number;
  reorderPoint: number;
  modelErrors: Record<string, number>;
}

/** Outbound port to the Python forecasting microservice. */
export interface ForecastClient {
  forecast(request: ForecastRequest): Promise<ForecastResponse>;
}
