import { BomEdge, explodeLeaves } from '../../src/domain/bom';
import { toTicks } from '../../src/domain/costing';
import { TestDb, seededRandom, startTestDb } from '../support/env';

describe('bill of materials (recursive CTE)', () => {
  let t: TestDb;
  const ids: Record<string, string> = {};
  let wh: string;

  const make = async (sku: string, method: 'FIFO' | 'WAC' = 'WAC') => {
    ids[sku] = (
      await t.repository.createProduct({
        sku,
        name: sku.toLowerCase(),
        costingMethod: method,
        leadTimeDays: 1,
        reorderPoint: 0,
      })
    ).id;
  };
  const line = (
    parent: string,
    component: string,
    qtyPer: string,
    validFrom?: string,
    validTo?: string,
  ) =>
    t.inventory.addBomLine({
      parentId: ids[parent] as string,
      componentId: ids[component] as string,
      qtyPer,
      validFrom,
      validTo,
    });

  beforeAll(async () => {
    t = await startTestDb();
    wh = (await t.repository.createWarehouse({ code: 'BOM', name: 'Bom' })).id;
    for (const sku of ['BIKE', 'WHEEL', 'FRAME', 'SPOKE', 'RIM', 'TUBE']) await make(sku);
    await line('BIKE', 'WHEEL', '2');
    await line('BIKE', 'FRAME', '1');
    await line('WHEEL', 'SPOKE', '36');
    await line('WHEEL', 'RIM', '1');
    await line('FRAME', 'TUBE', '1.5');
    await t.inventory.receive({
      productId: ids.SPOKE as string,
      warehouseId: wh,
      qty: 1000,
      unitCost: '0.10',
    });
    await t.inventory.receive({
      productId: ids.RIM as string,
      warehouseId: wh,
      qty: 3,
      unitCost: '12.00',
    });
  });
  afterAll(() => t.stop());

  it('explodes level by level and aggregates raw material needs', async () => {
    const x = await t.inventory.explodeBom(ids.BIKE as string, 3, '2026-12-06');
    expect(x.tree.filter((n) => n.depth === 1).map((n) => [n.sku, n.qty])).toEqual([
      ['FRAME', '3.0000'],
      ['WHEEL', '6.0000'],
    ]);
    const need = Object.fromEntries(x.requirements.map((r) => [r.sku, r]));
    expect(need.SPOKE).toMatchObject({ qty: '216.00000000', onHand: 1000 });
    expect(Number(need.SPOKE?.shortage)).toBe(0);
    expect(need.RIM).toMatchObject({ onHand: 3 });
    expect(Number(need.RIM?.shortage)).toBe(3);
    expect(need.TUBE?.qty).toMatch(/^4\.5/);
    expect(need.TUBE?.cost).toBeNull(); // no stock, so no cost yet
    expect(x.missingCost).toBe(true);
    // 216 x 0.10 + 6 x 12.00 = 93.60
    expect(x.rolledUpCost).toBe('93.6000');
  });

  it('rejects cycles with BOM_CYCLE (direct and transitive)', async () => {
    await expect(line('SPOKE', 'BIKE', '1')).rejects.toMatchObject({ code: 'BOM_CYCLE' });
    await expect(line('RIM', 'WHEEL', '1')).rejects.toMatchObject({ code: 'BOM_CYCLE' });
    await expect(line('BIKE', 'BIKE', '1')).rejects.toMatchObject({ code: 'BOM_CYCLE' });
  });

  it('EXCLUDE constraint: validity periods of the same parent/component cannot overlap', async () => {
    await make('LAMP');
    await make('BULB');
    await line('LAMP', 'BULB', '1', '2026-01-01', '2026-06-01');
    await expect(line('LAMP', 'BULB', '2', '2026-05-01', '2026-09-01')).rejects.toMatchObject({
      code: '23P01',
    });
    await line('LAMP', 'BULB', '2', '2026-06-01', undefined); // adjacent ranges are fine
  });

  it('is time-versioned: as-of date picks the BOM revision that was valid', async () => {
    const before = await t.inventory.explodeBom(ids.LAMP as string, 1, '2026-03-01');
    const after = await t.inventory.explodeBom(ids.LAMP as string, 1, '2026-07-01');
    expect(before.requirements[0]?.qty).toMatch(/^1\./);
    expect(after.requirements[0]?.qty).toMatch(/^2\./);
    const none = await t.inventory.explodeBom(ids.LAMP as string, 1, '2025-01-01');
    expect(none.tree).toHaveLength(0);
  });

  it('matches the pure reference model on random layered BOMs', async () => {
    const rnd = seededRandom(7);
    const skus = Array.from({ length: 14 }, (_, i) => `RND${String(i).padStart(2, '0')}`);
    for (const s of skus) await make(s);
    const edges: BomEdge[] = [];
    // Edges only go from a lower index to a higher one: guaranteed acyclic, but with plenty of diamonds.
    for (let i = 0; i < skus.length; i++) {
      for (let j = i + 1; j < skus.length; j++) {
        if (rnd() < 0.22) {
          const qtyPer = [1, 2, 3, 0.5, 4][Math.floor(rnd() * 5)] as number;
          await line(skus[i] as string, skus[j] as string, String(qtyPer));
          edges.push({
            parentId: ids[skus[i] as string] as string,
            componentId: ids[skus[j] as string] as string,
            qtyPerTicks: toTicks(qtyPer),
          });
        }
      }
    }
    const root = ids.RND00 as string;
    const sql = await t.inventory.explodeBom(root, 8, '2026-12-06');
    const reference = explodeLeaves(edges, root, 8);
    expect(
      sql.requirements.map((r) => [r.componentId, toTicks(Number(r.qty).toFixed(4))]).sort(),
    ).toEqual(reference.map((r) => [r.componentId, r.qtyTicks]).sort());
  });
});
