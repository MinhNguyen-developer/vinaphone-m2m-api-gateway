import {
  IsOptional,
  IsString,
  IsInt,
  IsNumber,
  IsDateString,
  Min,
} from 'class-validator';

export class PatchSimDto {
  @IsOptional()
  @IsString()
  note?: string | null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  usedMB?: number;

  @IsOptional()
  @IsDateString()
  firstUsedAt?: string | null;

  @IsOptional()
  @IsString()
  simCodeLabel?: string | null;

  @IsOptional()
  @IsInt()
  status?: number;
}
