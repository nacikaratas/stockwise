import http from 'node:http';
import { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createApp } from '../../src/create-app';
import { HttpForecastClient } from '../../src/infrastructure/http-forecast-client';
import { TestDb, startTestDb } from '../support/env';

/** A stub that speaks the Python service's wire format, so the real HTTP adapter is exercised. */
function startStubForecastService() {
  const requests: Record<string, unknown>[] = [];
  let mode: 'ok' | 'error' = 'ok';
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw) as { horizon_days: number; lead_time_days: number };
      requests.push(body);
      if (mode === 'error') {
        res.writeHead(500).end('boom');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          model: 'AutoETS',
          forecast: Array.from({ length: body.horizon_days }, (_, i) => ({
            date: `2027-01-${String(i + 1).padStart(2, '0')}`,
            quantity: 4,
          })),
          avg_daily_demand: 4,
          demand_sigma: 1.5,
          safety_stock: 6,
          reorder_point: 4 * body.lead_time_days + 6,
          model_errors: { AutoETS: 1.2, HistoricAverage: 2.5 },
        }),
      );
    });
  });
  return new Promise<{
    url: string;
    requests: typeof requests;
    setMode(m: 'ok' | 'error'): void;
    close(): void;
  }>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        requests,
        setMode: (m) => (mode = m),
        close: () => server.close(),
      }),
    ),
  );
}

describe('HTTP API', () => {
  let t: TestDb;
  let app: INestApplication;
  let stub: Awaited<ReturnType<typeof startStubForecastService>>;
  const api = () => request(app.getHttpServer());

  beforeAll(async () => {
    stub = await startStubForecastService();
    t = await startTestDb({ forecaster: new HttpForecastClient(stub.url, 5_000) });
    app = await createApp({ config: t.config, db: t.db, services: t, logger: false });
    await app.init();
  });
  afterAll(async () => {
    await app.close();
    await t.stop();
    stub.close();
  });

  const warehouse = async (code: string) =>
    (await api().post('/warehouses').send({ code, name: code }).expect(201)).body.id as string;
  const product = async (sku: string, extra: object = {}) =>
    (
      await api()
        .post('/products')
        .send({ sku, name: sku, costingMethod: 'FIFO', ...extra })
        .expect(201)
    ).body.id as string;

  it('runs a receipt -> issue -> valuation flow and reports consumed layers', async () => {
    const w = await warehouse('HTTP-1');
    const p = await product('HTTP-FIFO');
    await api()
      .post('/movements/receipt')
      .send({ productId: p, warehouseId: w, qty: 10, unitCost: 2 })
      .expect(201);
    await api()
      .post('/movements/receipt')
      .send({ productId: p, warehouseId: w, qty: 10, unitCost: '3.5' })
      .expect(201);
    const issue = await api()
      .post('/movements/issue')
      .send({ productId: p, warehouseId: w, qty: 12 })
      .expect(201);
    expect(issue.body).toMatchObject({ totalCost: '27.0000', onHandAfter: 8 });
    expect(issue.body.layersConsumed).toHaveLength(2);

    const stock = await api().get(`/stock?productId=${p}`).expect(200);
    expect(stock.body[0]).toMatchObject({ qty: 8, value: '28.0000', warehouseCode: 'HTTP-1' });
    const layers = await api().get(`/products/${p}/layers`).expect(200);
    expect(layers.body).toHaveLength(1);
    const journal = await api().get(`/products/${p}/movements`).expect(200);
    expect(journal.body.map((m: { kind: string }) => m.kind)).toEqual([
      'ISSUE',
      'RECEIPT',
      'RECEIPT',
    ]);
  });

  it('maps errors to statuses with one error shape', async () => {
    const w = await warehouse('HTTP-2');
    const p = await product('HTTP-ERR');
    const overdraft = await api()
      .post('/movements/issue')
      .send({ productId: p, warehouseId: w, qty: 1 })
      .expect(422);
    expect(overdraft.body.error).toMatchObject({
      code: 'INSUFFICIENT_STOCK',
      details: { requested: 1, available: 0 },
    });
    await api()
      .post('/movements/receipt')
      .send({ productId: p, warehouseId: w, qty: 0, unitCost: 1 })
      .expect(400);
    await api()
      .post('/movements/receipt')
      .send({ productId: p, warehouseId: w, qty: 1, unitCost: '1.23456' })
      .expect(400);
    await api()
      .post('/movements/receipt')
      .send({
        productId: p,
        warehouseId: '00000000-0000-4000-8000-000000000000',
        qty: 1,
        unitCost: 1,
      })
      .expect(404);
    await api()
      .post('/products')
      .send({ sku: 'HTTP-ERR', name: 'dup', costingMethod: 'FIFO' })
      .expect(409);
    await api()
      .post('/products')
      .send({ sku: 'bad sku', name: 'x', costingMethod: 'LIFO' })
      .expect(400);
    await api().get('/products/not-a-uuid/layers').expect(400);
    await api()
      .post('/movements/transfer')
      .send({ productId: p, fromWarehouseId: w, toWarehouseId: w, qty: 1 })
      .expect(400);
  });

  it('BOM: cycles are 422, overlapping versions are 409, explosion works over HTTP', async () => {
    const a = await product('HB-A');
    const b = await product('HB-B');
    const c = await product('HB-C');
    await api().post('/boms').send({ parentId: a, componentId: b, qtyPer: 2 }).expect(201);
    await api().post('/boms').send({ parentId: b, componentId: c, qtyPer: '3' }).expect(201);
    await api().post('/boms').send({ parentId: c, componentId: a, qtyPer: 1 }).expect(422);
    await api().post('/boms').send({ parentId: a, componentId: b, qtyPer: 1 }).expect(409);
    const x = await api().get(`/products/${a}/bom/explode?qty=5`).expect(200);
    expect(x.body.requirements).toHaveLength(1);
    expect(Number(x.body.requirements[0].qty)).toBe(30);
  });

  it('forecast: computes via the HTTP adapter, stores, applies the reorder point, feeds the low-stock alert', async () => {
    const w = await warehouse('HTTP-3');
    const p = await product('HTTP-FC', { reorderPoint: 5, leadTimeDays: 10 });
    await api()
      .post('/products/' + p + '/forecast')
      .expect(503); // no demand yet
    await api()
      .post('/movements/receipt')
      .send({ productId: p, warehouseId: w, qty: 500, unitCost: 1 })
      .expect(201);
    const now = Date.now();
    for (let d = 1; d <= 20; d++) {
      const occurredAt = new Date(now - d * 86_400_000).toISOString();
      await api()
        .post('/movements/issue')
        .send({ productId: p, warehouseId: w, qty: 3, occurredAt })
        .expect(201);
    }
    const fc = await api().post(`/products/${p}/forecast`).expect(200);
    expect(fc.body).toMatchObject({
      model: 'AutoETS',
      suggestedReorderPoint: 46,
      safetyStock: 6,
      currentReorderPoint: 5,
      leadTimeDays: 10,
    });
    expect(fc.body.forecast).toHaveLength(30);
    expect(stub.requests.at(-1)).toMatchObject({ lead_time_days: 10, horizon_days: 30 });
    const history = (stub.requests.at(-1) as { history: { quantity: number }[] }).history;
    expect(history).toHaveLength(120);
    expect(history.reduce((s, h) => s + h.quantity, 0)).toBe(60);

    const saved = await api().get(`/products/${p}/forecast`).expect(200);
    expect(saved.body.suggestedReorderPoint).toBe(46);

    // 440 on hand, reorder point 5: no alert. Apply the suggestion, then drain below it.
    expect(
      (await api().get('/alerts/low-stock').expect(200)).body.find(
        (i: { sku: string }) => i.sku === 'HTTP-FC',
      ),
    ).toBeUndefined();
    await api().post(`/products/${p}/forecast/apply`).expect(200);
    await api()
      .post('/movements/issue')
      .send({ productId: p, warehouseId: w, qty: 400 })
      .expect(201);
    const alerts = (await api().get('/alerts/low-stock').expect(200)).body;
    expect(alerts.find((i: { sku: string }) => i.sku === 'HTTP-FC')).toMatchObject({
      onHand: 40,
      reorderPoint: 46,
      status: 'CRITICAL',
      daysOfCover: 10,
    });
  });

  it('reports a forecast service outage as 503 without breaking inventory', async () => {
    const w = await warehouse('HTTP-4');
    const p = await product('HTTP-DOWN');
    await api()
      .post('/movements/receipt')
      .send({ productId: p, warehouseId: w, qty: 100, unitCost: 1 })
      .expect(201);
    const now = Date.now();
    for (let d = 1; d <= 16; d++) {
      await api()
        .post('/movements/issue')
        .send({
          productId: p,
          warehouseId: w,
          qty: 1,
          occurredAt: new Date(now - d * 86_400_000).toISOString(),
        })
        .expect(201);
    }
    stub.setMode('error');
    const res = await api().post(`/products/${p}/forecast`).expect(503);
    expect(res.body.error.code).toBe('FORECAST_UNAVAILABLE');
    stub.setMode('ok');
    await api().post(`/products/${p}/forecast`).expect(200);
  });

  it('serves OpenAPI docs and a health probe', async () => {
    await api().get('/health').expect(200);
    const docs = await api().get('/docs-json').expect(200);
    expect(Object.keys(docs.body.paths)).toEqual(
      expect.arrayContaining(['/movements/receipt', '/boms', '/alerts/low-stock']),
    );
  });
});
