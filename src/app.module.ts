import { DynamicModule, Module } from '@nestjs/common';
import { Kysely } from 'kysely';
import { AppConfig } from './config';
import { Services, buildServices } from './composition';
import { Database } from './infrastructure/db/schema';
import { InventoryController } from './interface/http/controllers';
import { INVENTORY, REPOSITORY } from './tokens';

export interface AppOptions {
  config: AppConfig;
  db: Kysely<Database>;
  services?: Services;
}

@Module({})
export class AppModule {
  static register(options: AppOptions): DynamicModule {
    const services = options.services ?? buildServices(options.db, options.config);
    return {
      module: AppModule,
      controllers: [InventoryController],
      providers: [
        { provide: INVENTORY, useValue: services.inventory },
        { provide: REPOSITORY, useValue: services.repository },
      ],
    };
  }
}
