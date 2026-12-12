import { devNull } from 'os';

// src/config/env.ts calls dotenv/config when first imported, which is after this file runs.
// Point it at an empty file so a developer's apps/api/.env cannot leak into unit tests.
process.env.DOTENV_CONFIG_PATH = devNull;
process.env.DOTENV_CONFIG_QUIET = 'true';
// A clean clone has no env file; loadEnv() only needs a well-formed URL because unit tests never connect.
process.env.DATABASE_URL ||= 'postgresql://societyos:societyos@localhost:5432/societyos?schema=public';

// CI sets these for the e2e/browser steps (plain http, mock gateway, anonymous broker).
// Unit tests that flip NODE_ENV=production must not inherit them, or production config
// validation throws.
delete process.env.COOKIE_SECURE;
delete process.env.PAYMENTS_MOCK_MODE;
delete process.env.MQTT_URL;
// CI's owner URL keeps the development password; unit tests never connect with it.
delete process.env.MIGRATION_DATABASE_URL;
