import { IsString, MaxLength } from 'class-validator';
import { IMPORT_LIMITS } from './onboarding-import';

export class ImportCsvDto {
  /** The CSV text. The byte limit is enforced by the parser; this bounds the string before it gets there. */
  @IsString()
  @MaxLength(IMPORT_LIMITS.maxBytes)
  csv!: string;
}
