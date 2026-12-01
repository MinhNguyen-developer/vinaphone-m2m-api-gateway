import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  ValidateNested,
} from 'class-validator';
import type { SyncJob } from '../sync-run.types';

export class SyncScopeDto {
  @IsIn(['all', 'selected']) mode: 'all' | 'selected' = 'all';
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @Matches(/^\+?\d{10,15}$/, { each: true })
  identifiers?: string[];
}
export class StartSyncRunDto {
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(4)
  @IsIn(['ratingPlans', 'groupSims', 'sims', 'monthlyUsage'], { each: true })
  jobs?: SyncJob[];
  @IsOptional()
  @ValidateNested()
  @Type(() => SyncScopeDto)
  scope?: SyncScopeDto;
}
