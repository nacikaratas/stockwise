import { z } from 'zod';

const schema = z.object({
  DATABASE_URL: z.string().url(),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  CORS_ORIGIN: z.string().default('http://localhost:3001'),
  DB_POOL_SIZE: z.coerce.number().int().min(1).max(100).default(20),
  /** Base URL of the Python forecast microservice. */
  FORECAST_URL: z.string().url().default('http://localhost:8000'),
  FORECAST_TIMEOUT_MS: z.coerce.number().int().min(100).default(60_000),
  /** Days of demand history sent to the forecaster. */
  FORECAST_HISTORY_DAYS: z.coerce.number().int().min(14).max(730).default(120),
  FORECAST_HORIZON_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  /** Minimum number of days with demand before a forecast is attempted. */
  FORECAST_MIN_HISTORY_DAYS: z.coerce.number().int().min(1).default(14),
  FORECAST_SERVICE_LEVEL: z.coerce.number().gt(0.5).lt(1).default(0.95),
});

export type AppConfig = z.infer<typeof schema>;

/** Validates the environment once at start-up so the app fails fast on bad configuration. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${problems}`);
  }
  return parsed.data;
}
