import { PrismaClient } from '@prisma/client';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

describe('bootstrap-admin CLI', () => {
  const schema = `bootstrap_test_${randomBytes(8).toString('hex')}`;
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set('schema', schema);
  const prisma = new PrismaClient({ datasourceUrl: url.toString() });

  function bootstrap(email: string): Promise<number | null> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        '--import', 'tsx', 'src/cli/bootstrap-admin.ts', '--email', email, '--name', 'Fixture Admin',
      ], {
        env: { ...process.env, DATABASE_URL: url.toString(), NODE_ENV: 'test' },
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      child.on('error', reject);
      child.stdin.on('error', reject);
      child.on('close', resolve);
      child.stdin.end('synthetic-bootstrap-password\n');
    });
  }

  beforeAll(async () => {
    await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    await prisma.$executeRawUnsafe(`CREATE TABLE "${schema}"."User" (LIKE public."User" INCLUDING ALL)`);
    await prisma.$executeRawUnsafe(`CREATE TABLE "${schema}"."AuditLog" (LIKE public."AuditLog" INCLUDING ALL)`);
  });

  afterAll(async () => {
    try {
      await prisma.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await prisma.$disconnect();
    }
  });

  it('rolls back user creation when writing the audit record fails', async () => {
    await prisma.$executeRaw`ALTER TABLE "AuditLog" ADD CONSTRAINT reject_bootstrap CHECK (action <> 'PLATFORM_ADMIN_BOOTSTRAPPED')`;
    try {
      expect(await bootstrap('rollback@example.invalid')).toBe(1);
      expect(await prisma.user.count()).toBe(0);
      expect(await prisma.auditLog.count()).toBe(0);
    } finally {
      await prisma.$executeRaw`ALTER TABLE "AuditLog" DROP CONSTRAINT reject_bootstrap`;
    }
  });

  it('creates exactly one first administrator across simultaneous runs with different emails', async () => {
    const exits = await Promise.all([bootstrap('first@example.invalid'), bootstrap('second@example.invalid')]);
    expect(exits.sort()).toEqual([0, 1]);
    const users = await prisma.user.findMany();
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ isPlatformAdmin: true, mustChangePassword: true });
    expect(await prisma.auditLog.findMany()).toMatchObject([
      { actorUserId: users[0].id, action: 'PLATFORM_ADMIN_BOOTSTRAPPED' },
    ]);
    expect(await bootstrap('later@example.invalid')).toBe(1);
  });
});
