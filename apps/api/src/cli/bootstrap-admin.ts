/**
 * Creates the first platform administrator for a fresh production database.
 * Runs without Nest so it can be executed from the API image:
 *
 *   node dist/cli/bootstrap-admin.js --email ops@example.com --name "Ops" < password-file
 *
 * The account requires a password change at first sign-in. The password is read
 * from standard input. Existing users are never modified by this command.
 */
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { readFileSync } from 'node:fs';
import { getEnv } from '../config';

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0) {
    const value = process.argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`--${name} requires a value`);
    return value;
  }
  const inline = process.argv.find((value) => value.startsWith(`--${name}=`));
  return inline ? inline.slice(name.length + 3) : undefined;
}

async function main(): Promise<void> {
  const email = (argument('email') || process.env.BOOTSTRAP_ADMIN_EMAIL || '').trim().toLowerCase();
  const name = (argument('name') || process.env.BOOTSTRAP_ADMIN_NAME || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Provide a valid --email (or BOOTSTRAP_ADMIN_EMAIL)');
  }
  if (name.length < 2 || name.length > 120) {
    throw new Error('Provide a --name between 2 and 120 characters (or BOOTSTRAP_ADMIN_NAME)');
  }
  if (process.stdin.isTTY) throw new Error('Provide a temporary password on standard input');
  const temporaryPassword = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  const passwordLength = Buffer.byteLength(temporaryPassword, 'utf8');
  if (passwordLength < 16 || passwordLength > 72 || /[\r\n\0]/.test(temporaryPassword)) {
    throw new Error('Provide a temporary password on standard input as a single line of 16 to 72 bytes');
  }

  const { databaseUrl } = getEnv();
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const passwordHash = await bcrypt.hash(temporaryPassword, 12);
    const created = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('bootstrap-admin'), hashtext(current_schema()))`;
      // RLS_BYPASS: BOOTSTRAP_ADMIN_CLI (writes global PLATFORM_ADMIN_BOOTSTRAPPED AuditLog with societyId = NULL)
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      if (await tx.user.findFirst({ where: { isPlatformAdmin: true }, select: { id: true } })) {
        return 'admin-exists';
      }
      if (await tx.user.findUnique({ where: { email }, select: { id: true } })) {
        return 'email-exists';
      }
      const user = await tx.user.create({
        data: {
          name,
          email,
          passwordHash,
          isPlatformAdmin: true,
          mustChangePassword: true,
        },
      });
      await tx.auditLog.create({
        data: {
          actorUserId: user.id,
          actorRole: 'PLATFORM_ADMIN',
          action: 'PLATFORM_ADMIN_BOOTSTRAPPED',
          entityType: 'User',
          entityId: user.id,
          meta: { email, source: 'cli' },
        },
      });
      return 'created';
    }).catch(() => {
      throw new Error('Administrator bootstrap failed while writing the user or audit record');
    });
    if (created === 'admin-exists') {
      throw new Error('A platform administrator already exists. Use the normal sign-in flow.');
    }
    if (created === 'email-exists') {
      throw new Error(
        'A user with this email already exists. Bootstrap never resets existing accounts; use the normal sign-in flow.',
      );
    }

    console.log('Platform administrator created.');
    console.log(`  email: ${email}`);
    console.log('Set up two-step verification and change the password at first sign-in.');
  } finally {
    await prisma.$disconnect();
  }
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
