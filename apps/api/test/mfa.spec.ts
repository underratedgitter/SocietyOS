import bcrypt from 'bcryptjs';
import { AuthService } from '../src/auth/auth.service';
import { AuthController } from '../src/auth/auth.controller';
import { AuthedRequest } from '../src/auth/jwt-auth.guard';
import { readMfaChallenge } from '../src/auth/mfa-challenge';
import { matchTotpStep, totpAtStep } from '../src/auth/totp';
import { resetEnvCacheForTests } from '../src/config';
import { PrismaService } from '../src/common/prisma.service';
import { RateLimitService } from '../src/common/rate-limit.service';
import { Response } from 'express';

const RFC_KEY = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const PASSWORD = 'Integration#1234';

describe('TOTP', () => {
  it.each([
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
    [2000000000, '279037'],
    [20000000000, '353130'],
  ])('matches the six-digit truncation of the RFC 6238 SHA-1 vector at %i', (seconds, code) => {
    expect(totpAtStep(RFC_KEY, Math.floor(seconds / 30))).toBe(code);
  });

  it('accepts one step of skew and refuses previously used or older steps', () => {
    const now = 300_000;
    expect(matchTotpStep(RFC_KEY, totpAtStep(RFC_KEY, 9), now, null)).toBe(9);
    expect(matchTotpStep(RFC_KEY, totpAtStep(RFC_KEY, 11), now, null)).toBe(11);
    expect(matchTotpStep(RFC_KEY, totpAtStep(RFC_KEY, 8), now, null)).toBeNull();
    expect(matchTotpStep(RFC_KEY, totpAtStep(RFC_KEY, 12), now, null)).toBeNull();
    expect(matchTotpStep(RFC_KEY, totpAtStep(RFC_KEY, 10), now, 10)).toBeNull();
    expect(matchTotpStep(RFC_KEY, totpAtStep(RFC_KEY, 10), now, 11)).toBeNull();
  });
});

describe('Privileged sign-in', () => {
  beforeAll(() => {
    process.env.DATABASE_URL ||= 'postgresql://u:p@localhost:5432/db';
    resetEnvCacheForTests();
  });

  function fixture() {
    const user = {
      id: USER_ID, email: 'admin@example.com', name: 'Admin', phone: null,
      isPlatformAdmin: true, mustChangePassword: true, passwordHash: bcrypt.hashSync(PASSWORD, 4),
      mfaSecret: null as string | null, mfaEnrollmentId: null as string | null,
      mfaLastStep: null as number | null, mfaRecoveryHashes: [] as string[], mfaRevision: 0,
    };
    const db = {
      user: {
        findUnique: jest.fn(async () => ({ ...user })),
        updateMany: jest.fn(async ({ where, data }: {
          where: { mfaRevision: number };
          data: Partial<Omit<typeof user, 'mfaRevision'>> & { mfaRevision: { increment: number } };
        }) => {
          if (where.mfaRevision !== user.mfaRevision) return { count: 0 };
          const { mfaRevision, ...fields } = data;
          Object.assign(user, fields);
          user.mfaRevision += mfaRevision.increment;
          return { count: 1 };
        }),
      },
      session: { create: jest.fn().mockResolvedValue({ id: USER_ID }) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn((run: (tx: unknown) => Promise<unknown>) => run(db)),
    };
    const service = new AuthService(db as unknown as PrismaService);
    return { service, db, user };
  }

  it('checks concurrent passwords off the API thread before issuing a challenge', async () => {
    const { service, db, user } = fixture();
    const compare = jest.spyOn(bcrypt, 'compare');
    const compareSync = jest.spyOn(bcrypt, 'compareSync');
    try {
      await Promise.all([
        expect(service.login(user.email, 'wrong-password')).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' }),
        expect(service.login(user.email, PASSWORD)).resolves.toMatchObject({ mfaRequired: true, mode: 'enroll' }),
      ]);
      expect(compare).not.toHaveBeenCalled();
      expect(compareSync).not.toHaveBeenCalled();
      expect(db.session.create).not.toHaveBeenCalled();
    } finally {
      compare.mockRestore();
      compareSync.mockRestore();
    }
  });

  it('issues no session until enrollment, then enforces recovery-code and challenge single use', async () => {
    const { service, db, user } = fixture();
    const enrolled = await service.login(user.email, PASSWORD);
    expect(enrolled).toMatchObject({ mfaRequired: true, mode: 'enroll' });
    expect(enrolled).not.toHaveProperty('accessToken');
    expect(db.session.create).not.toHaveBeenCalled();
    if (!('mfaRequired' in enrolled) || enrolled.mode !== 'enroll') throw new Error('Expected enrollment');
    const code = totpAtStep(enrolled.manualKey, Math.floor(Date.now() / 30_000));
    const setup = await service.verifyMfa(readMfaChallenge(enrolled.challenge), code);
    expect(setup.user.mustChangePassword).toBe(true);
    expect(setup.recoveryCodes).toHaveLength(10);
    expect(user.mfaSecret).toBeTruthy();
    expect(user.mfaSecret).not.toBe(enrolled.manualKey);
    const [recovery] = setup.recoveryCodes ?? [];
    expect(user.mfaRecoveryHashes).toHaveLength(10);
    expect(user.mfaRecoveryHashes).not.toContain(recovery);
    const login = await service.login(user.email, PASSWORD);
    expect(login).toMatchObject({ mfaRequired: true, mode: 'verify' });
    expect(login).not.toHaveProperty('manualKey');
    if (!('mfaRequired' in login)) throw new Error('Expected challenge');
    await expect(service.verifyMfa(readMfaChallenge(login.challenge), code)).rejects.toMatchObject({ code: 'INVALID_MFA_CODE' });
    const attempts = await Promise.allSettled([
      service.verifyMfa(readMfaChallenge(login.challenge), recovery),
      service.verifyMfa(readMfaChallenge(login.challenge), recovery),
    ]);
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
    expect(user.mfaRecoveryHashes).toHaveLength(9);
    const next = await service.login(user.email, PASSWORD);
    if (!('mfaRequired' in next)) throw new Error('Expected challenge');
    await expect(service.verifyMfa(readMfaChallenge(next.challenge), recovery)).rejects.toMatchObject({ code: 'INVALID_MFA_CODE' });
    expect(db.session.create).toHaveBeenCalledTimes(2);
    expect(db.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: 'MFA_RECOVERY_CODE_USED', entityId: USER_ID }),
    });
  });

  it('forbids self-reset and resets attempted by a society administrator', async () => {
    const { service, db } = fixture();
    const actor = { sub: '44444444-abcd-4444-8444-444444444444', isPlatformAdmin: true };
    await expect(service.resetMfa(actor, actor.sub.toUpperCase())).rejects.toMatchObject({
      code: 'MFA_SELF_RESET_FORBIDDEN',
    });
    await expect(service.resetMfa({ ...actor, isPlatformAdmin: false }, USER_ID)).rejects.toMatchObject({
      code: 'PLATFORM_ADMIN_REQUIRED',
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('uses fail-closed limits before verifying an MFA code', async () => {
    const { service, user } = fixture();
    const login = await service.login(user.email, PASSWORD);
    if (!('mfaRequired' in login)) throw new Error('Expected challenge');
    const hit = jest.fn().mockResolvedValue({ allowed: false });
    const controller = new AuthController(service, { hit } as unknown as RateLimitService);
    await expect(controller.verifyMfa(
      { challenge: login.challenge, code: '123456' },
      { headers: {}, ip: '203.0.113.1' } as AuthedRequest,
      {} as Response,
    )).rejects.toMatchObject({ status: 429 });
    expect(hit).toHaveBeenCalledWith('auth:mfa:ip:203.0.113.1', 20, 900, { failClosed: true });
  });

  it('caps verification attempts per account per day across challenges and IPs', async () => {
    const { service, user } = fixture();
    const login = await service.login(user.email, PASSWORD);
    if (!('mfaRequired' in login)) throw new Error('Expected challenge');
    const dailyKey = `auth:mfa:account-day:${USER_ID}`;
    const hit = jest.fn(async (key: string) => ({ allowed: key !== dailyKey }));
    const verifyMfa = jest.spyOn(service, 'verifyMfa');
    const controller = new AuthController(service, { hit } as unknown as RateLimitService);
    await expect(controller.verifyMfa(
      { challenge: login.challenge, code: '123456' },
      { headers: {}, ip: '198.51.100.7' } as AuthedRequest,
      {} as Response,
    )).rejects.toMatchObject({ status: 429 });
    expect(hit).toHaveBeenCalledWith(dailyKey, 20, 86_400, { failClosed: true });
    expect(verifyMfa).not.toHaveBeenCalled();
  });
});
