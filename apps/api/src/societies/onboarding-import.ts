import { isEmail } from 'class-validator';
import type { ImportIssue } from '../../../../packages/shared-types/src/onboarding-import';
import { AppException } from '../common/app.exception';

/**
 * Limits for the CSV onboarding import. The API's JSON body limit is 100 kB, so the CSV is sent
 * as a JSON string and capped below that; larger societies import in batches (re-running is safe).
 */
export const IMPORT_LIMITS = {
  maxBytes: 64 * 1024,
  maxRows: 500,
  maxCellLength: 200,
} as const;

export type ImportRelationship = 'OWNER' | 'TENANT' | 'FAMILY';

export interface ImportRow {
  /** Row number in the file; the header is row 1. */
  row: number;
  building: string;
  flat: string;
  floor?: string;
  residentName?: string;
  email?: string;
  phone?: string;
  relationship?: ImportRelationship;
}

export interface ParsedImport {
  totalRows: number;
  /** Rows without errors, with values trimmed and normalised (stored as given, not neutralised). */
  rows: ImportRow[];
  errors: ImportIssue[];
  warnings: ImportIssue[];
}

const COLUMNS = ['building', 'flat', 'floor', 'resident_name', 'phone', 'email', 'relationship'] as const;
type Column = (typeof COLUMNS)[number];

const FLAT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9./-]*$/;
const FLOOR_PATTERN = /^(?:G|-?\d{1,3})$/i;
const PHONE_PATTERN = /^\+?\d{7,15}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const RELATIONSHIPS: readonly ImportRelationship[] = ['OWNER', 'TENANT', 'FAMILY'];

/** Same rule as the expenses export: a cell a spreadsheet would run as a formula gets a leading quote. */
const FORMULA_PREFIX = /^[\t\r\n]|^[\s\uFEFF]*[=+\-@＝＋－＠]/u;

export function neutralizeFormula(value: string): string {
  return FORMULA_PREFIX.test(value) ? `'${value}` : value;
}

/** Case-insensitive identity of a building name or flat number (cells are already trimmed and spaced). */
export function importKey(value: string): string {
  return value.toLowerCase();
}

function fatal(code: string, message: string): never {
  throw AppException.unprocessable(code, message);
}

/** RFC 4180 records. Quotes only open at the start of a cell, and nothing may follow a closing quote. */
function readRecords(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  let closed = false;
  let dataRows = 0;
  const endRecord = () => {
    record.push(field);
    const blank = record.length === 1 && record[0].trim() === '';
    if (!blank && records.length > 0 && ++dataRows > IMPORT_LIMITS.maxRows) {
      fatal('CSV_TOO_MANY_ROWS', `A file can hold at most ${IMPORT_LIMITS.maxRows} rows; import larger societies in batches`);
    }
    records.push(record);
    record = [];
    field = '';
    closed = false;
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char !== '"') field += char;
      else if (text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (char === '"') {
      if (field !== '' || closed) fatal('CSV_MALFORMED', 'The file has a stray quote character');
      quoted = true;
    } else if (char === ',') {
      record.push(field);
      field = '';
      closed = false;
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index += 1;
      endRecord();
    } else if (closed) {
      fatal('CSV_MALFORMED', 'The file has text after a closing quote');
    } else {
      field += char;
    }
  }
  if (quoted) fatal('CSV_MALFORMED', 'The file has an unterminated quoted cell');
  if (field !== '' || record.length > 0) endRecord();
  return records;
}

function readHeader(cells: string[]): { index: Map<Column, number>; ignored: number } {
  const index = new Map<Column, number>();
  let ignored = 0;
  for (const [position, cell] of cells.entries()) {
    const name = cell.trim().toLowerCase();
    const column = COLUMNS.find((candidate) => candidate === name);
    if (!column) ignored += 1;
    else if (index.has(column)) fatal('CSV_DUPLICATE_COLUMNS', 'A column appears more than once in the header');
    else index.set(column, position);
  }
  if (!index.has('building') || !index.has('flat')) {
    fatal('CSV_MISSING_COLUMNS', 'The header must include the building and flat columns');
  }
  return { index, ignored };
}

/**
 * Parses and validates an onboarding CSV: building,flat,floor?,resident_name?,phone?,email?,relationship?.
 * Throws for file-level problems (size, encoding, structure); cell problems come back as row errors.
 * Messages describe the rule, never the cell, so errors are safe to log and to show.
 */
export function parseOnboardingCsv(input: string): ParsedImport {
  if (Buffer.byteLength(input, 'utf8') > IMPORT_LIMITS.maxBytes) {
    fatal('CSV_TOO_LARGE', `A file can be at most ${IMPORT_LIMITS.maxBytes / 1024} KiB`);
  }
  if (input.includes('\uFFFD') || input.includes('\u0000')) {
    fatal('CSV_INVALID_ENCODING', 'The file must be UTF-8 text');
  }
  const records = readRecords(input.replace(/^\uFEFF/, ''));
  if (records.length < 2 || records.slice(1).every((record) => record.length === 1 && record[0].trim() === '')) {
    fatal('CSV_EMPTY', 'The file has no data rows');
  }
  const { index, ignored } = readHeader(records[0]);

  const errors: ImportIssue[] = [];
  const warnings: ImportIssue[] = [];
  if (ignored > 0) {
    warnings.push({ row: 1, message: `${ignored} unrecognised column${ignored === 1 ? ' was' : 's were'} ignored` });
  }

  const rows: ImportRow[] = [];
  const residentFlat = new Map<string, string>();
  let floorsSeen = false;
  let totalRows = 0;

  for (const [position, record] of records.entries()) {
    if (position === 0 || (record.length === 1 && record[0].trim() === '')) continue;
    totalRows += 1;
    const row = position + 1;
    const rowErrors: ImportIssue[] = [];
    const fail = (column: Column, message: string) => rowErrors.push({ row, column, message });
    const cell = (column: Column): string => {
      const value = (record[index.get(column) ?? -1] ?? '').trim();
      if (value.length > IMPORT_LIMITS.maxCellLength) {
        fail(column, 'is too long');
        return '';
      }
      if (CONTROL_CHARACTERS.test(value)) {
        fail(column, 'contains control characters');
        return '';
      }
      return value;
    };
    const text = (column: Column) => cell(column).replace(/\s+/g, ' ');
    const failed = () => rowErrors.length;

    const before = failed();
    const building = text('building');
    if (failed() === before) {
      if (!building) fail('building', 'is required');
      else if (building.length > 120) fail('building', 'must be 1 to 120 characters');
    }
    const flatBefore = failed();
    const flat = cell('flat');
    if (failed() === flatBefore) {
      if (!flat) fail('flat', 'is required');
      else if (flat.length > 20) fail('flat', 'must be 1 to 20 characters');
      else if (!FLAT_PATTERN.test(flat)) {
        fail('flat', 'may use letters, numbers, dots, slashes and hyphens, starting with a letter or number');
      }
    }
    const floorBefore = failed();
    const floor = cell('floor');
    if (failed() === floorBefore && floor) {
      if (FLOOR_PATTERN.test(floor)) floorsSeen = true;
      else fail('floor', 'must be a whole number or G');
    }

    const nameBefore = failed();
    const residentName = text('resident_name');
    const nameOk = failed() === nameBefore;
    const emailBefore = failed();
    const emailCell = cell('email').toLowerCase();
    const emailOk = failed() === emailBefore;
    const phoneBefore = failed();
    const phoneCell = cell('phone');
    const phoneOk = failed() === phoneBefore;
    const relBefore = failed();
    const relationshipCell = cell('relationship').toUpperCase();
    const relOk = failed() === relBefore;

    const hasResident = Boolean(residentName || emailCell || phoneCell || relationshipCell);
    if (hasResident) {
      if (nameOk) {
        if (!residentName) fail('resident_name', 'is required for a resident');
        else if (residentName.length < 2 || residentName.length > 120) fail('resident_name', 'must be 2 to 120 characters');
      }
      if (emailOk) {
        if (!emailCell) fail('email', 'is required for a resident');
        else if (emailCell.length > 254 || !/^[a-z0-9]/.test(emailCell) || !isEmail(emailCell)) {
          fail('email', 'is not a valid email address');
        }
      }
      if (phoneOk && phoneCell && !PHONE_PATTERN.test(phoneCell.replace(/[\s().-]/g, ''))) {
        fail('phone', 'must be 7 to 15 digits, optionally starting with +');
      }
      if (relOk && relationshipCell && !RELATIONSHIPS.includes(relationshipCell as ImportRelationship)) {
        fail('relationship', 'must be OWNER, TENANT or FAMILY');
      }
    }

    if (rowErrors.length > 0) {
      errors.push(...rowErrors);
      continue;
    }

    const parsed: ImportRow = { row, building, flat };
    if (floor) parsed.floor = floor;
    if (hasResident) {
      const flatKey = `${importKey(building)}\u0000${importKey(flat)}`;
      const earlier = residentFlat.get(emailCell);
      if (earlier === undefined) {
        residentFlat.set(emailCell, flatKey);
        parsed.residentName = residentName;
        parsed.email = emailCell;
        if (phoneCell) parsed.phone = phoneCell.replace(/[\s().-]/g, '');
        parsed.relationship = (relationshipCell || 'FAMILY') as ImportRelationship;
      } else if (earlier === flatKey) {
        warnings.push({ row, column: 'email', message: 'repeats an earlier row for the same flat; the resident was ignored' });
      } else {
        errors.push({ row, column: 'email', message: 'is already used for a different flat in this file' });
        continue;
      }
    }
    rows.push(parsed);
  }

  if (floorsSeen) {
    warnings.push({ row: 1, message: 'floor values are checked but not stored; flats have no floor field' });
  }
  return { totalRows, rows, errors, warnings };
}
