import { ForecastClient, ForecastRequest, ForecastResponse } from '../application/ports';
import { DomainError } from '../domain/errors';

interface WireResponse {
  model: string;
  forecast: { date: string; quantity: number }[];
  avg_daily_demand: number;
  demand_sigma: number;
  safety_stock: number;
  reorder_point: number;
  model_errors: Record<string, number>;
}

/** Adapter for the FastAPI forecast service (snake_case on the wire, camelCase inside). */
export class HttpForecastClient implements ForecastClient {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
  ) {}

  async forecast(request: ForecastRequest): Promise<ForecastResponse> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl.replace(/\/$/, '')}/forecast`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
        body: JSON.stringify({
          history: request.history,
          horizon_days: request.horizonDays,
          lead_time_days: request.leadTimeDays,
          service_level: request.serviceLevel,
        }),
      });
    } catch (error) {
      throw new DomainError('FORECAST_UNAVAILABLE', 'Forecast service is unreachable', {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
    if (!response.ok) {
      throw new DomainError(
        'FORECAST_UNAVAILABLE',
        `Forecast service answered ${response.status}`,
        {
          body: await response.text().catch(() => ''),
        },
      );
    }
    const body = (await response.json()) as WireResponse;
    return {
      model: body.model,
      forecast: body.forecast,
      avgDailyDemand: body.avg_daily_demand,
      demandSigma: body.demand_sigma,
      safetyStock: body.safety_stock,
      reorderPoint: body.reorder_point,
      modelErrors: body.model_errors,
    };
  }
}
