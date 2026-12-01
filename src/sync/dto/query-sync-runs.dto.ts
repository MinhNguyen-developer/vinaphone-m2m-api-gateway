import { Type } from 'class-transformer';
import {
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import type { SyncJob, SyncStepId } from '../sync-run.types';
class SyncPageDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize = 20;
}
export class QuerySyncRunsDto extends SyncPageDto {
  @IsOptional() @IsUUID() retryOfRunId?: string;
  @IsOptional()
  @IsIn(['queued', 'running', 'completed', 'partial', 'failed', 'interrupted'])
  status?: string;
  @IsOptional() @IsIn(['manual', 'cron', 'retry']) source?: string;
  @IsOptional()
  @IsIn(['ratingPlans', 'groupSims', 'sims', 'monthlyUsage'])
  job?: SyncJob;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
}
export class QuerySyncIssuesDto extends SyncPageDto {
  @IsOptional()
  @IsIn(['retrying', 'recovered', 'failed', 'blocked'])
  status?: string;
  @IsOptional()
  @IsIn([
    'ratingPlans',
    'groupSims',
    'sims',
    'members',
    'masterUsage',
    'simUsage',
    'finalize',
  ])
  stepId?: SyncStepId;
}
