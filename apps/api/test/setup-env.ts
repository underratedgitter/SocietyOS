// CI sets these for the e2e/browser steps (plain http, mock gateway, anonymous broker).
// Unit tests that flip NODE_ENV=production must not inherit them, or production config
// validation throws.
delete process.env.COOKIE_SECURE;
delete process.env.PAYMENTS_MOCK_MODE;
delete process.env.MQTT_URL;
// CI's owner URL keeps the development password; unit tests never connect with it.
delete process.env.MIGRATION_DATABASE_URL;
