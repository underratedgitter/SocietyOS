import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

describe('platform administrator bootstrap', () => {
  it('rejects an empty password input before loading database configuration', () => {
    const result = spawnSync(process.execPath, [
      '--import',
      'tsx',
      resolve(__dirname, '../src/cli/bootstrap-admin.ts'),
      '--email',
      'admin@example.test',
      '--name',
      'Fixture Admin',
    ], { cwd: resolve(__dirname, '..'), env: { NODE_ENV: 'test' }, input: '', encoding: 'utf8' });

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Provide a temporary password on standard input');
  });
  it('rolls back the administrator and suppresses database error details when audit recording fails', () => {
    const harness = `
      const prismaPath = require.resolve('@prisma/client');
      require(prismaPath);
      let userCreated = false;
      const client = {
        user: {
          findUnique: async () => null,
          create: async () => { userCreated = true; return { id: 'fixture-user' }; },
        },
        auditLog: { create: async () => { throw new Error('fixture-database-error'); } },
        $transaction: async (callback) => {
          try { return await callback(client); }
          catch (error) { userCreated = false; throw error; }
        },
        $disconnect: async () => {
          if (userCreated) process.exitCode = 2;
        },
      };
      require.cache[prismaPath].exports = { PrismaClient: class { constructor() { return client; } } };
      process.argv.push('--email', 'admin@example.test', '--name', 'Fixture Admin');
      require('./src/cli/bootstrap-admin.ts');
    `;
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--eval', harness], {
      cwd: resolve(__dirname, '..'),
      env: {
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://societyos:societyos@localhost:5432/societyos?schema=public',
        JWT_ACCESS_SECRET: 'ci-only-access-secret-not-for-production-0123456789',
      },
      input: 'fixture-temporary-password\n',
      encoding: 'utf8',
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).not.toContain('fixture-database-error');
    expect(result.stderr).toContain('Administrator bootstrap failed');
  });
});
