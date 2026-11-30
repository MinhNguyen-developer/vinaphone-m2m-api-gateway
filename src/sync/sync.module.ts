import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { SyncService } from './sync.service';
import { SyncController } from './sync.controller';
import { AlertsModule } from '../alerts/alerts.module';
import { AuthModule } from '../auth/auth.module';
import { SyncRunsService } from './sync-runs.service';
import { SyncRunsController } from './sync-runs.controller';
import { SyncWorkerService } from './sync-worker.service';

@Module({
  imports: [
    AlertsModule,
    AuthModule,
    HttpModule.registerAsync({
      imports: [ConfigModule],
      useFactory: (config: ConfigService) => ({
        timeout: config.get<number>('vinaphone.timeoutMs') ?? 1000,
      }),
      inject: [ConfigService],
    }),
  ],
  controllers: [SyncController, SyncRunsController],
  providers: [SyncService, SyncRunsService, SyncWorkerService],
  exports: [SyncService],
})
export class SyncModule {}
