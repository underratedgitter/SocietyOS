import { withPoolSettings } from '../src/common/prisma.service';
import { loadEnv, resetEnvCacheForTests } from '../src/config/env';

describe('withPoolSettings', () => {
  const url = 'postgresql://app:p%40ss@db:5432/societyos?schema=public';

  it('adds the configured limit and timeout, keeping the rest of the URL', () => {
    const result = new URL(withPoolSettings(url, 12, 15));
    expect(result.searchParams.get('connection_limit')).toBe('12');
    expect(result.searchParams.get('pool_timeout')).toBe('15');
    expect(result.searchParams.get('schema')).toBe('public');
    expect(result.username).toBe('app');
    expect(result.password).toBe('p%40ss');
    expect(result.host).toBe('db:5432');
  });

  it('lets parameters already in DATABASE_URL win', () => {
    const result = new URL(withPoolSettings(`${url}&connection_limit=3&pool_timeout=2`, 12, 15));
    expect(result.searchParams.get('connection_limit')).toBe('3');
    expect(result.searchParams.get('pool_timeout')).toBe('2');
  });
});

describe('database pool configuration', () => {
  const keys = ['DATABASE_CONNECTION_LIMIT', 'DATABASE_POOL_TIMEOUT'] as const;
  const original = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of keys) original.set(key, process.env[key]);
    process.env.DATABASE_URL ||= 'postgresql://app:secret@localhost:5432/societyos';
    resetEnvCacheForTests();
  });

  afterEach(() => {
    for (const key of keys) {
      const value = original.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetEnvCacheForTests();
  });

  it('defaults to a bounded pool', () => {
    delete process.env.DATABASE_CONNECTION_LIMIT;
    delete process.env.DATABASE_POOL_TIMEOUT;
    expect(loadEnv()).toMatchObject({ databaseConnectionLimit: 10, databasePoolTimeoutSeconds: 10 });
  });

  it('reads the documented environment variables', () => {
    process.env.DATABASE_CONNECTION_LIMIT = '25';
    process.env.DATABASE_POOL_TIMEOUT = '30';
    expect(loadEnv()).toMatchObject({ databaseConnectionLimit: 25, databasePoolTimeoutSeconds: 30 });
  });

  it.each(['0', 'many', '-1', '501'])('rejects DATABASE_CONNECTION_LIMIT=%s', (value) => {
    process.env.DATABASE_CONNECTION_LIMIT = value;
    expect(() => loadEnv()).toThrow('DATABASE_CONNECTION_LIMIT must be an integer between 1 and 500');
  });
});
