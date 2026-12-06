import {
  FifoLayer,
  fifoValue,
  formatTicks,
  issueFifo,
  issueWac,
  receiveWac,
  toTicks,
  WacPosition,
} from '../../src/domain/costing';
import { TestDb, seededRandom, startTestDb } from '../support/env';

/**
 * Differential test: the same random sequence of receipts and issues is applied to PostgreSQL
 * (SQL window function / NUMERIC arithmetic) and to the pure TypeScript reference model.
 * Every step must agree to the last 1/10000.
 */
describe('SQL costing == domain reference model', () => {
  let t: TestDb;
  let wh: string;

  beforeAll(async () => {
    t = await startTestDb();
    wh = (await t.repository.createWarehouse({ code: 'DIFF', name: 'Diff' })).id;
  });
  afterAll(() => t.stop());

  it.each([1, 2, 3])('FIFO, seed %i: 150 random operations', async (seed) => {
    const rnd = seededRandom(seed);
    const p = (
      await t.repository.createProduct({
        sku: `DF-${seed}`,
        name: 'x',
        costingMethod: 'FIFO',
        leadTimeDays: 1,
        reorderPoint: 0,
      })
    ).id;
    let model: FifoLayer[] = [];
    let nextLayerDay = 0;
    for (let step = 0; step < 150; step++) {
      const onHand = model.reduce((s, l) => s + l.remaining, 0);
      if (onHand === 0 || rnd() < 0.5) {
        const qty = 1 + Math.floor(rnd() * 20);
        const cost = (1 + Math.floor(rnd() * 90000) / 100).toFixed(2);
        const at = new Date(Date.UTC(2026, 0, 1) + nextLayerDay++ * 86_400_000);
        const r = await t.inventory.receive({
          productId: p,
          warehouseId: wh,
          qty,
          unitCost: cost,
          occurredAt: at,
        });
        model.push({
          id: r.movementId,
          receivedAt: at.getTime(),
          unitCost: toTicks(cost),
          remaining: qty,
        });
      } else {
        const qty = 1 + Math.floor(rnd() * Math.min(onHand, 25));
        const sql = await t.inventory.issue({ productId: p, warehouseId: wh, qty });
        const ref = issueFifo(model, qty);
        expect(sql.totalCost).toBe(formatTicks(ref.totalCost));
        model = ref.layers;
      }
      const [level] = await t.repository.stockLevels(p);
      expect(level?.qty).toBe(model.reduce((s, l) => s + l.remaining, 0));
      expect(level?.value).toBe(formatTicks(fifoValue(model)));
    }
  });

  it.each([11, 12, 13])('WAC, seed %i: 150 random operations', async (seed) => {
    const rnd = seededRandom(seed);
    const p = (
      await t.repository.createProduct({
        sku: `DW-${seed}`,
        name: 'x',
        costingMethod: 'WAC',
        leadTimeDays: 1,
        reorderPoint: 0,
      })
    ).id;
    let model: WacPosition = { qty: 0, avgCost: 0n };
    for (let step = 0; step < 150; step++) {
      if (model.qty === 0 || rnd() < 0.5) {
        const qty = 1 + Math.floor(rnd() * 20);
        const cost = (1 + Math.floor(rnd() * 90000) / 100).toFixed(2);
        await t.inventory.receive({ productId: p, warehouseId: wh, qty, unitCost: cost });
        model = receiveWac(model, qty, toTicks(cost));
      } else {
        const qty = 1 + Math.floor(rnd() * Math.min(model.qty, 25));
        const sql = await t.inventory.issue({ productId: p, warehouseId: wh, qty });
        const ref = issueWac(model, qty);
        expect(sql.totalCost).toBe(formatTicks(ref.totalCost));
        model = ref.position;
      }
      const [level] = await t.repository.stockLevels(p);
      expect(level?.qty).toBe(model.qty);
      if (model.qty > 0) expect(level?.avgCost).toBe(formatTicks(model.avgCost));
    }
  });
});
