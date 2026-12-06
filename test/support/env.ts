import 'reflect-metadata';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Kysely } from 'kysely';
import { ForecastClient } from '../../src/application/ports';
import { Services, buildServices } from '../../src/composition';
import { AppConfig, loadConfig } from '../../src/config';
import { createDatabase } from '../../src/infrastructure/db/database';
import { migrateUp } from '../../src/infrastructure/db/migrate';
import { Database } from '../../src/infrastructure/db/schema';

export interface TestDb extends Services {
  container: StartedPostgreSqlContainer;
  url: string;
  db: Kysely<Database>;
  config: AppConfig;
  stop(): Promise<void>;
}

/** Real PostgreSQL 16 in Docker; schema built from the project's own SQL migrations. */
export async function startTestDb(
  options: { forecaster?: ForecastClient; env?: Record<string, string> } = {},
): Promise<TestDb> {
  const container = await new PostgreSqlContainer('postgres:16-alpine').start();
  const url = container.getConnectionUri();
  await migrateUp(url);
  const config = loadConfig({ DATABASE_URL: url, DB_POOL_SIZE: '40', ...options.env });
  const db = createDatabase(url, config.DB_POOL_SIZE);
  const services = buildServices(db, config, { forecaster: options.forecaster });
  return {
    ...services,
    container,
    url,
    db,
    config,
    async stop() {
      await db.destroy();
      await container.stop();
    },
  };
}

/** Deterministic PRNG (mulberry32) so randomized tests are reproducible. */
export function seededRandom(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
