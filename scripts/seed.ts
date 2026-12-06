/**
 * Demo data through the public HTTP API: 2 warehouses, 8 products (FIFO + WAC), a 3-level bill of
 * materials with a time-versioned line, and ~120 days of receipts, issues and transfers with weekly
 * seasonality, a growth trend and an intermittent item, so forecasts and FIFO layers look real.
 *
 *   API_URL=http://localhost:3000 npm run seed
 */
const API = process.env.API_URL ?? 'http://localhost:3000';
const DAY = 86_400_000;

export async function call<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : undefined;
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return json as T;
}

function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Plan {
  sku: string;
  name: string;
  method: 'FIFO' | 'WAC';
  leadTime: number;
  reorderPoint: number;
  restockBelow: number;
  restockQty: number;
  cost: [number, number];
  demand: (day: number, weekday: number, r: () => number) => number;
  leaveOnHand?: number;
}

const PLANS: Plan[] = [
  {
    sku: 'BOLT-M6',
    name: 'Bolt M6 x 20',
    method: 'WAC',
    leadTime: 7,
    reorderPoint: 700,
    restockBelow: 900,
    restockQty: 2500,
    cost: [0.05, 0.08],
    demand: (_d, wd, r) => (wd >= 5 ? 8 + r() * 10 : 38 + r() * 24),
    leaveOnHand: 420,
  },
  {
    sku: 'SPOKE-36',
    name: 'Spoke 2.0mm',
    method: 'WAC',
    leadTime: 7,
    reorderPoint: 1800,
    restockBelow: 2500,
    restockQty: 9000,
    cost: [0.09, 0.13],
    demand: (_d, wd, r) => (wd >= 5 ? 60 + r() * 40 : 190 + r() * 70),
  },
  {
    sku: 'RIM-26',
    name: 'Alloy rim 26"',
    method: 'FIFO',
    leadTime: 10,
    reorderPoint: 80,
    restockBelow: 100,
    restockQty: 260,
    cost: [10.5, 14.2],
    demand: (_d, wd, r) => (wd >= 5 ? 1 + r() * 3 : 6 + r() * 7),
  },
  {
    sku: 'TYRE-26',
    name: 'Tyre 26" city',
    method: 'FIFO',
    leadTime: 14,
    reorderPoint: 120,
    restockBelow: 160,
    restockQty: 400,
    cost: [17.8, 22.4],
    demand: (d, _wd, r) => 4 + d * 0.09 + r() * 5,
    leaveOnHand: 70,
  },
  {
    sku: 'TUBE-ST',
    name: 'Steel tube 25mm',
    method: 'FIFO',
    leadTime: 5,
    reorderPoint: 60,
    restockBelow: 80,
    restockQty: 300,
    cost: [5.9, 8.3],
    demand: (_d, _wd, r) => (r() < 0.3 ? 4 + r() * 12 : 0),
  },
];

export async function seed(): Promise<void> {
  const r = rng(2026);
  const main = (
    await call<{ id: string }>('POST', '/warehouses', { code: 'MAIN', name: 'Main warehouse' })
  ).id;
  const east = (
    await call<{ id: string }>('POST', '/warehouses', { code: 'EAST', name: 'East hub' })
  ).id;

  const ids: Record<string, string> = {};
  for (const p of PLANS) {
    ids[p.sku] = (
      await call<{ id: string }>('POST', '/products', {
        sku: p.sku,
        name: p.name,
        costingMethod: p.method,
        leadTimeDays: p.leadTime,
        reorderPoint: p.reorderPoint,
      })
    ).id;
  }
  const assembly = async (sku: string, name: string, method: 'FIFO' | 'WAC' = 'FIFO') =>
    (ids[sku] = (
      await call<{ id: string }>('POST', '/products', {
        sku,
        name,
        costingMethod: method,
        leadTimeDays: 3,
      })
    ).id);
  await assembly('WHEEL-ASM', 'Wheel assembly');
  await assembly('FRAME-ST', 'Steel frame');
  await assembly('BIKE-CITY', 'City bike');

  const bom = (
    parent: string,
    component: string,
    qtyPer: number,
    validFrom?: string,
    validTo?: string,
  ) =>
    call('POST', '/boms', {
      parentId: ids[parent],
      componentId: ids[component],
      qtyPer,
      validFrom,
      validTo,
    });
  await bom('BIKE-CITY', 'WHEEL-ASM', 2);
  await bom('BIKE-CITY', 'FRAME-ST', 1);
  await bom('BIKE-CITY', 'TYRE-26', 2);
  await bom('WHEEL-ASM', 'SPOKE-36', 36);
  await bom('WHEEL-ASM', 'RIM-26', 1);
  await bom('FRAME-ST', 'TUBE-ST', 3);
  await bom('FRAME-ST', 'BOLT-M6', 10, '2026-01-01', '2026-10-01'); // revision 1
  await bom('FRAME-ST', 'BOLT-M6', 12, '2026-10-01'); // revision 2: one more bolt per frame

  // 120 days, oldest first, so FIFO layers and averages evolve like a real warehouse.
  const onHand = new Map<string, number>();
  const today = Date.now();
  for (let d = 120; d >= 1; d--) {
    const at = new Date(today - d * DAY);
    const weekday = (at.getUTCDay() + 6) % 7;
    for (const p of PLANS) {
      const have = onHand.get(p.sku) ?? 0;
      if (have < p.restockBelow) {
        const cost = p.cost[0] + r() * (p.cost[1] - p.cost[0]);
        await call('POST', '/movements/receipt', {
          productId: ids[p.sku],
          warehouseId: main,
          qty: p.restockQty,
          unitCost: cost.toFixed(4),
          occurredAt: new Date(at.getTime() - 3_600_000).toISOString(),
          reference: `PO-${d}`,
        });
        onHand.set(p.sku, have + p.restockQty);
      }
      const want = Math.round(p.demand(120 - d, weekday, r));
      const qty = Math.min(want, onHand.get(p.sku) ?? 0);
      if (qty > 0) {
        await call('POST', '/movements/issue', {
          productId: ids[p.sku],
          warehouseId: main,
          qty,
          occurredAt: at.toISOString(),
          reference: `SO-${d}`,
        });
        onHand.set(p.sku, (onHand.get(p.sku) ?? 0) - qty);
      }
    }
    if (d % 20 === 0) {
      await call('POST', '/movements/transfer', {
        productId: ids['RIM-26'],
        fromWarehouseId: main,
        toWarehouseId: east,
        qty: 15,
        occurredAt: at.toISOString(),
        reference: 'rebalance',
      });
    }
  }

  // Leave a few products below their reorder point so the alert panel has something to say.
  for (const p of PLANS.filter((x) => x.leaveOnHand !== undefined)) {
    const have = onHand.get(p.sku) ?? 0;
    const drain = have - (p.leaveOnHand as number);
    if (drain > 0) {
      await call('POST', '/movements/issue', {
        productId: ids[p.sku],
        warehouseId: main,
        qty: drain,
        reference: 'bulk order',
      });
    }
  }
  console.log('seeded', Object.keys(ids).length, 'products');
}

if (require.main === module) {
  seed().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
