import { TestDb, startTestDb } from '../support/env';

describe('concurrency (real PostgreSQL, parallel connections)', () => {
  let t: TestDb;
  let a: string;
  let b: string;

  beforeAll(async () => {
    t = await startTestDb();
    a = (await t.repository.createWarehouse({ code: 'AAA', name: 'A' })).id;
    b = (await t.repository.createWarehouse({ code: 'BBB', name: 'B' })).id;
  });
  afterAll(() => t.stop());

  const product = async (sku: string, costingMethod: 'FIFO' | 'WAC') =>
    (
      await t.repository.createProduct({
        sku,
        name: sku,
        costingMethod,
        leadTimeDays: 1,
        reorderPoint: 0,
      })
    ).id;

  it('100 parallel issues against 60 units: exactly 60 succeed, nothing is oversold (FIFO)', async () => {
    const p = await product('RACE-FIFO', 'FIFO');
    for (let i = 1; i <= 6; i++) {
      await t.inventory.receive({
        productId: p,
        warehouseId: a,
        qty: 10,
        unitCost: String(i),
        occurredAt: new Date(Date.UTC(2026, 0, i)),
      });
    }
    const results = await Promise.allSettled(
      Array.from({ length: 100 }, () =>
        t.inventory.issue({ productId: p, warehouseId: a, qty: 1 }),
      ),
    );
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    const rejected = results.filter(
      (r) =>
        r.status === 'rejected' && (r.reason as { code?: string }).code === 'INSUFFICIENT_STOCK',
    ).length;
    expect(ok).toBe(60);
    expect(rejected).toBe(40);

    expect(await t.repository.layers(p)).toHaveLength(0);
    const [level] = await t.repository.stockLevels(p);
    expect(level).toMatchObject({ qty: 0, value: '0.0000' });

    // Cost of goods sold must equal what was bought: 10 x (1+2+...+6) = 210, whichever order issues ran.
    const sold = (await t.repository.movements(p, 500)).filter((m) => m.kind === 'ISSUE');
    expect(sold).toHaveLength(60);
    const cogs = sold.reduce((s, m) => s + Number(m.totalCost), 0);
    expect(cogs).toBeCloseTo(210, 4);
  });

  it('parallel receipts and issues on a WAC product keep qty consistent', async () => {
    const p = await product('RACE-WAC', 'WAC');
    await t.inventory.receive({ productId: p, warehouseId: a, qty: 50, unitCost: '10' });
    await Promise.all([
      ...Array.from({ length: 30 }, () =>
        t.inventory.receive({ productId: p, warehouseId: a, qty: 2, unitCost: '20' }),
      ),
      ...Array.from({ length: 30 }, () =>
        t.inventory.issue({ productId: p, warehouseId: a, qty: 1 }),
      ),
    ]);
    const [level] = await t.repository.stockLevels(p);
    expect(level?.qty).toBe(50 + 60 - 30);
    const avg = Number(level?.avgCost);
    expect(avg).toBeGreaterThanOrEqual(10);
    expect(avg).toBeLessThanOrEqual(20);
  });

  it('opposing transfers (A->B and B->A, 40 each) finish without deadlock and conserve stock', async () => {
    const p = await product('RACE-XFER', 'FIFO');
    await t.inventory.receive({ productId: p, warehouseId: a, qty: 100, unitCost: '3' });
    await t.inventory.receive({ productId: p, warehouseId: b, qty: 100, unitCost: '5' });
    const moves = Array.from({ length: 80 }, (_, i) =>
      t.inventory.transfer({
        productId: p,
        fromWarehouseId: i % 2 === 0 ? a : b,
        toWarehouseId: i % 2 === 0 ? b : a,
        qty: 1 + (i % 3),
      }),
    );
    const results = await Promise.allSettled(moves);
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);

    const levels = await t.repository.stockLevels(p);
    expect(levels.reduce((s, l) => s + l.qty, 0)).toBe(200);
    // Total value is conserved too: a transfer moves cost, it never creates or destroys it.
    expect(levels.reduce((s, l) => s + Number(l.value), 0)).toBeCloseTo(100 * 3 + 100 * 5, 4);
    const layerUnits = (await t.repository.layers(p)).reduce((s, l) => s + l.remainingQty, 0);
    expect(layerUnits).toBe(200);
  });
});
