import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

describe('unit test environment isolation', () => {
  const originalCwd = process.cwd();
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'societyos-env-'));
    writeFileSync(join(dir, '.env'), 'ISOLATION_PROBE=from-local-env-file\n');
    process.chdir(dir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
    delete process.env.ISOLATION_PROBE;
  });

  it('does not load a developer .env file when the config module is imported', async () => {
    await jest.isolateModulesAsync(async () => {
      await import('../src/config/env');
    });

    expect(process.env.ISOLATION_PROBE).toBeUndefined();
  });

  it('gives loadEnv a database URL so a clean clone can run the unit suite', () => {
    // Specs that need a missing DATABASE_URL delete it themselves.
    expect(process.env.DATABASE_URL).toBeTruthy();
  });
});
