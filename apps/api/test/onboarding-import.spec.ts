import {
  IMPORT_LIMITS,
  neutralizeFormula,
  parseOnboardingCsv,
} from '../src/societies/onboarding-import';

const HEADER = 'building,flat,floor,resident_name,phone,email,relationship';

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return (err as { code?: string }).code;
  }
  return undefined;
}

describe('parseOnboardingCsv', () => {
  it('parses every column, tolerating a BOM, CRLF, quoted commas and doubled quotes', () => {
    const csv = `\uFEFF${HEADER}\r\nTower A,A-101,1,"Rao, Asha",+91 98765 43210,Asha@Example.com,tenant\r\n"Tower ""B""",B-7,,,,,\r\n`;
    const parsed = parseOnboardingCsv(csv);
    expect(parsed.errors).toEqual([]);
    expect(parsed.totalRows).toBe(2);
    expect(parsed.rows).toEqual([
      {
        row: 2, building: 'Tower A', flat: 'A-101', floor: '1', residentName: 'Rao, Asha',
        phone: '+919876543210', email: 'asha@example.com', relationship: 'TENANT',
      },
      { row: 3, building: 'Tower "B"', flat: 'B-7' },
    ]);
  });

  it('accepts only building and flat, in any column order and header case', () => {
    const parsed = parseOnboardingCsv(' Flat ,BUILDING\nA-1,Tower A\n');
    expect(parsed.errors).toEqual([]);
    expect(parsed.rows).toEqual([{ row: 2, building: 'Tower A', flat: 'A-1' }]);
  });

  it('defaults the relationship to FAMILY, as self-registration does', () => {
    const parsed = parseOnboardingCsv(`${HEADER}\nTower A,A-1,,Asha Rao,,asha@example.com,\n`);
    expect(parsed.rows[0]).toMatchObject({ relationship: 'FAMILY' });
  });

  it('skips blank lines but keeps row numbers aligned with the file', () => {
    const parsed = parseOnboardingCsv('building,flat\nTower A,A-1\n\nTower A,A-2\n');
    expect(parsed.rows.map((row) => row.row)).toEqual([2, 4]);
  });

  describe('limits', () => {
    it('rejects an empty or header-only file', () => {
      expect(codeOf(() => parseOnboardingCsv(''))).toBe('CSV_EMPTY');
      expect(codeOf(() => parseOnboardingCsv('building,flat\n'))).toBe('CSV_EMPTY');
    });

    it('rejects input over the byte limit, counting UTF-8 bytes rather than characters', () => {
      const wide = 'é'.repeat(IMPORT_LIMITS.maxBytes / 2 + 1);
      expect(wide.length).toBeLessThan(IMPORT_LIMITS.maxBytes);
      expect(codeOf(() => parseOnboardingCsv(wide))).toBe('CSV_TOO_LARGE');
    });

    it('rejects more than the maximum number of data rows', () => {
      const rows = Array.from({ length: IMPORT_LIMITS.maxRows + 1 }, (_, index) => `T,${index}`);
      expect(codeOf(() => parseOnboardingCsv(['building,flat', ...rows].join('\n')))).toBe('CSV_TOO_MANY_ROWS');
      const atLimit = rows.slice(0, IMPORT_LIMITS.maxRows);
      expect(parseOnboardingCsv(['building,flat', ...atLimit].join('\n')).rows).toHaveLength(IMPORT_LIMITS.maxRows);
    });

    it('rejects text that is not valid UTF-8 (replacement or NUL characters)', () => {
      expect(codeOf(() => parseOnboardingCsv('building,flat\nT\uFFFDA,1\n'))).toBe('CSV_INVALID_ENCODING');
      expect(codeOf(() => parseOnboardingCsv('building,flat\nT\u0000A,1\n'))).toBe('CSV_INVALID_ENCODING');
    });

    it('rejects unterminated quotes and stray quotes', () => {
      expect(codeOf(() => parseOnboardingCsv('building,flat\n"Tower A,1\n'))).toBe('CSV_MALFORMED');
      expect(codeOf(() => parseOnboardingCsv('building,flat\nTo"wer,1\n'))).toBe('CSV_MALFORMED');
      expect(codeOf(() => parseOnboardingCsv('building,flat\n"Tower"A,1\n'))).toBe('CSV_MALFORMED');
    });

    it('requires the building and flat columns and rejects duplicate columns', () => {
      expect(codeOf(() => parseOnboardingCsv('building,floor\nA,1\n'))).toBe('CSV_MISSING_COLUMNS');
      expect(codeOf(() => parseOnboardingCsv('building,flat,flat\nA,1,2\n'))).toBe('CSV_DUPLICATE_COLUMNS');
    });

    it('warns once about unknown columns without reading them', () => {
      const parsed = parseOnboardingCsv('building,flat,notes\nTower A,A-1,=cmd\n');
      expect(parsed.errors).toEqual([]);
      expect(parsed.rows).toEqual([{ row: 2, building: 'Tower A', flat: 'A-1' }]);
      expect(parsed.warnings).toEqual([{ row: 1, message: '1 unrecognised column was ignored' }]);
    });

    it('flags an over-long cell as a row error instead of storing it', () => {
      const parsed = parseOnboardingCsv(`building,flat\n${'x'.repeat(IMPORT_LIMITS.maxCellLength + 1)},A-1\n`);
      expect(parsed.rows).toEqual([]);
      expect(parsed.errors).toEqual([{ row: 2, column: 'building', message: 'is too long' }]);
    });
  });

  describe('row validation', () => {
    const errorsFor = (line: string) => parseOnboardingCsv(`${HEADER}\n${line}\n`).errors;

    it('requires building and flat', () => {
      expect(errorsFor(',A-1,,,,,')).toEqual([{ row: 2, column: 'building', message: 'is required' }]);
      expect(errorsFor('Tower A,,,,,,')).toEqual([{ row: 2, column: 'flat', message: 'is required' }]);
    });

    it('applies the flat-number rules of the Add flat form', () => {
      expect(errorsFor('Tower A,-1,,,,,')).toEqual([
        { row: 2, column: 'flat', message: 'may use letters, numbers, dots, slashes and hyphens, starting with a letter or number' },
      ]);
      expect(errorsFor(`Tower A,${'1'.repeat(21)},,,,,`)[0]).toMatchObject({ column: 'flat' });
    });

    it('validates floor as a number or G, and warns that it is not stored', () => {
      const bad = errorsFor('Tower A,A-1,top,,,,');
      expect(bad).toEqual([{ row: 2, column: 'floor', message: 'must be a whole number or G' }]);
      const ok = parseOnboardingCsv(`${HEADER}\nTower A,A-1,G,,,,\nTower A,A-2,-1,,,,\n`);
      expect(ok.errors).toEqual([]);
      expect(ok.warnings).toEqual([{ row: 1, message: 'floor values are checked but not stored; flats have no floor field' }]);
    });

    it('needs both a name and an email for a resident', () => {
      expect(errorsFor('Tower A,A-1,,Asha Rao,,,')).toEqual([{ row: 2, column: 'email', message: 'is required for a resident' }]);
      expect(errorsFor('Tower A,A-1,,,,asha@example.com,')).toEqual([{ row: 2, column: 'resident_name', message: 'is required for a resident' }]);
      expect(errorsFor('Tower A,A-1,,,+919876543210,,')).toHaveLength(2);
    });

    it('rejects invalid emails, phones, names and relationships', () => {
      expect(errorsFor('Tower A,A-1,,Asha Rao,,not-an-email,')).toEqual([{ row: 2, column: 'email', message: 'is not a valid email address' }]);
      expect(errorsFor('Tower A,A-1,,Asha Rao,12345,asha@example.com,')).toEqual([{ row: 2, column: 'phone', message: 'must be 7 to 15 digits, optionally starting with +' }]);
      expect(errorsFor('Tower A,A-1,,A,,asha@example.com,')).toEqual([{ row: 2, column: 'resident_name', message: 'must be 2 to 120 characters' }]);
      expect(errorsFor('Tower A,A-1,,Asha Rao,,asha@example.com,BOSS')).toEqual([{ row: 2, column: 'relationship', message: 'must be OWNER, TENANT or FAMILY' }]);
    });

    it('rejects control characters, including newlines inside quoted cells', () => {
      expect(errorsFor('"Tower\nA",A-1,,,,,')).toEqual([{ row: 2, column: 'building', message: 'contains control characters' }]);
    });

    it('reports rows with errors but keeps the valid ones', () => {
      const parsed = parseOnboardingCsv('building,flat\nTower A,A-1\n,A-2\nTower A,A-3\n');
      expect(parsed.totalRows).toBe(3);
      expect(parsed.rows.map((row) => row.row)).toEqual([2, 4]);
      expect(parsed.errors).toHaveLength(1);
    });

    it('never puts a cell value in an error or warning message', () => {
      const secret = 'zq7-secret-marker';
      const parsed = parseOnboardingCsv(`${HEADER}\nTower A,A-1,${secret},${secret},${secret},${secret}@,${secret}\n`);
      expect(parsed.errors.length).toBeGreaterThan(0);
      expect(JSON.stringify([parsed.errors, parsed.warnings])).not.toContain(secret);
    });
  });

  describe('duplicate residents', () => {
    it('ignores a repeated resident on the same flat with a warning', () => {
      const parsed = parseOnboardingCsv(`${HEADER}\nTower A,A-1,,Asha Rao,,asha@example.com,OWNER\ntower a,a-1,,Asha Rao,,ASHA@example.com,OWNER\n`);
      expect(parsed.errors).toEqual([]);
      expect(parsed.rows).toHaveLength(2);
      expect(parsed.rows[1]).toEqual({ row: 3, building: 'tower a', flat: 'a-1' });
      expect(parsed.warnings).toEqual([{ row: 3, column: 'email', message: 'repeats an earlier row for the same flat; the resident was ignored' }]);
    });

    it('rejects the same email on two flats, because a registration requests one flat', () => {
      const parsed = parseOnboardingCsv(`${HEADER}\nTower A,A-1,,Asha Rao,,asha@example.com,\nTower A,A-2,,Asha Rao,,asha@example.com,\n`);
      expect(parsed.errors).toEqual([{ row: 3, column: 'email', message: 'is already used for a different flat in this file' }]);
      expect(parsed.rows.map((row) => row.row)).toEqual([2]);
    });
  });
});

describe('neutralizeFormula', () => {
  it.each(['=1+1', '+919876543210', '-2+3', '@SUM(A1)', '  =cmd', '\tcmd', '\rcmd', '＝1', '＋1', '－1', '＠x', '\uFEFF=1'])(
    'prefixes %j so a spreadsheet reads it as text',
    (value) => {
      expect(neutralizeFormula(value)).toBe(`'${value}`);
    },
  );

  it.each(['Tower A', 'A-101', 'asha@example.com', "O'Brien", '', '1+1'])('leaves %j unchanged', (value) => {
    expect(neutralizeFormula(value)).toBe(value);
  });
});
