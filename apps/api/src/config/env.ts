import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { createHash } from 'crypto';

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUrl: string;
  scopes: string;
  displayName: string;
  allowedEmailDomains: string[];
}

export interface AppEnv {
  nodeEnv: 'development' | 'test' | 'production';
  isProduction: boolean;
  port: number;
  databaseUrl: string;
  /** Prisma pool size per API process; a connection_limit already in DATABASE_URL wins. */
  databaseConnectionLimit: number;
  /** Seconds a query waits for a free pooled connection before failing. */
  databasePoolTimeoutSeconds: number;
  migrationDatabaseUrl: string;
  redisUrl?: string;
  oidc?: OidcConfig;
  mqttUrl?: string;
  mqttUsername?: string;
  mqttPassword?: string;
  mqttTlsRejectUnauthorized: boolean;
  credentialHmacKey: string;
  credentialHmacKeyId: string;
  deviceSecretKey: Buffer;
  jwtAccessSecret: string;
  jwtIssuer: string;
  jwtAudience: string;
  webUrl: string;
  appBaseUrl: string;
  corsOrigins: string[];
  cookieSecure: boolean;
  swaggerEnabled: boolean;
  rateLimitEnabled: boolean;
  accessBackfillWindowHours: number;
  guardGateOpenWindowSeconds: number;
  notificationWebhookUrl?: string;
  notificationWebhookSecret?: string;
  smsProvider: 'twilio' | 'msg91' | 'mock';
  twilioAccountSid?: string;
  twilioAuthToken?: string;
  twilioFromPhone?: string;
  msg91AuthKey?: string;
  msg91SenderId?: string;
  emailProvider: 'resend' | 'mock';
  resendApiKey?: string;
  emailFrom?: string;
  whatsappProvider: 'meta' | 'twilio' | 'mock';
  whatsappApiToken?: string;
  whatsappPhoneNumberId?: string;
  twilioWhatsappFrom?: string;
  expoAccessToken?: string;
  webPushContactEmail?: string;
  webPushPublicKey?: string;
  webPushPrivateKey?: string;
  paymentsMockMode: boolean;
  razorpayKeyId?: string;
  razorpayKeySecret?: string;
  razorpayWebhookSecret?: string;
  stripeSecretKey?: string;
  stripePublishableKey?: string;
  stripeWebhookSecret?: string;
  credentialRetentionDays: number;
  visitorRetentionDays: number;
  eventRetentionDays: number;
  expiredSessionRetentionDays: number;
  expiredIdempotencyRetentionDays: number;
  /** Age-based purge of append-only tables; 0 keeps the rows forever. */
  deviceHealthRetentionDays: number;
  notificationRetentionDays: number;
  gateCommandRetentionDays: number;
  securityAlertRetentionDays: number;
  auditLogRetentionDays: number;
  retentionDeleteBatchSize: number;
  erasureCoolingOffDays: number;
}

const logger = new Logger('Config');
let cached: AppEnv | null = null;

function fail(message: string): never {
  throw new Error(`Invalid configuration: ${message}`);
}

function str(name: string, fallback?: string): string {
  const value = process.env[name]?.trim();
  if (value) return value;
  if (fallback !== undefined) return fallback;
  return fail(`${name} is required`);
}

function int(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) fail(`${name} must be a positive integer`);
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) fail(`${name} must be a positive integer`);
  return parsed;
}

function privacyDays(name: string, fallback: number, minimum: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed < minimum || parsed > 36500) {
    fail(`${name} must be an integer between ${minimum} and 36500`);
  }
  return parsed;
}

function boundedInt(name: string, fallback: number, minimum: number, maximum: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    fail(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return parsed;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  return fail(`${name} must be a boolean`);
}

function secret(name: string, devFallback: string, minLength = 32): string {
  const value = process.env[name]?.trim() || devFallback;
  if (value.length < minLength) fail(`${name} must be at least ${minLength} characters`);
  return value;
}

function oneOf<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  const match = allowed.find((value) => value === raw);
  if (!match) return fail(`${name} must be one of ${allowed.join(', ')}`);
  return match;
}

/** A selected real provider must have its credentials at boot, not at first send. */
function requireInProduction(isProduction: boolean, reason: string, names: string[]): void {
  if (!isProduction) return;
  const missing = names.filter((name) => !process.env[name]?.trim());
  if (missing.length > 0) fail(`${missing.join(', ')} required in production when ${reason}`);
}

function rejectPlaceholder(name: string, value?: string): void {
  if (value && (/^(?:replace[-_ ]?with|dev[-_ ]only|ci[-_ ]only|change[-_ ]?me)(?:$|[-_ ])/i.test(value) ||
      /^(.)\1{7,}$/u.test(value))) {
    fail(`${name} still contains an example or development credential`);
  }
}

function validateConnection(
  name: string,
  value: string | undefined,
  protocols: readonly string[],
): URL | undefined {
  if (!value) return;
  let url: URL;
  let password: string;
  try {
    url = new URL(value);
    password = decodeURIComponent(url.password);
  } catch {
    return fail(`${name} must be a valid connection URL`);
  }
  if (!protocols.includes(url.protocol) || !url.hostname) {
    fail(`${name} must use ${protocols.join(' or ')} with a hostname`);
  }
  rejectPlaceholder(name, password);
  if (name === 'REDIS_URL' && !password.trim()) {
    fail('REDIS_URL must include a password in production');
  }
  if ((name === 'DATABASE_URL' || name === 'MIGRATION_DATABASE_URL') && password === 'societyos') {
    fail(`${name} still contains the development password`);
  }
  return url;
}

function httpUrl(name: string, fallback: string, isProduction = false): string {
  const value = str(name, fallback);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return fail(`${name} must be an absolute URL`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) fail(`${name} must use http or https`);
  if (isProduction && parsed.protocol !== 'https:') fail(`${name} must use HTTPS in production`);
  const normalized = value.replace(/\/$/, '');
  if (isProduction && name === 'WEB_URL' && normalized !== parsed.origin) {
    fail('WEB_URL must be an origin in production');
  }
  return normalized;
}

const OIDC_KEYS = [
  'OIDC_ISSUER_URL', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_REDIRECT_URL',
  'OIDC_SCOPES', 'OIDC_DISPLAY_NAME', 'OIDC_ALLOWED_EMAIL_DOMAINS',
];

function oidcUrl(name: string, production: boolean): string {
  const raw = str(name);
  const value = httpUrl(name, '', production);
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    raw.length > 512 || !/^[!-~]+$/.test(raw) || /[?#]/.test(raw) ||
    url.username || url.password || (url.protocol === 'http:' && !loopback) ||
    (url.href !== raw && url.href !== raw + '/')
  ) fail(`${name} must be an absolute HTTPS URL without credentials, query, or fragment (HTTP loopback allowed in development)`);
  if (production && (loopback || /(?:^|\.)(?:example\.(?:com|net|org)|example|invalid|localhost|test)\.?$/i.test(url.hostname) ||
    /(?:^|[./])(?:your[-_]|replace[-_]|change[-_]?me)[a-z0-9_-]*/i.test(url.hostname + url.pathname))) {
    fail(`${name} must not contain a placeholder`);
  }
  return raw;
}

function oidcConfig(production: boolean, webUrl: string, redisUrl?: string): OidcConfig | undefined {
  if (!OIDC_KEYS.some((key) => process.env[key]?.trim())) return undefined;
  const issuer = oidcUrl('OIDC_ISSUER_URL', production);
  const clientId = str('OIDC_CLIENT_ID');
  const clientSecret = str('OIDC_CLIENT_SECRET');
  const redirectUrl = oidcUrl('OIDC_REDIRECT_URL', production);
  if (redirectUrl !== new URL('/login/oidc', webUrl).href) {
    fail('OIDC_REDIRECT_URL must be the /login/oidc URL on the WEB_URL origin');
  }
  if (production) {
    rejectPlaceholder('OIDC_CLIENT_ID', clientId);
    rejectPlaceholder('OIDC_CLIENT_SECRET', clientSecret);
  }
  if (!redisUrl) {
    fail('REDIS_URL is required for OIDC');
  }
  try {
    if (!['redis:', 'rediss:'].includes(new URL(redisUrl).protocol)) throw new Error();
  } catch {
    fail('REDIS_URL must be a Redis URL when OIDC is enabled');
  }
  const scopes = str('OIDC_SCOPES', 'openid email profile').split(/ +/);
  if (!scopes.includes('openid') || !scopes.every((scope) => /^[\x21\x23-\x5b\x5d-\x7e]+$/.test(scope))) {
    fail('OIDC_SCOPES must be a space-delimited list that includes openid');
  }
  const displayName = str('OIDC_DISPLAY_NAME', 'Single sign-on');
  if (displayName.length > 80 || /[\u0000-\u001f\u007f]/.test(displayName)) {
    fail('OIDC_DISPLAY_NAME must be at most 80 characters without control characters');
  }
  const allowedEmailDomains = (process.env.OIDC_ALLOWED_EMAIL_DOMAINS || '')
    .split(',').map((domain) => domain.trim().toLowerCase()).filter(Boolean);
  const domainPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (allowedEmailDomains.some((domain) => domain.length > 253 || !domainPattern.test(domain))) {
    fail('OIDC_ALLOWED_EMAIL_DOMAINS must list exact DNS domains separated by commas');
  }
  return { issuer, clientId, clientSecret, redirectUrl, scopes: scopes.join(' '), displayName, allowedEmailDomains };
}

export function loadEnv(): AppEnv {
  if (cached) return cached;

  const nodeEnv = (process.env.NODE_ENV || 'development') as AppEnv['nodeEnv'];
  if (!['development', 'test', 'production'].includes(nodeEnv)) {
    fail('NODE_ENV must be development, test or production');
  }
  const isProduction = nodeEnv === 'production';
  const webUrl = httpUrl('WEB_URL', 'http://localhost:3000', isProduction);
  const appBaseUrl = httpUrl('APP_BASE_URL', webUrl, isProduction);
  const databaseUrl =
    process.env.DATABASE_URL?.trim() ||
    fail(
      isProduction
        ? 'DATABASE_URL is required'
        : 'DATABASE_URL is required. Create the environment file with: cp .env.example apps/api/.env',
    );
  const configuredMigrationDatabaseUrl = process.env.MIGRATION_DATABASE_URL?.trim() || undefined;
  const migrationDatabaseUrl = configuredMigrationDatabaseUrl ?? databaseUrl;
  const redisUrl = process.env.REDIS_URL?.trim() || undefined;
  const mqttUrl = process.env.MQTT_URL?.trim() || undefined;
  const mqttUsername = process.env.MQTT_USERNAME?.trim() || undefined;
  const mqttPassword = process.env.MQTT_PASSWORD || undefined;

  if (isProduction) {
    for (const name of [
      'POSTGRES_PASSWORD', 'JWT_ACCESS_SECRET', 'CREDENTIAL_HMAC_KEY', 'DEVICE_SECRET_ENC_KEY',
      'MQTT_PASSWORD', 'NOTIFICATION_WEBHOOK_SECRET', 'TWILIO_AUTH_TOKEN', 'MSG91_AUTH_KEY',
      'WHATSAPP_API_TOKEN', 'RESEND_API_KEY', 'EXPO_ACCESS_TOKEN', 'WEB_PUSH_PRIVATE_KEY', 'RAZORPAY_KEY_SECRET',
      'RAZORPAY_WEBHOOK_SECRET', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET',
    ]) {
      rejectPlaceholder(name, process.env[name]?.trim());
    }
    if (process.env.POSTGRES_PASSWORD?.trim() === 'societyos') {
      fail('POSTGRES_PASSWORD still contains the development password');
    }
    const app = validateConnection('DATABASE_URL', databaseUrl, ['postgresql:', 'postgres:']);
    const owner = validateConnection('MIGRATION_DATABASE_URL', configuredMigrationDatabaseUrl, ['postgresql:', 'postgres:']);
    if (!owner) {
      logger.warn(
        'MIGRATION_DATABASE_URL is not set, so migrations and the API share DATABASE_URL. Row-level ' +
          'security is not enforced while DATABASE_URL connects as the table owner (docs/RLS.md).',
      );
    } else if (app) {
      const target = (url: URL) => `${url.host}${url.pathname}?schema=${url.searchParams.get('schema') ?? 'public'}`;
      if (target(owner) !== target(app)) {
        fail('MIGRATION_DATABASE_URL must point at the same database and schema as DATABASE_URL');
      }
      if (decodeURIComponent(owner.username) === decodeURIComponent(app.username)) {
        logger.warn(
          'DATABASE_URL and MIGRATION_DATABASE_URL use the same role. Row-level security is not enforced ' +
            'until DATABASE_URL connects as the non-owner app role (docs/RLS.md).',
        );
      }
    }
    validateConnection('REDIS_URL', redisUrl, ['redis:', 'rediss:']);
    const broker = validateConnection('MQTT_URL', mqttUrl, ['mqtt:', 'mqtts:']);
    if (broker && (broker.username || broker.password || !mqttUsername || !mqttPassword?.trim())) {
      fail('MQTT_URL requires separate MQTT_USERNAME and MQTT_PASSWORD in production');
    }
  }

  const jwtAccessSecret = secret(
    'JWT_ACCESS_SECRET',
    'dev-only-access-secret-change-in-prod-32-bytes',
  );
  if (
    isProduction &&
    (jwtAccessSecret.includes('dev-only') || jwtAccessSecret.includes('change-in-prod'))
  ) {
    fail('JWT_ACCESS_SECRET still contains the development value');
  }

  const credentialHmacKey = secret(
    'CREDENTIAL_HMAC_KEY',
    'dev-only-credential-hmac-key-change-me-32-bytes',
  );
  if (
    isProduction &&
    (credentialHmacKey.includes('dev-only') || credentialHmacKey.includes('change-me'))
  ) {
    fail('CREDENTIAL_HMAC_KEY still contains the development value');
  }

  const configuredDeviceKey = process.env.DEVICE_SECRET_ENC_KEY?.trim();
  let deviceSecretKey: Buffer;
  if (configuredDeviceKey) {
    deviceSecretKey = Buffer.from(configuredDeviceKey, 'base64');
    if (deviceSecretKey.length !== 32) fail('DEVICE_SECRET_ENC_KEY must be 32 bytes of base64');
    if (isProduction && deviceSecretKey.every((byte) => byte === deviceSecretKey[0])) {
      fail('DEVICE_SECRET_ENC_KEY must not consist of a repeated byte');
    }
  } else {
    deviceSecretKey = createHash('sha256')
      .update(`${credentialHmacKey}:device-command-secret:v1`)
      .digest();
  }

  const cookieSecure = bool('COOKIE_SECURE', isProduction);
  if (isProduction && !cookieSecure) fail('COOKIE_SECURE must not be disabled in production');

  const paymentsMockMode = bool('PAYMENTS_MOCK_MODE', false);
  if (isProduction && paymentsMockMode) fail('PAYMENTS_MOCK_MODE must not be enabled in production');

  const rateLimitEnabled = bool('RATE_LIMIT_ENABLED', true);
  const guardGateOpenWindowSeconds = int('GUARD_GATE_OPEN_WINDOW_SECONDS', 60);
  if (guardGateOpenWindowSeconds > 300) fail('GUARD_GATE_OPEN_WINDOW_SECONDS must be at most 300');
  if (isProduction && !rateLimitEnabled) fail('RATE_LIMIT_ENABLED must not be disabled in production');
  if (rateLimitEnabled) {
    // Per-process fallback counters are not shared across replicas.
    requireInProduction(isProduction, 'rate limiting is enabled', ['REDIS_URL']);
  }
  const mqttTlsRejectUnauthorized = bool('MQTT_TLS_REJECT_UNAUTHORIZED', true);
  if (isProduction && !mqttTlsRejectUnauthorized) {
    fail('MQTT_TLS_REJECT_UNAUTHORIZED must not be disabled in production');
  }

  const smsProvider = oneOf('SMS_PROVIDER', ['twilio', 'msg91', 'mock'] as const, 'mock');
  if (smsProvider === 'twilio') {
    requireInProduction(isProduction, 'SMS_PROVIDER=twilio', [
      'TWILIO_ACCOUNT_SID',
      'TWILIO_AUTH_TOKEN',
      'TWILIO_FROM_PHONE',
    ]);
  } else if (smsProvider === 'msg91') {
    requireInProduction(isProduction, 'SMS_PROVIDER=msg91', ['MSG91_AUTH_KEY', 'MSG91_SENDER_ID']);
  }
  const emailProvider = oneOf('EMAIL_PROVIDER', ['resend', 'mock'] as const, 'mock');
  if (emailProvider === 'resend') {
    requireInProduction(isProduction, 'EMAIL_PROVIDER=resend', ['RESEND_API_KEY', 'EMAIL_FROM']);
  }
  const whatsappProvider = oneOf('WHATSAPP_PROVIDER', ['meta', 'twilio', 'mock'] as const, 'mock');
  if (whatsappProvider === 'meta') {
    requireInProduction(isProduction, 'WHATSAPP_PROVIDER=meta', [
      'WHATSAPP_API_TOKEN',
      'WHATSAPP_PHONE_NUMBER_ID',
    ]);
  } else if (whatsappProvider === 'twilio') {
    requireInProduction(isProduction, 'WHATSAPP_PROVIDER=twilio', [
      'TWILIO_ACCOUNT_SID',
      'TWILIO_AUTH_TOKEN',
      'TWILIO_WHATSAPP_FROM',
    ]);
  }

  const corsOrigins = new Set<string>([webUrl]);
  for (const origin of (process.env.CORS_ORIGINS || '').split(',')) {
    const trimmed = origin.trim();
    if (trimmed) {
      let origin: URL;
      try {
        origin = new URL(trimmed);
      } catch {
        fail('CORS_ORIGINS contains an invalid URL');
      }
      if (
        !['http:', 'https:'].includes(origin.protocol) ||
        origin.origin !== trimmed.replace(/\/$/, '') ||
        (isProduction && origin.protocol !== 'https:')
      ) {
        fail('CORS_ORIGINS must contain only origins (HTTPS in production)');
      }
      corsOrigins.add(origin.origin);
    }
  }

  cached = {
    nodeEnv,
    isProduction,
    port: int('API_PORT', 4000),
    databaseUrl,
    databaseConnectionLimit: boundedInt('DATABASE_CONNECTION_LIMIT', 10, 1, 500),
    databasePoolTimeoutSeconds: boundedInt('DATABASE_POOL_TIMEOUT', 10, 1, 600),
    migrationDatabaseUrl,
    redisUrl,
    oidc: oidcConfig(isProduction, webUrl, redisUrl),
    mqttUrl,
    mqttUsername,
    mqttPassword,
    mqttTlsRejectUnauthorized,
    credentialHmacKey,
    credentialHmacKeyId: process.env.CREDENTIAL_HMAC_KEY_ID?.trim() || 'v1',
    deviceSecretKey,
    jwtAccessSecret,
    jwtIssuer: process.env.JWT_ISSUER?.trim() || 'societyos-api',
    jwtAudience: process.env.JWT_AUDIENCE?.trim() || 'societyos-clients',
    webUrl,
    appBaseUrl,
    corsOrigins: [...corsOrigins],
    cookieSecure,
    swaggerEnabled: bool('ENABLE_SWAGGER', !isProduction),
    rateLimitEnabled,
    accessBackfillWindowHours: int('ACCESS_BACKFILL_WINDOW_HOURS', 72),
    guardGateOpenWindowSeconds,
    notificationWebhookUrl: process.env.NOTIFICATION_WEBHOOK_URL?.trim() || undefined,
    notificationWebhookSecret: process.env.NOTIFICATION_WEBHOOK_SECRET?.trim() || undefined,
    smsProvider,
    twilioAccountSid: process.env.TWILIO_ACCOUNT_SID?.trim() || undefined,
    twilioAuthToken: process.env.TWILIO_AUTH_TOKEN?.trim() || undefined,
    twilioFromPhone: process.env.TWILIO_FROM_PHONE?.trim() || undefined,
    msg91AuthKey: process.env.MSG91_AUTH_KEY?.trim() || undefined,
    msg91SenderId: process.env.MSG91_SENDER_ID?.trim() || undefined,
    emailProvider,
    resendApiKey: process.env.RESEND_API_KEY?.trim() || undefined,
    emailFrom: process.env.EMAIL_FROM?.trim() || undefined,
    whatsappProvider,
    whatsappApiToken: process.env.WHATSAPP_API_TOKEN?.trim() || undefined,
    whatsappPhoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID?.trim() || undefined,
    twilioWhatsappFrom: process.env.TWILIO_WHATSAPP_FROM?.trim() || undefined,
    expoAccessToken: process.env.EXPO_ACCESS_TOKEN?.trim() || undefined,
    webPushContactEmail: process.env.WEB_PUSH_CONTACT_EMAIL?.trim() || undefined,
    webPushPublicKey: process.env.WEB_PUSH_PUBLIC_KEY?.trim() || undefined,
    webPushPrivateKey: process.env.WEB_PUSH_PRIVATE_KEY?.trim() || undefined,
    paymentsMockMode,
    razorpayKeyId: process.env.RAZORPAY_KEY_ID?.trim() || undefined,
    razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET?.trim() || undefined,
    razorpayWebhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET?.trim() || undefined,
    stripeSecretKey: process.env.STRIPE_SECRET_KEY?.trim() || undefined,
    stripePublishableKey: process.env.STRIPE_PUBLISHABLE_KEY?.trim() || undefined,
    stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET?.trim() || undefined,
    credentialRetentionDays: int('CREDENTIAL_RETENTION_DAYS', 30),
    visitorRetentionDays: privacyDays('VISITOR_RETENTION_DAYS', 180, 1),
    eventRetentionDays: privacyDays('EVENT_RETENTION_DAYS', 365, 1),
    expiredSessionRetentionDays: privacyDays('EXPIRED_SESSION_RETENTION_DAYS', 7, 0),
    expiredIdempotencyRetentionDays: privacyDays('EXPIRED_IDEMPOTENCY_RETENTION_DAYS', 0, 0),
    deviceHealthRetentionDays: privacyDays('DEVICE_HEALTH_RETENTION_DAYS', 30, 0),
    notificationRetentionDays: privacyDays('NOTIFICATION_RETENTION_DAYS', 90, 0),
    gateCommandRetentionDays: privacyDays('GATE_COMMAND_RETENTION_DAYS', 180, 0),
    securityAlertRetentionDays: privacyDays('SECURITY_ALERT_RETENTION_DAYS', 365, 0),
    auditLogRetentionDays: privacyDays('AUDIT_LOG_RETENTION_DAYS', 365, 0),
    retentionDeleteBatchSize: boundedInt('RETENTION_DELETE_BATCH_SIZE', 1000, 100, 10_000),
    erasureCoolingOffDays: privacyDays('ERASURE_COOLING_OFF_DAYS', 7, 0),
  };

  if (!isProduction && jwtAccessSecret.includes('dev-only')) {
    logger.warn('Using development secrets. Set production secrets before deployment.');
  }
  return cached;
}

/** Test helper: forget the cached environment after mutating process.env. */
export function resetEnvCacheForTests(): void {
  cached = null;
}
