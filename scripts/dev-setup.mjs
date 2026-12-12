#!/usr/bin/env node
/**
 * One-command local setup: preflight, env files, infrastructure, dependencies, schema and demo data.
 * Safe to re-run; every step is idempotent and existing env files are never overwritten.
 * Usage: pnpm dev:setup
 */
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_ROLE_STEP, ensureEnvFiles, formatResult, runPreflight, runSteps } from './lib/local-setup.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const STEPS = [
  { name: 'Start PostgreSQL, Redis and Mosquitto', command: 'docker', args: ['compose', 'up', '-d', '--wait'] },
  { name: 'Install dependencies', command: 'pnpm', args: ['install', '--frozen-lockfile'] },
  { name: 'Generate the Prisma client', command: 'pnpm', args: ['--filter', '@societyos/api', 'db:generate'] },
  { name: 'Apply database migrations', command: 'pnpm', args: ['--filter', '@societyos/api', 'db:deploy'] },
  APP_ROLE_STEP,
  { name: 'Seed demo data', command: 'pnpm', args: ['db:seed'] },
];

function run(step) {
  console.log(`\n== ${step.name}`);
  return new Promise((resolveCode) => {
    const child = spawn(step.command, step.args, {
      cwd: root,
      env: { ...process.env, ...step.env },
      stdio: [step.input === undefined ? 'inherit' : 'pipe', 'inherit', 'inherit'],
    });
    if (step.input !== undefined) child.stdin.end(step.input);
    child.on('error', () => resolveCode(1));
    child.on('close', (code) => resolveCode(code ?? 1));
  });
}

const blocking = (await runPreflight(root)).filter((result) => result.status === 'fail');
if (blocking.length > 0) {
  for (const result of blocking) console.error(formatResult(result));
  console.error('\nFix the problems above, then run pnpm dev:setup again.');
  process.exit(1);
}

for (const file of ensureEnvFiles(root)) console.log(`Created ${file} from .env.example`);

const outcome = await runSteps(STEPS, run);
if (!outcome.ok) {
  console.error(`\nSetup stopped at "${outcome.failed.name}". Fix the error above and run pnpm dev:setup again; completed steps are safe to repeat.`);
  process.exit(1);
}

console.log(`
SocietyOS is ready. Next:
  pnpm dev:api     # terminal 1, http://localhost:4000/api/docs
  pnpm dev:web     # terminal 2, http://localhost:3000
Sign in at http://localhost:3000/login as admin.a@societyos.dev / AdminA#2026
(all demo accounts are listed in the README; privileged accounts enroll an authenticator app on first sign-in).`);
