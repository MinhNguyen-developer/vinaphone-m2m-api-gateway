import { BadRequestException } from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import {
  IsInt,
  IsIn,
  ValidateNested,
  IsDefined,
  IsBoolean,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
export class AiPageDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100000) page?: number;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;
}
export class AiResultPageDto extends AiPageDto {
  @IsOptional()
  @Type(() => Number)
  @IsIn([20, 50, 100])
  declare pageSize?: number;
}
export class AiResourceSelectionDto {
  @IsUUID('4') sourceMessageId!: string;
  @IsUUID('4') resolutionId!: string;
  @IsUUID('4') candidateId!: string;
}
export class AiMessageDto {
  @IsUUID('4') requestId!: string;
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MinLength(1)
  @MaxLength(6000)
  content!: string;
  @IsOptional() @IsUUID('4') importId?: string;
  @IsOptional()
  @IsDefined()
  @ValidateNested()
  @Type(() => AiResourceSelectionDto)
  @Transform(({ value }: { value: unknown }) => {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).some(
        (k) => !['sourceMessageId', 'resolutionId', 'candidateId'].includes(k),
      )
    )
      throw new BadRequestException('Lựa chọn tài nguyên không hợp lệ');
    return value;
  })
  selection?: AiResourceSelectionDto;
}
export class AiConversationPageDto extends AiPageDto {
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === 'true' ? true : value === 'false' ? false : value,
  )
  @IsBoolean()
  archived?: boolean;
}
export class AiArchiveDto {
  @IsBoolean() archived!: boolean;
}
