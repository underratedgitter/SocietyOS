import { createHash, randomBytes } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { totpAtStep } from '../src/auth/totp';

type LoginChallenge = { mode: 'enroll'; manualKey: string } | { mode: 'verify' };

/** Gives repeated integration sign-ins a fresh recovery code without waiting for the TOTP clock. */
export async function testMfaCode(email: string, challenge: LoginChallenge): Promise<string> {
  if (challenge.mode === 'enroll') {
    return totpAtStep(challenge.manualKey, Math.floor(Date.now() / 30_000));
  }

  const code = randomBytes(16).toString('base64url');
  const hash = createHash('sha256').update(code).digest('hex');
  const prisma = new PrismaClient({
    datasourceUrl: process.env.DATABASE_URL ??
      'postgresql://societyos:societyos@localhost:5432/societyos?schema=public',
  });
  try {
    await prisma.user.update({
      where: { email },
      data: { mfaRecoveryHashes: { push: hash } },
      select: { id: true },
    });
  } finally {
    await prisma.$disconnect();
  }
  return code;
}
