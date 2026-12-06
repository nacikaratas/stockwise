import { InventoryService } from '../../src/application/inventory-service';
import { InventoryRepository, Product } from '../../src/application/ports';
import { DomainError } from '../../src/domain/errors';
import { FakeForecastClient, FakeRepository } from '../support/memory';

const NOW = new Date('2026-12-06T10:00:00Z');
const product: Product = {
  id: 'p1',
  sku: 'BOLT',
  name: 'Bolt',
  costingMethod: 'FIFO',
  leadTimeDays: 10,
  reorderPoint: 20,
};
const history = (days: number, qty: number) =>
  Array.from({ length: 120 }, (_, i) => ({ date: `d${i}`, quantity: i >= 120 - days ? qty : 0 }));

function build(repo: FakeRepository, forecaster = new FakeForecastClient()) {
  const service = new InventoryService(
    repo as unknown as InventoryRepository,
    forecaster,
    { now: () => NOW },
    {
      historyDays: 120,
      horizonDays: 30,
      minHistoryDays: 14,
      serviceLevel: 0.95,
    },
  );
  return { service, forecaster };
}

describe('InventoryService', () => {
  it('rejects a transfer to the same warehouse before touching the database', async () => {
    const { service } = build(new FakeRepository(product));
    await expect(
      service.transfer({ productId: 'p1', fromWarehouseId: 'w', toWarehouseId: 'w', qty: 1 }),
    ).rejects.toBeInstanceOf(DomainError);
  });

  it('rejects a self-referencing BOM line', async () => {
    const { service } = build(new FakeRepository(product));
    await expect(
      service.addBomLine({ parentId: 'x', componentId: 'x', qtyPer: '1' }),
    ).rejects.toThrow(/itself/);
  });

  describe('forecast refresh', () => {
    it('sends history, lead time and service level and stores the suggestion', async () => {
      const repo = new FakeRepository(product, history(60, 3));
      const { service, forecaster } = build(repo);
      const s = await service.refreshForecast('p1');
      expect(forecaster.calls[0]).toMatchObject({
        horizonDays: 30,
        leadTimeDays: 10,
        serviceLevel: 0.95,
      });
      expect(forecaster.calls[0]?.history).toHaveLength(120);
      expect(s).toMatchObject({
        model: 'fake',
        suggestedReorderPoint: 54,
        currentReorderPoint: 20,
        historyDays: 120,
      });
      expect(repo.suggestion).toEqual(s);
    });

    it('refuses to forecast from too little demand', async () => {
      const { service, forecaster } = build(new FakeRepository(product, history(5, 3)));
      await expect(service.refreshForecast('p1')).rejects.toMatchObject({
        code: 'FORECAST_UNAVAILABLE',
      });
      expect(forecaster.calls).toHaveLength(0);
    });

    it('fails with NOT_FOUND for unknown products', async () => {
      const { service } = build(new FakeRepository(null));
      await expect(service.refreshForecast('nope')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('propagates forecast service outages as a domain error', async () => {
      const down = new FakeForecastClient({}, new DomainError('FORECAST_UNAVAILABLE', 'down'));
      const { service } = build(new FakeRepository(product, history(60, 3)), down);
      await expect(service.refreshForecast('p1')).rejects.toMatchObject({
        code: 'FORECAST_UNAVAILABLE',
      });
    });

    it('applies the suggestion to the product', async () => {
      const repo = new FakeRepository(product, history(60, 3));
      const { service } = build(repo);
      await expect(service.applySuggestion('p1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await service.refreshForecast('p1');
      const applied = await service.applySuggestion('p1');
      expect(repo.reorderPoint).toBe(54);
      expect(applied.currentReorderPoint).toBe(54);
    });
  });

  it('lists low stock most urgent first, no-demand items last', async () => {
    const { service } = build(new FakeRepository(product));
    expect((await service.lowStock()).map((i) => i.sku)).toEqual(['B', 'A', 'C']);
  });

  it('explodeBom defaults to today and requires an existing product', async () => {
    const calls: unknown[][] = [];
    const repo = new FakeRepository(product) as unknown as InventoryRepository;
    repo.explodeBom = async (...args) => {
      calls.push(args);
      return {} as never;
    };
    const service = new InventoryService(
      repo,
      new FakeForecastClient(),
      { now: () => NOW },
      {
        historyDays: 120,
        horizonDays: 30,
        minHistoryDays: 14,
        serviceLevel: 0.95,
      },
    );
    await service.explodeBom('p1', 5);
    expect(calls[0]).toEqual(['p1', 5, '2026-12-06']);
    await expect(build(new FakeRepository(null)).service.explodeBom('x', 1)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});
