import { sql } from 'kysely';
import { InsufficientStockError } from '../../src/domain/errors';
import { TestDb, startTestDb } from '../support/env';

describe('costing against PostgreSQL', () => {
  let t: TestDb;
  let main: string;
  let east: string;
  const day = (n: number) => new Date(Date.UTC(2026, 0, n));

  async function product(sku: string, costingMethod: 'FIFO' | 'WAC') {
    return (
      await t.repository.createProduct({
        sku,
        name: sku,
        costingMethod,
        leadTimeDays: 5,
        reorderPoint: 0,
      })
    ).id;
  }

  beforeAll(async () => {
    t = await startTestDb();
    main = (await t.repository.createWarehouse({ code: 'MAIN', name: 'Main' })).id;
    east = (await t.repository.createWarehouse({ code: 'EAST', name: 'East' })).id;
  });
  afterAll(() => t.stop());

  it('FIFO: issues across layers at each layer cost (window function)', async () => {
    const p = await product('FIFO-1', 'FIFO');
    await t.inventory.receive({
      productId: p,
      warehouseId: main,
      qty: 10,
      unitCost: '2.00',
      occurredAt: day(1),
    });
    await t.inventory.receive({
      productId: p,
      warehouseId: main,
      qty: 10,
      unitCost: '3.00',
      occurredAt: day(2),
    });
    await t.inventory.receive({
      productId: p,
      warehouseId: main,
      qty: 10,
      unitCost: '4.00',
      occurredAt: day(3),
    });

    const issue = await t.inventory.issue({ productId: p, warehouseId: main, qty: 15 });
    expect(issue.totalCost).toBe('35.0000');
    expect(issue.layersConsumed.map((l) => [l.qty, l.unitCost])).toEqual([
      [10, '2.0000'],
      [5, '3.0000'],
    ]);
    expect(issue.onHandAfter).toBe(15);

    const layers = await t.repository.layers(p);
    expect(layers.map((l) => [l.remainingQty, l.cumulativeQty])).toEqual([
      [5, 5],
      [10, 15],
    ]);
    const [level] = await t.repository.stockLevels(p);
    expect(level).toMatchObject({ qty: 15, value: '55.0000', avgCost: '3.6667' });
  });

  it('FIFO: a backdated receipt slots in by age, not by arrival order', async () => {
    const p = await product('FIFO-2', 'FIFO');
    await t.inventory.receive({
      productId: p,
      warehouseId: main,
      qty: 5,
      unitCost: '9.00',
      occurredAt: day(10),
    });
    await t.inventory.receive({
      productId: p,
      warehouseId: main,
      qty: 5,
      unitCost: '1.00',
      occurredAt: day(5),
    });
    const issue = await t.inventory.issue({ productId: p, warehouseId: main, qty: 5 });
    expect(issue.totalCost).toBe('5.0000');
  });

  it('WAC: moving average over receipts, issues at the average', async () => {
    const p = await product('WAC-1', 'WAC');
    await t.inventory.receive({ productId: p, warehouseId: main, qty: 10, unitCost: '2.00' });
    await t.inventory.receive({ productId: p, warehouseId: main, qty: 30, unitCost: '4.00' });
    const issue = await t.inventory.issue({ productId: p, warehouseId: main, qty: 10 });
    expect(issue).toMatchObject({ unitCost: '3.5000', totalCost: '35.0000', onHandAfter: 30 });
    const [level] = await t.repository.stockLevels(p);
    expect(level).toMatchObject({ qty: 30, avgCost: '3.5000', value: '105.0000' });
  });

  it('rejects overdrafts with INSUFFICIENT_STOCK and leaves everything untouched', async () => {
    const p = await product('FIFO-3', 'FIFO');
    await t.inventory.receive({ productId: p, warehouseId: main, qty: 3, unitCost: '1.00' });
    await expect(
      t.inventory.issue({ productId: p, warehouseId: main, qty: 4 }),
    ).rejects.toBeInstanceOf(InsufficientStockError);
    expect((await t.repository.stockLevels(p))[0]?.qty).toBe(3);
    expect(await t.repository.movements(p, 10)).toHaveLength(1);
  });

  it('transfer (FIFO) carries each layer cost and age to the destination', async () => {
    const p = await product('FIFO-4', 'FIFO');
    await t.inventory.receive({
      productId: p,
      warehouseId: main,
      qty: 4,
      unitCost: '2.00',
      occurredAt: day(1),
    });
    await t.inventory.receive({
      productId: p,
      warehouseId: main,
      qty: 4,
      unitCost: '5.00',
      occurredAt: day(2),
    });
    const tr = await t.inventory.transfer({
      productId: p,
      fromWarehouseId: main,
      toWarehouseId: east,
      qty: 6,
    });
    expect(tr.out.totalCost).toBe('18.0000'); // 4 x 2 + 2 x 5
    expect(tr.in.totalCost).toBe('18.0000');

    const eastLayers = await t.repository.layers(p, east);
    expect(eastLayers.map((l) => [l.remainingQty, l.unitCost, l.receivedAt.toISOString()])).toEqual(
      [
        [4, '2.0000', day(1).toISOString()],
        [2, '5.0000', day(2).toISOString()],
      ],
    );
    const levels = await t.repository.stockLevels(p);
    expect(levels.map((l) => [l.warehouseCode, l.qty, l.value])).toEqual([
      ['EAST', 6, '18.0000'],
      ['MAIN', 2, '10.0000'],
    ]);
  });

  it('transfer (WAC) arrives at the source average and re-blends the destination', async () => {
    const p = await product('WAC-2', 'WAC');
    await t.inventory.receive({ productId: p, warehouseId: main, qty: 10, unitCost: '6.00' });
    await t.inventory.receive({ productId: p, warehouseId: east, qty: 10, unitCost: '2.00' });
    await t.inventory.transfer({
      productId: p,
      fromWarehouseId: main,
      toWarehouseId: east,
      qty: 10,
    });
    const levels = Object.fromEntries(
      (await t.repository.stockLevels(p)).map((l) => [l.warehouseCode, l]),
    );
    expect(levels.MAIN).toMatchObject({ qty: 0, value: '0.0000' });
    expect(levels.EAST).toMatchObject({ qty: 20, avgCost: '4.0000', value: '80.0000' });
  });

  it('a failed transfer rolls back completely', async () => {
    const p = await product('FIFO-5', 'FIFO');
    await t.inventory.receive({ productId: p, warehouseId: main, qty: 2, unitCost: '1.00' });
    await expect(
      t.inventory.transfer({ productId: p, fromWarehouseId: main, toWarehouseId: east, qty: 3 }),
    ).rejects.toBeInstanceOf(InsufficientStockError);
    expect((await t.repository.stockLevels(p)).map((l) => [l.warehouseCode, l.qty])).toEqual([
      ['MAIN', 2],
    ]);
  });

  describe('database-level guarantees (the app cannot bypass them)', () => {
    it('movements are append-only', async () => {
      const p = await product('IMM-1', 'FIFO');
      const r = await t.inventory.receive({
        productId: p,
        warehouseId: main,
        qty: 1,
        unitCost: '1.00',
      });
      await expect(
        sql`UPDATE stock_movements SET qty = 99 WHERE id = ${r.movementId}`.execute(t.db),
      ).rejects.toThrow(/append-only/);
      await expect(
        sql`DELETE FROM stock_movements WHERE id = ${r.movementId}`.execute(t.db),
      ).rejects.toThrow(/append-only/);
    });

    it('stock can never go negative, even through raw SQL', async () => {
      const p = await product('CHK-1', 'WAC');
      await t.inventory.receive({ productId: p, warehouseId: main, qty: 1, unitCost: '1.00' });
      await expect(
        sql`UPDATE stock_levels SET qty = qty - 5 WHERE product_id = ${p}::uuid`.execute(t.db),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('layers cannot be over-consumed or have negative cost', async () => {
      const p = await product('CHK-2', 'FIFO');
      await t.inventory.receive({ productId: p, warehouseId: main, qty: 2, unitCost: '1.00' });
      await expect(
        sql`UPDATE cost_layers SET remaining_qty = 5 WHERE product_id = ${p}::uuid`.execute(t.db),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        t.inventory.receive({ productId: p, warehouseId: main, qty: 1, unitCost: '-1' }),
      ).rejects.toBeDefined();
    });

    it('unknown product or warehouse is a clean error', async () => {
      await expect(
        t.inventory.receive({
          productId: '00000000-0000-4000-8000-000000000000',
          warehouseId: main,
          qty: 1,
          unitCost: '1',
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });
});
