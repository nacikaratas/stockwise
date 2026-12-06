import { randomUUID } from 'node:crypto';
import { Kysely, Selectable, Transaction, sql } from 'kysely';
import {
  BomExplosion,
  BomRequirement,
  BomTreeNode,
  DemandPoint,
  InventoryRepository,
  IssueCommand,
  LayerUse,
  LayerView,
  LowStockItem,
  MovementResult,
  MovementView,
  NewBomLine,
  NewProduct,
  Product,
  ReceiptCommand,
  ReorderSuggestion,
  StockLevelView,
  TransferCommand,
  TransferResult,
  Warehouse,
} from '../../application/ports';
import { MAX_BOM_DEPTH } from '../../domain/bom';
import { formatTicks, toTicks } from '../../domain/costing';
import { DomainError, InsufficientStockError } from '../../domain/errors';
import { daysOfCover, stockStatus } from '../../domain/stock-status';
import { Database, ProductsTable } from './schema';

type Trx = Transaction<Database>;
type Method = 'FIFO' | 'WAC';

const toProduct = (row: Selectable<ProductsTable>): Product => ({
  id: row.id,
  sku: row.sku,
  name: row.name,
  costingMethod: row.costing_method,
  leadTimeDays: row.lead_time_days,
  reorderPoint: row.reorder_point,
});

interface ConsumedLayer {
  id: number;
  take: number;
  unit_cost: string;
  received_at: Date;
}

/** PostgreSQL adapter: all costing arithmetic happens in exact NUMERIC SQL, under row locks. */
export class PgInventoryRepository implements InventoryRepository {
  constructor(private readonly db: Kysely<Database>) {}

  // ------------------------------------------------------------------------------------------
  // Master data
  // ------------------------------------------------------------------------------------------

  async createWarehouse(input: { code: string; name: string }): Promise<Warehouse> {
    return this.db
      .insertInto('warehouses')
      .values(input)
      .returning(['id', 'code', 'name'])
      .executeTakeFirstOrThrow();
  }

  listWarehouses(): Promise<Warehouse[]> {
    return this.db
      .selectFrom('warehouses')
      .select(['id', 'code', 'name'])
      .orderBy('code')
      .execute();
  }

  async createProduct(input: NewProduct): Promise<Product> {
    const row = await this.db
      .insertInto('products')
      .values({
        sku: input.sku,
        name: input.name,
        costing_method: input.costingMethod,
        lead_time_days: input.leadTimeDays,
        reorder_point: input.reorderPoint,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return toProduct(row);
  }

  async listProducts(): Promise<Product[]> {
    const rows = await this.db.selectFrom('products').selectAll().orderBy('sku').execute();
    return rows.map(toProduct);
  }

  async getProduct(id: string): Promise<Product | null> {
    const row = await this.db
      .selectFrom('products')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    return row ? toProduct(row) : null;
  }

  async setReorderPoint(productId: string, reorderPoint: number): Promise<void> {
    await this.db
      .updateTable('products')
      .set({ reorder_point: reorderPoint })
      .where('id', '=', productId)
      .execute();
  }

  // ------------------------------------------------------------------------------------------
  // Movements. Every command: lock the stock_levels row(s) first, then cost, then write the journal.
  // ------------------------------------------------------------------------------------------

  receive(c: ReceiptCommand): Promise<MovementResult> {
    return this.db.transaction().execute(async (trx) => {
      const method = await this.methodOf(trx, c.productId);
      await this.lockLevels(trx, c.productId, [c.warehouseId]);
      return this.receiveInto(trx, method, {
        kind: 'RECEIPT',
        productId: c.productId,
        warehouseId: c.warehouseId,
        qty: c.qty,
        unitCost: c.unitCost,
        occurredAt: c.occurredAt,
        reference: c.reference ?? null,
        transferId: null,
      });
    });
  }

  issue(c: IssueCommand): Promise<MovementResult> {
    return this.db.transaction().execute(async (trx) => {
      const method = await this.methodOf(trx, c.productId);
      const levels = await this.lockLevels(trx, c.productId, [c.warehouseId]);
      const level = levels.get(c.warehouseId) as { qty: number; avg_cost: string };
      if (level.qty < c.qty) throw new InsufficientStockError(c.qty, level.qty);
      const consumed = await this.consume(
        trx,
        method,
        c.productId,
        c.warehouseId,
        c.qty,
        level.avg_cost,
      );
      return this.journalOut(trx, 'ISSUE', c, c.warehouseId, consumed, null, level.qty - c.qty);
    });
  }

  transfer(c: TransferCommand): Promise<TransferResult> {
    return this.db.transaction().execute(async (trx) => {
      const method = await this.methodOf(trx, c.productId);
      // Both rows are locked in a fixed (id) order, so opposite transfers can never deadlock.
      const levels = await this.lockLevels(trx, c.productId, [c.fromWarehouseId, c.toWarehouseId]);
      const from = levels.get(c.fromWarehouseId) as { qty: number; avg_cost: string };
      if (from.qty < c.qty) throw new InsufficientStockError(c.qty, from.qty);

      const transferId = randomUUID();
      const consumed = await this.consume(
        trx,
        method,
        c.productId,
        c.fromWarehouseId,
        c.qty,
        from.avg_cost,
      );
      const out = await this.journalOut(
        trx,
        'TRANSFER_OUT',
        c,
        c.fromWarehouseId,
        consumed,
        transferId,
        from.qty - c.qty,
      );

      const incoming = await this.receiveInto(trx, method, {
        kind: 'TRANSFER_IN',
        productId: c.productId,
        warehouseId: c.toWarehouseId,
        qty: c.qty,
        // WAC: arrives at the source's average. FIFO: movement unit cost is the blended cost of the
        // layers; the layers themselves are re-created below with their original cost and age.
        unitCost: consumed.unitCost,
        totalCost: consumed.totalCost,
        occurredAt: c.occurredAt,
        reference: c.reference ?? null,
        transferId,
        preservedLayers: method === 'FIFO' ? consumed.layers : undefined,
      });
      return { transferId, out, in: incoming };
    });
  }

  // ------------------------------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------------------------------

  private async methodOf(trx: Trx, productId: string): Promise<Method> {
    const row = await trx
      .selectFrom('products')
      .select('costing_method')
      .where('id', '=', productId)
      .executeTakeFirst();
    if (!row) throw new DomainError('NOT_FOUND', `Product ${productId} not found`);
    return row.costing_method;
  }

  /** Creates missing rows (sorted, to keep insert order deterministic) then locks them FOR UPDATE. */
  private async lockLevels(trx: Trx, productId: string, warehouseIds: string[]) {
    const ids = [...new Set(warehouseIds)].sort();
    for (const warehouseId of ids) {
      await sql`INSERT INTO stock_levels (product_id, warehouse_id)
                VALUES (${productId}::uuid, ${warehouseId}::uuid) ON CONFLICT DO NOTHING`.execute(
        trx,
      );
    }
    const { rows } = await sql<{ warehouse_id: string; qty: number; avg_cost: string }>`
      SELECT warehouse_id, qty, avg_cost FROM stock_levels
       WHERE product_id = ${productId}::uuid AND warehouse_id = ANY(${ids}::uuid[])
       ORDER BY warehouse_id
         FOR UPDATE`.execute(trx);
    return new Map(rows.map((r) => [r.warehouse_id, r]));
  }

  private async consume(
    trx: Trx,
    method: Method,
    productId: string,
    warehouseId: string,
    qty: number,
    avgCost: string,
  ): Promise<{ totalCost: string; unitCost: string; layers: LayerUse[] }> {
    if (method === 'WAC') {
      await sql`UPDATE stock_levels SET qty = qty - ${qty}::bigint
                 WHERE product_id = ${productId}::uuid AND warehouse_id = ${warehouseId}::uuid`.execute(
        trx,
      );
      return {
        totalCost: formatTicks(BigInt(qty) * toTicks(avgCost)),
        unitCost: avgCost,
        layers: [],
      };
    }

    // FIFO: one statement. The window function turns "units still to consume" into a per-layer take:
    //   take = LEAST(remaining, GREATEST(qty - (sum of remaining of all OLDER layers), 0))
    const { rows } = await sql<ConsumedLayer>`
      WITH locked AS (
        SELECT id, remaining_qty, unit_cost, received_at
          FROM cost_layers
         WHERE product_id = ${productId}::uuid AND warehouse_id = ${warehouseId}::uuid AND remaining_qty > 0
         ORDER BY received_at, id
           FOR UPDATE
      ), plan AS (
        SELECT id, unit_cost, received_at,
               LEAST(remaining_qty,
                     GREATEST(${qty}::bigint - COALESCE(SUM(remaining_qty)
                         OVER (ORDER BY received_at, id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0), 0))::bigint AS take
          FROM locked
      ), upd AS (
        UPDATE cost_layers l SET remaining_qty = l.remaining_qty - p.take
          FROM plan p
         WHERE l.id = p.id AND p.take > 0
        RETURNING l.id, p.take, p.unit_cost, p.received_at
      )
      SELECT id, take, unit_cost, received_at FROM upd ORDER BY received_at, id`.execute(trx);

    const taken = rows.reduce((sum, r) => sum + r.take, 0);
    if (taken !== qty) {
      throw new Error(`FIFO layers (${taken}) disagree with stock level (${qty}) for ${productId}`);
    }
    await sql`UPDATE stock_levels SET qty = qty - ${qty}::bigint
               WHERE product_id = ${productId}::uuid AND warehouse_id = ${warehouseId}::uuid`.execute(
      trx,
    );
    const total = rows.reduce((sum, r) => sum + BigInt(r.take) * toTicks(r.unit_cost), 0n);
    const layers: LayerUse[] = rows.map((r) => ({
      layerId: r.id,
      qty: r.take,
      unitCost: r.unit_cost,
      receivedAt: r.received_at,
    }));
    return { totalCost: formatTicks(total), unitCost: '', layers };
  }

  private async journalOut(
    trx: Trx,
    kind: 'ISSUE' | 'TRANSFER_OUT',
    c: { productId: string; qty: number; occurredAt: Date; reference?: string },
    warehouseId: string,
    consumed: { totalCost: string; unitCost: string; layers: LayerUse[] },
    transferId: string | null,
    onHandAfter: number,
  ): Promise<MovementResult> {
    const { rows } = await sql<{ id: number; unit_cost: string }>`
      INSERT INTO stock_movements (product_id, warehouse_id, kind, qty, unit_cost, total_cost, transfer_id, reference, occurred_at)
      VALUES (${c.productId}::uuid, ${warehouseId}::uuid, ${kind}, ${c.qty}::bigint,
              ROUND(${consumed.totalCost}::numeric / ${c.qty}::numeric, 4), ${consumed.totalCost}::numeric,
              ${transferId}::uuid, ${c.reference ?? null}, ${c.occurredAt})
      RETURNING id, unit_cost`.execute(trx);
    const movement = rows[0] as { id: number; unit_cost: string };
    for (const use of consumed.layers) {
      await sql`INSERT INTO layer_consumptions (movement_id, layer_id, qty, unit_cost)
                VALUES (${movement.id}, ${use.layerId}, ${use.qty}::bigint, ${use.unitCost}::numeric)`.execute(
        trx,
      );
    }
    return {
      movementId: movement.id,
      kind,
      productId: c.productId,
      warehouseId,
      qty: c.qty,
      unitCost: movement.unit_cost,
      totalCost: consumed.totalCost,
      onHandAfter,
      layersConsumed: consumed.layers,
    };
  }

  private async receiveInto(
    trx: Trx,
    method: Method,
    r: {
      kind: 'RECEIPT' | 'TRANSFER_IN';
      productId: string;
      warehouseId: string;
      qty: number;
      unitCost: string;
      totalCost?: string;
      occurredAt: Date;
      reference: string | null;
      transferId: string | null;
      preservedLayers?: LayerUse[];
    },
  ): Promise<MovementResult> {
    const totalCost = r.totalCost ?? formatTicks(BigInt(r.qty) * toTicks(r.unitCost));
    const { rows } = await sql<{ id: number; unit_cost: string }>`
      INSERT INTO stock_movements (product_id, warehouse_id, kind, qty, unit_cost, total_cost, transfer_id, reference, occurred_at)
      VALUES (${r.productId}::uuid, ${r.warehouseId}::uuid, ${r.kind}, ${r.qty}::bigint,
              ROUND(${totalCost}::numeric / ${r.qty}::numeric, 4), ${totalCost}::numeric,
              ${r.transferId}::uuid, ${r.reference}, ${r.occurredAt})
      RETURNING id, unit_cost`.execute(trx);
    const movement = rows[0] as { id: number; unit_cost: string };

    let onHandAfter: number;
    if (method === 'FIFO') {
      const layers = r.preservedLayers ?? [
        { layerId: 0, qty: r.qty, unitCost: r.unitCost, receivedAt: r.occurredAt },
      ];
      for (const layer of layers) {
        await sql`INSERT INTO cost_layers (product_id, warehouse_id, movement_id, received_at, unit_cost, received_qty, remaining_qty)
                  VALUES (${r.productId}::uuid, ${r.warehouseId}::uuid, ${movement.id}, ${layer.receivedAt},
                          ${layer.unitCost}::numeric, ${layer.qty}::bigint, ${layer.qty}::bigint)`.execute(
          trx,
        );
      }
      const res = await sql<{ qty: number }>`
        UPDATE stock_levels SET qty = qty + ${r.qty}::bigint
         WHERE product_id = ${r.productId}::uuid AND warehouse_id = ${r.warehouseId}::uuid RETURNING qty`.execute(
        trx,
      );
      onHandAfter = (res.rows[0] as { qty: number }).qty;
    } else {
      // Moving weighted average. In an UPDATE every right-hand side sees the OLD row.
      const res = await sql<{ qty: number }>`
        UPDATE stock_levels
           SET avg_cost = ROUND((qty * avg_cost + ${r.qty}::bigint * ${r.unitCost}::numeric) / (qty + ${r.qty}::bigint), 4),
               qty = qty + ${r.qty}::bigint
         WHERE product_id = ${r.productId}::uuid AND warehouse_id = ${r.warehouseId}::uuid RETURNING qty`.execute(
        trx,
      );
      onHandAfter = (res.rows[0] as { qty: number }).qty;
    }
    return {
      movementId: movement.id,
      kind: r.kind,
      productId: r.productId,
      warehouseId: r.warehouseId,
      qty: r.qty,
      unitCost: movement.unit_cost,
      totalCost,
      onHandAfter,
      layersConsumed: [],
    };
  }

  // ------------------------------------------------------------------------------------------
  // Reads
  // ------------------------------------------------------------------------------------------

  async stockLevels(productId?: string): Promise<StockLevelView[]> {
    const { rows } = await sql<{
      product_id: string;
      sku: string;
      name: string;
      costing_method: Method;
      warehouse_id: string;
      code: string;
      qty: number;
      avg_cost: string;
      value: string;
    }>`
      SELECT v.product_id, p.sku, p.name, p.costing_method, v.warehouse_id, w.code, v.qty,
             CASE WHEN v.qty > 0 THEN ROUND(v.value / v.qty, 4) ELSE 0 END AS avg_cost,
             ROUND(v.value, 4) AS value
        FROM stock_valuation v
        JOIN products p ON p.id = v.product_id
        JOIN warehouses w ON w.id = v.warehouse_id
       WHERE (${productId ?? null}::uuid IS NULL OR v.product_id = ${productId ?? null}::uuid)
       ORDER BY p.sku, w.code`.execute(this.db);
    return rows.map((r) => ({
      productId: r.product_id,
      sku: r.sku,
      productName: r.name,
      costingMethod: r.costing_method,
      warehouseId: r.warehouse_id,
      warehouseCode: r.code,
      qty: r.qty,
      avgCost: r.avg_cost,
      value: r.value,
    }));
  }

  async layers(productId: string, warehouseId?: string): Promise<LayerView[]> {
    const { rows } = await sql<{
      id: number;
      warehouse_id: string;
      code: string;
      received_at: Date;
      unit_cost: string;
      received_qty: number;
      remaining_qty: number;
      value: string;
      cumulative: number;
    }>`
      SELECT cl.id, cl.warehouse_id, w.code, cl.received_at, cl.unit_cost, cl.received_qty, cl.remaining_qty,
             ROUND(cl.remaining_qty * cl.unit_cost, 4) AS value,
             SUM(cl.remaining_qty) OVER (PARTITION BY cl.warehouse_id ORDER BY cl.received_at, cl.id)::bigint AS cumulative
        FROM cost_layers cl JOIN warehouses w ON w.id = cl.warehouse_id
       WHERE cl.product_id = ${productId}::uuid AND cl.remaining_qty > 0
         AND (${warehouseId ?? null}::uuid IS NULL OR cl.warehouse_id = ${warehouseId ?? null}::uuid)
       ORDER BY w.code, cl.received_at, cl.id`.execute(this.db);
    return rows.map((r) => ({
      id: r.id,
      warehouseId: r.warehouse_id,
      warehouseCode: r.code,
      receivedAt: r.received_at,
      unitCost: r.unit_cost,
      receivedQty: r.received_qty,
      remainingQty: r.remaining_qty,
      value: r.value,
      cumulativeQty: r.cumulative,
    }));
  }

  async movements(productId: string, limit: number): Promise<MovementView[]> {
    const { rows } = await sql<{
      id: number;
      kind: MovementView['kind'];
      warehouse_id: string;
      code: string;
      qty: number;
      unit_cost: string;
      total_cost: string;
      transfer_id: string | null;
      reference: string | null;
      occurred_at: Date;
    }>`
      SELECT m.id, m.kind, m.warehouse_id, w.code, m.qty, m.unit_cost, m.total_cost, m.transfer_id, m.reference, m.occurred_at
        FROM stock_movements m JOIN warehouses w ON w.id = m.warehouse_id
       WHERE m.product_id = ${productId}::uuid
       ORDER BY m.id DESC LIMIT ${limit}`.execute(this.db);
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      warehouseId: r.warehouse_id,
      warehouseCode: r.code,
      qty: r.qty,
      unitCost: r.unit_cost,
      totalCost: r.total_cost,
      transferId: r.transfer_id,
      reference: r.reference,
      occurredAt: r.occurred_at,
    }));
  }

  // ------------------------------------------------------------------------------------------
  // Bill of materials
  // ------------------------------------------------------------------------------------------

  async addBomLine(line: NewBomLine): Promise<{ id: number }> {
    return this.db.transaction().execute(async (trx) => {
      // Would the new edge close a loop? Walk everything below the component; UNION (not ALL) also
      // makes the walk itself terminate on pre-existing bad data.
      const { rows: loop } = await sql`
        WITH RECURSIVE below AS (
          SELECT component_id FROM bom_lines WHERE parent_id = ${line.componentId}::uuid
          UNION
          SELECT b.component_id FROM below d JOIN bom_lines b ON b.parent_id = d.component_id
        )
        SELECT 1 FROM below WHERE component_id = ${line.parentId}::uuid`.execute(trx);
      if (loop.length > 0) {
        throw new DomainError(
          'BOM_CYCLE',
          'This line would create a cycle in the bill of materials',
          {
            parentId: line.parentId,
            componentId: line.componentId,
          },
        );
      }
      const { rows } = await sql<{ id: number }>`
        INSERT INTO bom_lines (parent_id, component_id, qty_per, valid_during)
        VALUES (${line.parentId}::uuid, ${line.componentId}::uuid, ${line.qtyPer}::numeric,
                daterange(COALESCE(${line.validFrom ?? null}::date, current_date), ${line.validTo ?? null}::date, '[)'))
        RETURNING id`.execute(trx);
      return rows[0] as { id: number };
    });
  }

  async explodeBom(productId: string, quantity: number, asOf: string): Promise<BomExplosion> {
    // Recursive CTE: walk the product structure level by level, multiplying quantities down the tree.
    // The path array is the cycle guard; the depth cap is a second belt.
    const tree = sql`
      WITH RECURSIVE tree AS (
        SELECT b.parent_id, b.component_id, b.qty_per * ${quantity}::numeric AS qty, 1 AS depth,
               ARRAY[${productId}::uuid, b.component_id] AS path
          FROM bom_lines b
         WHERE b.parent_id = ${productId}::uuid AND b.valid_during @> ${asOf}::date
        UNION ALL
        SELECT b.parent_id, b.component_id, t.qty * b.qty_per, t.depth + 1, t.path || b.component_id
          FROM tree t
          JOIN bom_lines b ON b.parent_id = t.component_id AND b.valid_during @> ${asOf}::date
         WHERE b.component_id <> ALL (t.path) AND t.depth < ${MAX_BOM_DEPTH}
      )`;

    const nodes = await sql<{
      parent_id: string;
      parent_sku: string;
      component_id: string;
      sku: string;
      name: string;
      depth: number;
      qty: string;
      is_leaf: boolean;
      path: string[];
    }>`
      ${tree}
      SELECT t.parent_id, pp.sku AS parent_sku, t.component_id, pc.sku, pc.name, t.depth, t.qty::text AS qty,
             NOT EXISTS (SELECT 1 FROM bom_lines x WHERE x.parent_id = t.component_id AND x.valid_during @> ${asOf}::date) AS is_leaf,
             t.path
        FROM tree t
        JOIN products pc ON pc.id = t.component_id
        JOIN products pp ON pp.id = t.parent_id`.execute(this.db);

    const skuOf = new Map<string, string>([[productId, '']]);
    for (const n of nodes.rows) skuOf.set(n.component_id, n.sku);
    const sortKey = (path: string[]): string => path.map((id) => skuOf.get(id) ?? id).join('/');
    const treeNodes: BomTreeNode[] = nodes.rows
      .map((n) => ({
        parentId: n.parent_id,
        parentSku: n.parent_sku,
        componentId: n.component_id,
        sku: n.sku,
        name: n.name,
        depth: n.depth,
        qty: n.qty,
        isLeaf: n.is_leaf,
        path: n.path,
      }))
      .sort((a, b) => sortKey(a.path).localeCompare(sortKey(b.path)));

    const leaves = await sql<{
      component_id: string;
      sku: string;
      name: string;
      qty: string;
      on_hand: number;
      shortage: string;
      unit_cost: string | null;
      cost: string | null;
    }>`
      ${tree}, leaves AS (
        SELECT t.component_id, SUM(t.qty) AS qty
          FROM tree t
         WHERE NOT EXISTS (SELECT 1 FROM bom_lines x WHERE x.parent_id = t.component_id AND x.valid_during @> ${asOf}::date)
         GROUP BY t.component_id
      ), valuation AS (
        SELECT product_id, SUM(qty) AS on_hand, SUM(value) AS value FROM stock_valuation GROUP BY product_id
      )
      SELECT l.component_id, p.sku, p.name, l.qty::text AS qty, COALESCE(v.on_hand, 0)::bigint AS on_hand,
             GREATEST(l.qty - COALESCE(v.on_hand, 0), 0)::text AS shortage,
             CASE WHEN v.on_hand > 0 THEN ROUND(v.value / v.on_hand, 4)::text END AS unit_cost,
             CASE WHEN v.on_hand > 0 THEN ROUND(l.qty * v.value / v.on_hand, 4)::text END AS cost
        FROM leaves l
        JOIN products p ON p.id = l.component_id
        LEFT JOIN valuation v ON v.product_id = l.component_id
       ORDER BY p.sku`.execute(this.db);

    const requirements: BomRequirement[] = leaves.rows.map((r) => ({
      componentId: r.component_id,
      sku: r.sku,
      name: r.name,
      qty: r.qty,
      onHand: r.on_hand,
      shortage: r.shortage,
      unitCost: r.unit_cost,
      cost: r.cost,
    }));
    const rolled = requirements.reduce((sum, r) => sum + (r.cost ? toTicks(r.cost) : 0n), 0n);
    return {
      productId,
      quantity,
      asOf,
      tree: treeNodes,
      requirements,
      rolledUpCost: formatTicks(rolled),
      missingCost: requirements.some((r) => r.cost === null),
    };
  }

  // ------------------------------------------------------------------------------------------
  // Alerts + forecasting
  // ------------------------------------------------------------------------------------------

  async lowStock(): Promise<LowStockItem[]> {
    const { rows } = await sql<{
      id: string;
      sku: string;
      name: string;
      reorder_point: number;
      on_hand: number;
      avg_daily_demand: string | null;
      suggested: number | null;
    }>`
      SELECT p.id, p.sku, p.name, p.reorder_point, COALESCE(SUM(sl.qty), 0)::bigint AS on_hand,
             rs.avg_daily_demand, rs.suggested_reorder_point AS suggested
        FROM products p
        LEFT JOIN stock_levels sl ON sl.product_id = p.id
        LEFT JOIN reorder_suggestions rs ON rs.product_id = p.id
       WHERE p.reorder_point > 0
       GROUP BY p.id, rs.product_id
      HAVING COALESCE(SUM(sl.qty), 0) <= p.reorder_point
       ORDER BY p.sku`.execute(this.db);
    return rows.map((r) => {
      const demand = r.avg_daily_demand === null ? null : Number(r.avg_daily_demand);
      return {
        productId: r.id,
        sku: r.sku,
        name: r.name,
        onHand: r.on_hand,
        reorderPoint: r.reorder_point,
        status: stockStatus(r.on_hand, r.reorder_point),
        avgDailyDemand: demand,
        daysOfCover: demand === null ? null : daysOfCover(r.on_hand, demand),
        suggestedReorderPoint: r.suggested,
      };
    });
  }

  async demandHistory(productId: string, from: string, to: string): Promise<DemandPoint[]> {
    // Gap-filled daily demand: generate_series gives every day, the LEFT JOIN adds zero-demand days.
    const { rows } = await sql<{ date: string; quantity: number }>`
      SELECT g.d::date::text AS date, COALESCE(SUM(m.qty), 0)::bigint AS quantity
        FROM generate_series(${from}::date, ${to}::date, interval '1 day') AS g(d)
        LEFT JOIN stock_movements m
               ON m.kind = 'ISSUE' AND m.product_id = ${productId}::uuid
              AND m.occurred_at >= (g.d AT TIME ZONE 'UTC')
              AND m.occurred_at <  ((g.d + interval '1 day') AT TIME ZONE 'UTC')
       GROUP BY g.d ORDER BY g.d`.execute(this.db);
    return rows;
  }

  async saveSuggestion(s: ReorderSuggestion): Promise<void> {
    await sql`
      INSERT INTO reorder_suggestions (product_id, computed_at, model, history_days, horizon_days, avg_daily_demand,
                                       demand_sigma, lead_time_days, service_level, safety_stock,
                                       suggested_reorder_point, forecast, model_errors)
      VALUES (${s.productId}::uuid, ${s.computedAt}, ${s.model}, ${s.historyDays}, ${s.horizonDays},
              ${s.avgDailyDemand}::numeric, ${s.demandSigma}::numeric, ${s.leadTimeDays}, ${s.serviceLevel}::numeric,
              ${s.safetyStock}, ${s.suggestedReorderPoint}, ${JSON.stringify(s.forecast)}::jsonb,
              ${JSON.stringify(s.modelErrors)}::jsonb)
      ON CONFLICT (product_id) DO UPDATE SET
              computed_at = EXCLUDED.computed_at, model = EXCLUDED.model, history_days = EXCLUDED.history_days,
              horizon_days = EXCLUDED.horizon_days, avg_daily_demand = EXCLUDED.avg_daily_demand,
              demand_sigma = EXCLUDED.demand_sigma, lead_time_days = EXCLUDED.lead_time_days,
              service_level = EXCLUDED.service_level, safety_stock = EXCLUDED.safety_stock,
              suggested_reorder_point = EXCLUDED.suggested_reorder_point, forecast = EXCLUDED.forecast,
              model_errors = EXCLUDED.model_errors`.execute(this.db);
  }

  async getSuggestion(productId: string): Promise<ReorderSuggestion | null> {
    const { rows } = await sql<{
      computed_at: Date;
      model: string;
      history_days: number;
      horizon_days: number;
      avg_daily_demand: string;
      demand_sigma: string;
      lead_time_days: number;
      service_level: string;
      safety_stock: number;
      suggested_reorder_point: number;
      forecast: DemandPoint[];
      model_errors: Record<string, number>;
      current_reorder_point: number;
    }>`
      SELECT rs.*, p.reorder_point AS current_reorder_point
        FROM reorder_suggestions rs JOIN products p ON p.id = rs.product_id
       WHERE rs.product_id = ${productId}::uuid`.execute(this.db);
    const r = rows[0];
    if (!r) return null;
    return {
      productId,
      computedAt: r.computed_at,
      model: r.model,
      historyDays: r.history_days,
      horizonDays: r.horizon_days,
      avgDailyDemand: Number(r.avg_daily_demand),
      demandSigma: Number(r.demand_sigma),
      leadTimeDays: r.lead_time_days,
      serviceLevel: Number(r.service_level),
      safetyStock: r.safety_stock,
      suggestedReorderPoint: r.suggested_reorder_point,
      currentReorderPoint: r.current_reorder_point,
      forecast: r.forecast,
      modelErrors: r.model_errors,
    };
  }
}
