// Declaration file with no imports on purpose: a .ts file here would be compiled into the API's dist and move main.js
// (see apps/api/test/build-layout.spec.ts). Same values as ResidentRelationship in user-registration.ts.
type ResidentRelationship = 'OWNER' | 'TENANT' | 'FAMILY';
export {};

/** A problem found in one CSV row (row 1 is the header). Messages never contain cell values. */
export interface ImportIssue {
  row: number;
  column?: string;
  message: string;
}

export interface ImportCounts {
  create: number;
  skip: number;
}

export interface ImportSummary {
  /** Data rows in the file, valid or not. */
  totalRows: number;
  /** Rows without errors; the counts below describe only these. */
  validRows: number;
  buildings: ImportCounts;
  flats: ImportCounts;
  /** Residents are created as pending registrations; an administrator still approves each one. */
  residents: ImportCounts;
}

/** A parsed row echoed for review. Text cells are neutralised so a spreadsheet reads them as text. */
export interface ImportPreviewRow {
  row: number;
  building: string;
  flat: string;
  residentName: string | null;
  email: string | null;
  phone: string | null;
  relationship: ResidentRelationship | null;
}

/** POST /societies/:societyId/import/preview. Errors and warnings are capped; the counts are not. */
export interface ImportPreview {
  summary: ImportSummary;
  errors: ImportIssue[];
  warnings: ImportIssue[];
  errorCount: number;
  warningCount: number;
  sample: ImportPreviewRow[];
  /** True when the file has no errors and at least one row to apply. */
  canCommit: boolean;
}

/** POST /societies/:societyId/import/commit. `create` counts what this run created. */
export interface ImportCommitResult {
  summary: ImportSummary;
  warningCount: number;
}
