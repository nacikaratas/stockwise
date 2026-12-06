import {
  DemandPoint,
  ForecastClient,
  ForecastRequest,
  ForecastResponse,
  InventoryRepository,
  Product,
  ReorderSuggestion,
} from '../../src/application/ports';

/** Records calls, returns a canned response. Stands in for the Python service in tests. */
export class FakeForecastClient implements ForecastClient {
  calls: ForecastRequest[] = [];
  constructor(
    private readonly response: Partial<ForecastResponse> = {},
    private readonly failWith?: Error,
  ) {}

  async forecast(request: ForecastRequest): Promise<ForecastResponse> {
    this.calls.push(request);
    if (this.failWith) throw this.failWith;
    return {
      model: 'fake',
      forecast: Array.from({ length: request.horizonDays }, (_, i) => ({
        date: `2030-01-${String(i + 1).padStart(2, '0')}`,
        quantity: 5,
      })),
      avgDailyDemand: 5,
      demandSigma: 1,
      safetyStock: 4,
      reorderPoint: 5 * request.leadTimeDays + 4,
      modelErrors: { fake: 0 },
      ...this.response,
    };
  }
}

/** The slice of the repository the service-level unit tests touch. */
export class FakeRepository implements Partial<InventoryRepository> {
  suggestion: ReorderSuggestion | null = null;
  reorderPoint: number;
  constructor(
    private readonly product: Product | null,
    private readonly history: DemandPoint[] = [],
  ) {
    this.reorderPoint = product?.reorderPoint ?? 0;
  }

  async getProduct(): Promise<Product | null> {
    return this.product && { ...this.product, reorderPoint: this.reorderPoint };
  }
  async demandHistory(): Promise<DemandPoint[]> {
    return this.history;
  }
  async saveSuggestion(s: ReorderSuggestion): Promise<void> {
    this.suggestion = s;
  }
  async getSuggestion(): Promise<ReorderSuggestion | null> {
    return this.suggestion;
  }
  async setReorderPoint(_id: string, value: number): Promise<void> {
    this.reorderPoint = value;
  }
  async lowStock() {
    return [
      {
        productId: 'a',
        sku: 'A',
        name: 'A',
        onHand: 5,
        reorderPoint: 10,
        status: 'CRITICAL' as const,
        avgDailyDemand: 1,
        daysOfCover: 5,
        suggestedReorderPoint: 12,
      },
      {
        productId: 'b',
        sku: 'B',
        name: 'B',
        onHand: 2,
        reorderPoint: 10,
        status: 'CRITICAL' as const,
        avgDailyDemand: 2,
        daysOfCover: 1,
        suggestedReorderPoint: 30,
      },
      {
        productId: 'c',
        sku: 'C',
        name: 'C',
        onHand: 0,
        reorderPoint: 10,
        status: 'OUT_OF_STOCK' as const,
        avgDailyDemand: null,
        daysOfCover: null,
        suggestedReorderPoint: null,
      },
    ];
  }
}
