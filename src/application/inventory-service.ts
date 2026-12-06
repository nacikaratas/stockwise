import { toTicks } from '../domain/costing';
import { DomainError } from '../domain/errors';
import {
  BomExplosion,
  Clock,
  ForecastClient,
  InventoryRepository,
  IssueCommand,
  LowStockItem,
  MovementResult,
  NewBomLine,
  ReceiptCommand,
  ReorderSuggestion,
  TransferCommand,
  TransferResult,
} from './ports';

export interface ForecastSettings {
  historyDays: number;
  horizonDays: number;
  minHistoryDays: number;
  serviceLevel: number;
}

const DAY_MS = 86_400_000;
const isoDay = (d: Date): string => d.toISOString().slice(0, 10);

/** Use-cases of the inventory module. Orchestration only: money math lives in the domain and in SQL. */
export class InventoryService {
  constructor(
    private readonly repo: InventoryRepository,
    private readonly forecaster: ForecastClient,
    private readonly clock: Clock,
    private readonly forecastSettings: ForecastSettings,
  ) {}

  async receive(
    command: Omit<ReceiptCommand, 'occurredAt'> & { occurredAt?: Date },
  ): Promise<MovementResult> {
    if (toTicks(command.unitCost) < 0n)
      throw new DomainError('VALIDATION', 'Unit cost cannot be negative');
    return this.repo.receive({ ...command, occurredAt: command.occurredAt ?? this.clock.now() });
  }

  async issue(
    command: Omit<IssueCommand, 'occurredAt'> & { occurredAt?: Date },
  ): Promise<MovementResult> {
    return this.repo.issue({ ...command, occurredAt: command.occurredAt ?? this.clock.now() });
  }

  async transfer(
    command: Omit<TransferCommand, 'occurredAt'> & { occurredAt?: Date },
  ): Promise<TransferResult> {
    if (command.fromWarehouseId === command.toWarehouseId) {
      throw new DomainError('VALIDATION', 'Source and destination warehouse must differ');
    }
    return this.repo.transfer({ ...command, occurredAt: command.occurredAt ?? this.clock.now() });
  }

  async addBomLine(line: NewBomLine): Promise<{ id: number }> {
    if (line.parentId === line.componentId) {
      throw new DomainError('BOM_CYCLE', 'A product cannot be a component of itself');
    }
    return this.repo.addBomLine(line);
  }

  async explodeBom(productId: string, quantity: number, asOf?: string): Promise<BomExplosion> {
    await this.requireProduct(productId);
    return this.repo.explodeBom(productId, quantity, asOf ?? isoDay(this.clock.now()));
  }

  /** Items at or below their reorder point, most urgent (fewest days of cover) first. */
  async lowStock(): Promise<LowStockItem[]> {
    const items = await this.repo.lowStock();
    return [...items].sort(
      (a, b) =>
        (a.daysOfCover ?? Number.MAX_SAFE_INTEGER) - (b.daysOfCover ?? Number.MAX_SAFE_INTEGER) ||
        a.sku.localeCompare(b.sku),
    );
  }

  /** Pulls demand history, asks the forecast service for a model + reorder point, stores the result. */
  async refreshForecast(productId: string): Promise<ReorderSuggestion> {
    const product = await this.requireProduct(productId);
    const today = this.clock.now();
    // Complete days only: today is still being booked, so it would look like a false drop in demand.
    const last = new Date(today.getTime() - DAY_MS);
    const from = isoDay(
      new Date(last.getTime() - (this.forecastSettings.historyDays - 1) * DAY_MS),
    );
    const history = await this.repo.demandHistory(productId, from, isoDay(last));
    const activeDays = history.filter((p) => p.quantity > 0).length;
    if (activeDays < this.forecastSettings.minHistoryDays) {
      throw new DomainError(
        'FORECAST_UNAVAILABLE',
        `Need at least ${this.forecastSettings.minHistoryDays} days with demand, found ${activeDays}`,
        { activeDays },
      );
    }
    const result = await this.forecaster.forecast({
      history,
      horizonDays: this.forecastSettings.horizonDays,
      leadTimeDays: product.leadTimeDays,
      serviceLevel: this.forecastSettings.serviceLevel,
    });
    const suggestion: ReorderSuggestion = {
      productId,
      computedAt: today,
      model: result.model,
      historyDays: history.length,
      horizonDays: this.forecastSettings.horizonDays,
      avgDailyDemand: result.avgDailyDemand,
      demandSigma: result.demandSigma,
      leadTimeDays: product.leadTimeDays,
      serviceLevel: this.forecastSettings.serviceLevel,
      safetyStock: result.safetyStock,
      suggestedReorderPoint: result.reorderPoint,
      currentReorderPoint: product.reorderPoint,
      forecast: result.forecast,
      modelErrors: result.modelErrors,
    };
    await this.repo.saveSuggestion(suggestion);
    return suggestion;
  }

  /** Accepts the latest suggestion: the product's reorder point becomes the suggested one. */
  async applySuggestion(productId: string): Promise<ReorderSuggestion> {
    const suggestion = await this.repo.getSuggestion(productId);
    if (!suggestion)
      throw new DomainError('NOT_FOUND', 'No forecast computed for this product yet');
    await this.repo.setReorderPoint(productId, suggestion.suggestedReorderPoint);
    return { ...suggestion, currentReorderPoint: suggestion.suggestedReorderPoint };
  }

  private async requireProduct(productId: string) {
    const product = await this.repo.getProduct(productId);
    if (!product) throw new DomainError('NOT_FOUND', `Product ${productId} not found`);
    return product;
  }
}
