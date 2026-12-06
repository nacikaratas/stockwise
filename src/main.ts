import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { buildServices } from './composition';
import { loadConfig } from './config';
import { createApp } from './create-app';
import { createDatabase } from './infrastructure/db/database';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const logger = new Logger('stockwise');
  const db = createDatabase(config.DATABASE_URL, config.DB_POOL_SIZE);
  const app = await createApp({ config, db, services: buildServices(db, config) });
  app.enableShutdownHooks();
  await app.listen(config.PORT);
  logger.log(`listening on :${config.PORT}, forecast service at ${config.FORECAST_URL}`);
}

bootstrap().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
