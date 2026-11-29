import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/** Keeps the bypass inventory in docs/RLS.md in step with the bypass sites in the code. */
const SRC = join(__dirname, '..', 'src');
const DOC = readFileSync(join(__dirname, '..', '..', '..', 'docs', 'RLS.md'), 'utf8');
const MARKER = /runWithRlsBypass\('([A-Z0-9_]+)'|@RlsBypass\('([A-Z0-9_]+)'\)|RLS_BYPASS: ([A-Z0-9_]+)/g;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

const files = sources(SRC).map((path) => ({ path: relative(SRC, path), text: readFileSync(path, 'utf8') }));

function codeReasons(): Set<string> {
  const reasons = new Set<string>();
  for (const { text } of files) {
    for (const match of text.matchAll(MARKER)) reasons.add(match[1] ?? match[2] ?? match[3]);
  }
  return reasons;
}

function documentedReasons(): Set<string> {
  const section = DOC.split('## Bypass inventory')[1]?.split('\n## ')[0] ?? '';
  return new Set([...section.matchAll(/^\| `([A-Z0-9_]+)` \|/gm)].map((match) => match[1]));
}

describe('RLS bypass inventory', () => {
  it('documents every bypass reason used in the code, and only those', () => {
    const inCode = [...codeReasons()].sort();
    expect(inCode.length).toBeGreaterThan(0);
    expect([...documentedReasons()].sort()).toEqual(inCode);
  });

  it('marks every bypass call: runWithRlsBypass is only ever called with a literal reason', () => {
    const unmarked = files.flatMap(({ path, text }) =>
      [...text.matchAll(/runWithRlsBypass\(([^)]{0,40})/g)]
        .filter((match) => !/^'[A-Z0-9_]+'/.test(match[1]) && path !== 'common/rls-context.ts')
        .map((match) => `${path}: runWithRlsBypass(${match[1]}`),
    );
    expect(unmarked).toEqual([]);
  });

  it('sets app.bypass_rls only in PrismaService and the marked bootstrap CLI', () => {
    const writers = files
      .filter(({ text }) => /set_config\('app\.bypass_rls'/.test(text))
      .map(({ path }) => path)
      .sort();
    expect(writers).toEqual(['cli/bootstrap-admin.ts', 'common/prisma.service.ts']);
  });
});
