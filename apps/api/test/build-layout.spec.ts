import { execFileSync } from 'child_process';
import { join, sep } from 'path';

const apiRoot = join(__dirname, '..');
const srcRoot = join(apiRoot, 'src') + sep;

// tsc infers rootDir from every non-declaration source file in the program. A .ts file outside
// src/ (for example in packages/shared-types) moves the output to dist/apps/api/src/main.js,
// and `node dist/main.js` (the start script, Dockerfile and CI) no longer finds the entrypoint.
describe('API build layout', () => {
  it('compiles only files under src/ so dist/main.js stays the entrypoint', () => {
    const tsc = require.resolve('typescript/bin/tsc');
    const listed = execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json', '--listFilesOnly'], {
      cwd: apiRoot,
      encoding: 'utf8',
    })
      .split('\n')
      .map((line) => line.trim())
      .filter((file) => file && !file.includes(`${sep}node_modules${sep}`) && !file.endsWith('.d.ts'));

    expect(listed.filter((file) => !file.startsWith(srcRoot))).toEqual([]);
  }, 60_000);
});
