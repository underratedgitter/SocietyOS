import { Transform, TransformFnParams, Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsDateString, IsIn, IsInt,
  IsNotEmpty, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min,
} from 'class-validator';
import type { PollAudience, PollMode } from '@prisma/client';

function trimText({ value }: TransformFnParams): unknown {
  return typeof value === 'string' ? value.trim() : value;
}

function trimOptions({ value }: TransformFnParams): unknown {
  return Array.isArray(value)
    ? value.map((option: unknown) => typeof option === 'string' ? option.trim() : option)
    : value;
}

export class CreatePollDto {
  @Transform(trimText)
  @IsString()
  @IsNotEmpty()
  @MaxLength(240)
  question!: string;

  @Transform(trimOptions)
  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(10)
  @ArrayUnique((value: unknown) => typeof value === 'string' ? value.toLowerCase() : value)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(120, { each: true })
  options!: string[];

  @IsIn(['SINGLE', 'MULTIPLE'])
  mode!: PollMode;

  @IsIn(['SOCIETY', 'BUILDING', 'OWNERS'])
  audience!: PollAudience;

  @IsOptional()
  @IsUUID()
  buildingId?: string;

  @IsOptional()
  @IsBoolean()
  liveResults?: boolean;

  @IsDateString({ strict: true, strictSeparator: true })
  @Matches(/T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/)
  opensAt!: string;

  @IsDateString({ strict: true, strictSeparator: true })
  @Matches(/T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/)
  closesAt!: string;
}

export class PutPollVoteDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(9, { each: true })
  choices!: number[];
}

export class ListCommunityQueryDto {
  @IsOptional()
  @IsUUID()
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class ExpenseMonthDto {
  @Matches(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/)
  month!: string;
}

export class ListExpensesQueryDto extends ListCommunityQueryDto {
  @Matches(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/)
  month!: string;
}

export class CreateExpenseDto {
  @Transform(trimText)
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  category!: string;

  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  amountMinor!: number;

  @Matches(/^[1-9]\d{3}-\d{2}-\d{2}$/)
  @IsDateString({ strict: true })
  expenseDate!: string;

  @Transform(trimText)
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  vendor!: string;

  @Transform(trimText)
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  @Transform(trimText)
  @IsOptional()
  @IsString()
  @MaxLength(500)
  receiptReference?: string;
}
