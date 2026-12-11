import { AuthController } from '../src/auth/auth.controller';
import { AppException } from '../src/common/app.exception';
import { RateLimitService } from '../src/common/rate-limit.service';
import { resetEnvCacheForTests } from '../src/config';

const EMAIL = 'victim@societyos.local';

describe('login lockout cannot be used to lock out the real user', () => {
  const saved = { rateLimit: process.env.RATE_LIMIT_ENABLED, redis: process.env.REDIS_URL };
  let rateLimit: RateLimitService;
  let controller: AuthController;

  const attempt = (ip: string, password: string) =>
    controller.login({ email: EMAIL, password }, { ip, headers: {} } as any, { cookie: jest.fn() } as any);

  beforeEach(() => {
    process.env.RATE_LIMIT_ENABLED = 'true';
    process.env.REDIS_URL = '';
    resetEnvCacheForTests();
    rateLimit = new RateLimitService();
    rateLimit.resetLocal();
    const auth: any = {
      login: jest.fn(async (_email: string, password: string) => {
        if (password !== 'correct-password') throw AppException.unauthorized('INVALID_CREDENTIALS');
        return { mfaRequired: true };
      }),
    };
    controller = new AuthController(auth, rateLimit);
  });

  afterEach(() => {
    rateLimit.onModuleDestroy();
    for (const [key, value] of [['RATE_LIMIT_ENABLED', saved.rateLimit], ['REDIS_URL', saved.redis]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetEnvCacheForTests();
  });

  it('lets the real user sign in from their own address after an attacker locked their address out', async () => {
    for (let i = 0; i < 5; i++) {
      await expect(attempt('203.0.113.7', 'guess')).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    }
    await expect(attempt('203.0.113.7', 'guess')).rejects.toMatchObject({ status: 429 });

    await expect(attempt('198.51.100.20', 'correct-password')).resolves.toEqual({ mfaRequired: true });
  });

  it('does not let a blocked attacker keep burning the account budget', async () => {
    for (let i = 0; i < 60; i++) await attempt('203.0.113.7', 'guess').catch(() => undefined);

    await expect(attempt('198.51.100.20', 'correct-password')).resolves.toEqual({ mfaRequired: true });
  });

  it('still stops guessing spread over many addresses', async () => {
    for (let i = 0; i < 20; i++) {
      await expect(attempt(`203.0.113.${i}`, 'guess')).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    }

    await expect(attempt('198.51.100.20', 'guess')).rejects.toMatchObject({ status: 429 });
  });

  it('keeps blocking one address after five wrong passwords, even for the right one', async () => {
    for (let i = 0; i < 5; i++) await attempt('203.0.113.7', 'guess').catch(() => undefined);

    await expect(attempt('203.0.113.7', 'correct-password')).rejects.toMatchObject({ status: 429 });
  });
});
