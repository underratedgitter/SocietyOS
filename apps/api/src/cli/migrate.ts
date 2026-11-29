/**
 * Validates the configuration, then applies pending migrations as the table owner
 * (MIGRATION_DATABASE_URL, falling back to DATABASE_URL) before the API starts as the
 * non-owner app role. The URL reaches Prisma through its environment, never argv.
 *
 *   node dist/cli/migrate.js && exec node dist/main.js
 */
import { execFileSync } from 'node:child_process';
import { getEnv } from '../config';

const { migrationDatabaseUrl } = getEnv();
execFileSync('node_modules/.bin/prisma', ['migrate', 'deploy'], {
  stdio: 'inherit',
  env: { ...process.env, DATABASE_URL: migrationDatabaseUrl },
});
