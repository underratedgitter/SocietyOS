import { Logger } from '@nestjs/common';
import { loadEnv, resetEnvCacheForTests } from '../src/config/env';

const MANAGED_KEYS = [
  'NODE_ENV',
  'WEB_URL',
  'JWT_ACCESS_SECRET',
  'CREDENTIAL_HMAC_KEY',
  'SMS_PROVIDER',
  'WHATSAPP_PROVIDER',
  'EMAIL_PROVIDER',
  'RESEND_API_KEY',
  'EMAIL_FROM',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_FROM_PHONE',
  'TWILIO_WHATSAPP_FROM',
  'MSG91_AUTH_KEY',
  'MSG91_SENDER_ID',
  'WHATSAPP_API_TOKEN',
  'WHATSAPP_PHONE_NUMBER_ID',
  'REDIS_URL',
  'RATE_LIMIT_ENABLED',
  'DATABASE_URL',
  'MIGRATION_DATABASE_URL',
  'POSTGRES_PASSWORD',
  'APP_BASE_URL',
  'CORS_ORIGINS',
  'MQTT_PASSWORD',
  'MQTT_URL',
  'MQTT_USERNAME',
  'DEVICE_SECRET_ENC_KEY',
  'MQTT_TLS_REJECT_UNAUTHORIZED',
  'STRIPE_SECRET_KEY',
  'OIDC_ISSUER_URL',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'OIDC_REDIRECT_URL',
  'OIDC_SCOPES',
  'OIDC_DISPLAY_NAME',
  'OIDC_ALLOWED_EMAIL_DOMAINS',
  'VISITOR_RETENTION_DAYS',
  'GUARD_GATE_OPEN_WINDOW_SECONDS',
  'EVENT_RETENTION_DAYS',
  'EXPIRED_SESSION_RETENTION_DAYS',
  'EXPIRED_IDEMPOTENCY_RETENTION_DAYS',
  'ERASURE_COOLING_OFF_DAYS',
] as const;

describe('loadEnv notification provider validation', () => {
  const original = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of MANAGED_KEYS) {
      original.set(key, process.env[key]);
      delete process.env[key];
    }
    process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://u:p@localhost:5432/db';
    resetEnvCacheForTests();
  });

  afterEach(() => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetEnvCacheForTests();
  });

  it('defaults to the documented privacy periods and allows zero-day cooling-off', () => {
    expect(loadEnv()).toMatchObject({ visitorRetentionDays: 180, eventRetentionDays: 365,
      expiredSessionRetentionDays: 7, expiredIdempotencyRetentionDays: 0, erasureCoolingOffDays: 7 });
    process.env.ERASURE_COOLING_OFF_DAYS = '0';
    resetEnvCacheForTests();
    expect(loadEnv().erasureCoolingOffDays).toBe(0);
  });

  it.each([
    ['VISITOR_RETENTION_DAYS', '0'],
    ['EVENT_RETENTION_DAYS', '1.5'],
    ['EXPIRED_SESSION_RETENTION_DAYS', '-1'],
    ['EXPIRED_IDEMPOTENCY_RETENTION_DAYS', '36501'],
    ['ERASURE_COOLING_OFF_DAYS', '-1'],
  ])('validates the privacy period %s', (key, value) => {
    process.env[key] = value;
    expect(() => loadEnv()).toThrow(key);
  });

  it('tells a developer how to create the missing environment file', () => {
    delete process.env.DATABASE_URL;
    expect(() => loadEnv()).toThrow(/DATABASE_URL is required.*cp \.env\.example apps\/api\/\.env/);
  });

  it('defaults the guard gate open window to 60 seconds and accepts up to 300', () => {
    expect(loadEnv().guardGateOpenWindowSeconds).toBe(60);
    resetEnvCacheForTests();
    process.env.GUARD_GATE_OPEN_WINDOW_SECONDS = '300';
    expect(loadEnv().guardGateOpenWindowSeconds).toBe(300);
  });

  it.each(['0', '301', '1.5'])('rejects a guard gate open window of %s seconds', (value) => {
    process.env.GUARD_GATE_OPEN_WINDOW_SECONDS = value;
    expect(() => loadEnv()).toThrow('GUARD_GATE_OPEN_WINDOW_SECONDS');
  });

  function useProduction(): void {
    process.env.NODE_ENV = 'production';
    process.env.WEB_URL = 'https://society.example.com';
    process.env.JWT_ACCESS_SECRET = 'prod-access-secret-0123456789abcdef0123456789';
    process.env.CREDENTIAL_HMAC_KEY = 'prod-credential-key-0123456789abcdef0123456789';
    process.env.REDIS_URL = 'redis://:secret@redis:6379';
    process.env.DATABASE_URL = 'postgresql://u:fixture-db-password@postgres:5432/db';
  }

  function configureOidc() {
    Object.assign(process.env, {
      OIDC_ISSUER_URL: 'https://login.identity-provider.test-company.com/realm',
      OIDC_CLIENT_ID: 'societyos-client',
      OIDC_CLIENT_SECRET: 'client-secret-for-tests',
      OIDC_REDIRECT_URL: new URL('/login/oidc', process.env.WEB_URL || 'http://localhost:3000').href,
    });
  }

  it('disables OIDC when it is unconfigured', () => {
    expect(loadEnv().oidc).toBeUndefined();
  });

  it('rejects a partial OIDC configuration', () => {
    process.env.OIDC_DISPLAY_NAME = 'Company SSO';
    expect(() => loadEnv()).toThrow('OIDC_ISSUER_URL');
  });

  it('loads OIDC defaults and normalizes an email domain allow-list', () => {
    configureOidc();
    process.env.REDIS_URL = 'redis://localhost:6379';
    process.env.OIDC_ALLOWED_EMAIL_DOMAINS = 'Example.com, sub.example.com';
    expect(loadEnv().oidc).toMatchObject({
      scopes: 'openid email profile', displayName: 'Single sign-on',
      allowedEmailDomains: ['example.com', 'sub.example.com'],
    });
  });

  it.each([
    ['OIDC_SCOPES', 'email profile'],
    ['OIDC_ALLOWED_EMAIL_DOMAINS', '*.example.com'],
    ['OIDC_REDIRECT_URL', 'https://external.test-company.com/login/oidc'],
    ['OIDC_REDIRECT_URL', 'https://society.test-company.com/login/oidc?next=https://external.test-company.com'],
    ['OIDC_ISSUER_URL', 'https://example.com/oauth'],
    ['OIDC_ISSUER_URL', 'https://YOUR_TENANT.okta.com'],
    ['OIDC_ISSUER_URL', 'http://login.test-company.com'],
    ['OIDC_REDIRECT_URL', 'http://society.example.com/login/oidc'],
    ['OIDC_CLIENT_SECRET', 'replace-with-client-secret'],
  ])('rejects invalid production OIDC %s (%s)', (key, value) => {
    useProduction();
    process.env.WEB_URL = 'https://society.test-company.com';
    configureOidc();
    process.env[key] = value;
    expect(() => loadEnv()).toThrow(key);
  });

  it('requires Redis for one-time OIDC transactions', () => {
    configureOidc();
    expect(() => loadEnv()).toThrow('REDIS_URL');
  });

  it.each([
    ['JWT_ACCESS_SECRET', 'replace-with-at-least-32-random-characters'],
    ['CREDENTIAL_HMAC_KEY', 'replace-with-at-least-32-random-characters'],
    ['POSTGRES_PASSWORD', 'replace-with-a-long-random-password'],
    ['DATABASE_URL', 'postgresql://societyos:societyos@postgres:5432/societyos'],
    ['REDIS_URL', 'redis://:replace-with-a-redis-password@redis:6379'],
    ['MQTT_PASSWORD', 'replace-with-a-broker-password'],
    ['JWT_ACCESS_SECRET', 'changeme-changeme-changeme-changeme'],
    ['CREDENTIAL_HMAC_KEY', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
    ['DEVICE_SECRET_ENC_KEY', Buffer.alloc(32).toString('base64')],
    ['DATABASE_URL', 'https://db.invalid/database'],
    ['MIGRATION_DATABASE_URL', 'postgresql://societyos:societyos@postgres:5432/db'],
    ['MIGRATION_DATABASE_URL', 'https://db.invalid/database'],
    ['MQTT_URL', 'mqtt://user:replace-with-a-password@broker.invalid:1883'],
    ['MQTT_URL', 'mqtt://broker.invalid:1883'],
    ['STRIPE_SECRET_KEY', 'replace-with-a-provider-key'],
  ])('rejects an unchanged example or development credential for %s', (key, value) => {
    useProduction();
    process.env[key] = value;
    expect(() => loadEnv()).toThrow(key);
  });

  describe('MIGRATION_DATABASE_URL', () => {
    const ownerUrl = 'postgresql://societyos:fixture-owner-password@postgres:5432/db';
    const appUrl = 'postgresql://societyos_app:fixture-app-password@postgres:5432/db';
    let warn: jest.SpyInstance;

    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => warn.mockRestore());

    const rlsWarnings = () => warn.mock.calls.filter(([message]) => String(message).includes('Row-level security'));

    it('falls back to DATABASE_URL when unset', () => {
      process.env.DATABASE_URL = appUrl;
      expect(loadEnv()).toMatchObject({ databaseUrl: appUrl, migrationDatabaseUrl: appUrl });
    });

    it('keeps existing production deployments starting without it, with a warning', () => {
      useProduction();
      expect(loadEnv().migrationDatabaseUrl).toBe(process.env.DATABASE_URL);
      expect(rlsWarnings()).toHaveLength(1);
    });

    it('accepts a separate owner role for the same database without warning', () => {
      useProduction();
      process.env.DATABASE_URL = appUrl;
      process.env.MIGRATION_DATABASE_URL = ` ${ownerUrl} `;
      expect(loadEnv()).toMatchObject({ databaseUrl: appUrl, migrationDatabaseUrl: ownerUrl });
      expect(rlsWarnings()).toHaveLength(0);
    });

    it('warns in production when both URLs use the same role', () => {
      useProduction();
      process.env.DATABASE_URL = ownerUrl;
      process.env.MIGRATION_DATABASE_URL = ownerUrl;
      loadEnv();
      expect(rlsWarnings()).toHaveLength(1);
    });

    it.each([
      ['another host', 'postgresql://societyos:fixture-owner-password@other:5432/db'],
      ['another database', 'postgresql://societyos:fixture-owner-password@postgres:5432/other'],
      ['another schema', 'postgresql://societyos:fixture-owner-password@postgres:5432/db?schema=tenant'],
    ])('rejects an owner URL for %s in production', (_label, url) => {
      useProduction();
      process.env.DATABASE_URL = appUrl;
      process.env.MIGRATION_DATABASE_URL = url;
      expect(() => loadEnv()).toThrow('MIGRATION_DATABASE_URL must point at the same database');
    });
  });

  it('rejects the unauthenticated development Redis URL in production', () => {
    useProduction();
    process.env.REDIS_URL = 'redis://localhost:6379';
    expect(() => loadEnv()).toThrow('REDIS_URL must include a password in production');
  });

  it('rejects a path in the production web origin', () => {
    useProduction();
    process.env.WEB_URL = 'https://society.example.com/app';
    expect(() => loadEnv()).toThrow('WEB_URL must be an origin in production');
  });

  it.each(['WEB_URL', 'APP_BASE_URL', 'CORS_ORIGINS'])(
    'requires HTTPS for production origins in %s',
    (key) => {
      useProduction();
      process.env[key] = 'http://localhost:3000';
      expect(() => loadEnv()).toThrow(key);
    },
  );

  it.each(['RATE_LIMIT_ENABLED', 'MQTT_TLS_REJECT_UNAUTHORIZED'])(
    'prevents disabling %s in production',
    (key) => {
      useProduction();
      process.env[key] = 'false';
      expect(() => loadEnv()).toThrow(key);
    },
  );

  it('accepts a production mqtts URL with separate credentials and verification enabled', () => {
    useProduction();
    process.env.MQTT_URL = 'mqtts://broker.example.com:8883';
    process.env.MQTT_USERNAME = 'societyos-api';
    process.env.MQTT_PASSWORD = 'broker-fixture-credential';

    expect(loadEnv()).toMatchObject({
      mqttUrl: 'mqtts://broker.example.com:8883',
      mqttUsername: 'societyos-api',
      mqttTlsRejectUnauthorized: true,
    });
  });

  it('defaults both providers to mock when unset', () => {
    const env = loadEnv();
    expect(env.smsProvider).toBe('mock');
    expect(env.whatsappProvider).toBe('mock');
  });

  it('normalises case and whitespace for known providers', () => {
    process.env.SMS_PROVIDER = ' MSG91 ';
    process.env.WHATSAPP_PROVIDER = 'Meta';
    const env = loadEnv();
    expect(env.smsProvider).toBe('msg91');
    expect(env.whatsappProvider).toBe('meta');
  });

  it('rejects a misspelled SMS provider instead of silently using the mock dispatcher', () => {
    process.env.SMS_PROVIDER = 'twillio';
    expect(() => loadEnv()).toThrow('SMS_PROVIDER must be one of twilio, msg91, mock');
  });

  it('rejects an unknown WhatsApp provider', () => {
    process.env.WHATSAPP_PROVIDER = 'gupshup';
    expect(() => loadEnv()).toThrow('WHATSAPP_PROVIDER must be one of meta, twilio, mock');
  });

  it('fails fast in production when the selected SMS provider lacks credentials', () => {
    useProduction();
    process.env.SMS_PROVIDER = 'twilio';
    process.env.TWILIO_ACCOUNT_SID = 'AC123';
    expect(() => loadEnv()).toThrow(
      'TWILIO_AUTH_TOKEN, TWILIO_FROM_PHONE required in production when SMS_PROVIDER=twilio',
    );
  });

  it('defaults the email provider to the mock and rejects an unknown one', () => {
    expect(loadEnv().emailProvider).toBe('mock');
    process.env.EMAIL_PROVIDER = ' Resend ';
    resetEnvCacheForTests();
    expect(loadEnv().emailProvider).toBe('resend');
    process.env.EMAIL_PROVIDER = 'sendgrid';
    resetEnvCacheForTests();
    expect(() => loadEnv()).toThrow('EMAIL_PROVIDER must be one of resend, mock');
  });

  it('fails fast in production when the Resend email provider lacks credentials', () => {
    useProduction();
    process.env.EMAIL_PROVIDER = 'resend';
    expect(() => loadEnv()).toThrow('RESEND_API_KEY, EMAIL_FROM required in production when EMAIL_PROVIDER=resend');
  });

  it('fails fast in production when the selected WhatsApp provider lacks credentials', () => {
    useProduction();
    process.env.WHATSAPP_PROVIDER = 'meta';
    expect(() => loadEnv()).toThrow(
      'WHATSAPP_API_TOKEN, WHATSAPP_PHONE_NUMBER_ID required in production when WHATSAPP_PROVIDER=meta',
    );
  });

  it('accepts a fully configured production provider', () => {
    useProduction();
    process.env.SMS_PROVIDER = 'msg91';
    process.env.MSG91_AUTH_KEY = 'auth-key';
    process.env.MSG91_SENDER_ID = 'SOCOS';
    expect(loadEnv().smsProvider).toBe('msg91');
  });

  it('does not require provider credentials outside production', () => {
    process.env.SMS_PROVIDER = 'twilio';
    expect(loadEnv().smsProvider).toBe('twilio');
  });
});

describe('loadEnv Redis requirement for rate limiting', () => {
  const keys = ['NODE_ENV', 'WEB_URL', 'JWT_ACCESS_SECRET', 'CREDENTIAL_HMAC_KEY', 'REDIS_URL', 'RATE_LIMIT_ENABLED', 'PAYMENTS_MOCK_MODE', 'COOKIE_SECURE', 'DATABASE_URL', 'APP_BASE_URL'];
  const original = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of keys) {
      original.set(key, process.env[key]);
      delete process.env[key];
    }
    process.env.DATABASE_URL = 'postgresql://u:fixture-db-password@postgres:5432/db';
    process.env.NODE_ENV = 'production';
    process.env.WEB_URL = 'https://society.example.com';
    process.env.JWT_ACCESS_SECRET = 'prod-access-secret-0123456789abcdef0123456789';
    process.env.CREDENTIAL_HMAC_KEY = 'prod-credential-key-0123456789abcdef0123456789';
    resetEnvCacheForTests();
  });

  afterEach(() => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetEnvCacheForTests();
  });

  it('refuses to start in production without REDIS_URL while rate limiting is enabled', () => {
    expect(() => loadEnv()).toThrow('REDIS_URL required in production when rate limiting is enabled');
  });

  it('starts in production when REDIS_URL is set', () => {
    process.env.REDIS_URL = 'redis://:secret@redis:6379';
    expect(loadEnv().redisUrl).toBe('redis://:secret@redis:6379');
  });

  it('keeps the in-memory fallback available outside production', () => {
    process.env.NODE_ENV = 'development';
    expect(loadEnv().redisUrl).toBeUndefined();
  });

  it('refuses PAYMENTS_MOCK_MODE in production but allows it elsewhere', () => {
    process.env.REDIS_URL = 'redis://:secret@redis:6379';
    process.env.PAYMENTS_MOCK_MODE = 'true';
    expect(() => loadEnv()).toThrow('PAYMENTS_MOCK_MODE must not be enabled in production');
    resetEnvCacheForTests();
    process.env.NODE_ENV = 'development';
    expect(loadEnv().paymentsMockMode).toBe(true);
  });

  it('defaults PAYMENTS_MOCK_MODE to off', () => {
    process.env.NODE_ENV = 'development';
    expect(loadEnv().paymentsMockMode).toBe(false);
  });

  it('refuses COOKIE_SECURE=false in production', () => {
    process.env.REDIS_URL = 'redis://:secret@redis:6379';
    process.env.COOKIE_SECURE = 'false';
    expect(() => loadEnv()).toThrow('COOKIE_SECURE must not be disabled in production');
  });

  it('defaults COOKIE_SECURE on in production and allows disabling it elsewhere', () => {
    process.env.REDIS_URL = 'redis://:secret@redis:6379';
    expect(loadEnv().cookieSecure).toBe(true);
    resetEnvCacheForTests();
    process.env.NODE_ENV = 'development';
    process.env.COOKIE_SECURE = 'false';
    expect(loadEnv().cookieSecure).toBe(false);
  });
});
