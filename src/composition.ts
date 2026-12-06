import { Kysely } from 'kysely';
import { InventoryService } from './application/inventory-service';
import { Clock, ForecastClient } from './application/ports';
import { AppConfig } from './config';
import { PgInventoryRepository } from './infrastructure/db/pg-inventory-repository';
import { Database } from './infrastructure/db/schema';
import { HttpForecastClient } from './infrastructure/http-forecast-client';

export interface Services {
  repository: PgInventoryRepository;
  inventory: InventoryService;
}

export const systemClock: Clock = { now: () => new Date() };

/** The composition root: the only place where ports are wired to their adapters. */
export function buildServices(
  db: Kysely<Database>,
  config: AppConfig,
  overrides: { forecaster?: ForecastClient; clock?: Clock } = {},
): Services {
  const repository = new PgInventoryRepository(db);
  const forecaster =
    overrides.forecaster ?? new HttpForecastClient(config.FORECAST_URL, config.FORECAST_TIMEOUT_MS);
  const inventory = new InventoryService(repository, forecaster, overrides.clock ?? systemClock, {
    historyDays: config.FORECAST_HISTORY_DAYS,
    horizonDays: config.FORECAST_HORIZON_DAYS,
    minHistoryDays: config.FORECAST_MIN_HISTORY_DAYS,
    serviceLevel: config.FORECAST_SERVICE_LEVEL,
  });
  return { repository, inventory };
}
