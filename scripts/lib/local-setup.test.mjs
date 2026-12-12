import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  APP_ROLE_STEP,
  checkDocker,
  checkEnvFiles,
  checkNode,
  checkPnpm,
  checkPorts,
  ensureEnvFiles,
  formatResult,
  isPortBusy,
  runSteps,
} from './local-setup.mjs';

test('checkNode rejects versions older than 22 with a fix', () => {
  assert.equal(checkNode('v22.0.0').status, 'ok');
  assert.equal(checkNode('v24.1.0').status, 'ok');
  const old = checkNode('v20.11.1');
  assert.equal(old.status, 'fail');
  assert.match(old.fix, /Node\.js 22/);
});

test('checkPnpm distinguishes missing, old and current pnpm', () => {
  assert.equal(checkPnpm('12.15.0').status, 'ok');
  assert.match(checkPnpm('').fix, /corepack enable/);
  assert.equal(checkPnpm('9.1.0').status, 'fail');
});

test('checkDocker explains a stopped daemon differently from a missing install', () => {
  assert.match(checkDocker({ installed: false, daemonRunning: false }).label, /not found/);
  assert.match(checkDocker({ installed: true, daemonRunning: false }).fix, /Start Docker Desktop/);
  assert.equal(checkDocker({ installed: true, daemonRunning: true }).status, 'ok');
});

test('checkPorts blocks on foreign infra ports but accepts our own containers', () => {
  assert.deepEqual(checkPorts([], []), []);
  const [foreign] = checkPorts([5432], []);
  assert.equal(foreign.status, 'fail');
  assert.match(foreign.fix, /lsof .*5432/);
  const [ours] = checkPorts([5432], ['societyos-postgres']);
  assert.equal(ours.status, 'ok');
});

test('checkPorts only warns when a dev-server port is busy', () => {
  assert.deepEqual(checkPorts([3000, 4000], []).map((result) => result.status), ['warn', 'warn']);
});

test('ensureEnvFiles creates missing env files and never overwrites existing ones', () => {
  const root = mkdtempSync(join(tmpdir(), 'societyos-setup-'));
  mkdirSync(join(root, 'apps/api'), { recursive: true });
  writeFileSync(join(root, '.env.example'), 'EXAMPLE=1\n');
  writeFileSync(join(root, '.env'), 'KEEP=me\n');

  assert.deepEqual(ensureEnvFiles(root), ['apps/api/.env']);
  assert.equal(readFileSync(join(root, '.env'), 'utf8'), 'KEEP=me\n');
  assert.equal(readFileSync(join(root, 'apps/api/.env'), 'utf8'), 'EXAMPLE=1\n');
  assert.deepEqual(ensureEnvFiles(root), []);
  assert.deepEqual(checkEnvFiles(root), []);
});

test('checkEnvFiles points at the setup command', () => {
  const root = mkdtempSync(join(tmpdir(), 'societyos-setup-'));
  const results = checkEnvFiles(root);
  assert.equal(results.length, 2);
  assert.match(results[0].fix, /pnpm dev:setup/);
});

test('isPortBusy reports a bound port and a free one', async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  assert.equal(await isPortBusy(port), true);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await isPortBusy(port), false);
});

test('runSteps stops at the first failing step and reports it', async () => {
  const ran = [];
  const steps = [{ name: 'a' }, { name: 'b' }, { name: 'c' }];
  const result = await runSteps(steps, async (step) => {
    ran.push(step.name);
    return step.name === 'b' ? 1 : 0;
  });
  assert.deepEqual(ran, ['a', 'b']);
  assert.deepEqual(result, { ok: false, failed: steps[1] });
  assert.deepEqual(await runSteps(steps, async () => 0), { ok: true });
});

test('formatResult shows the fix under a failing check', () => {
  assert.equal(formatResult({ status: 'ok', label: 'Node.js v22' }), '[ok  ] Node.js v22');
  assert.match(formatResult({ status: 'fail', label: 'x', fix: 'do y' }), /^\[FAIL\] x\n\s+-> do y$/);
});

test('the RLS app role step runs the repo script against the dev Compose stack without a password argument', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  assert.equal(APP_ROLE_STEP.command, 'sh');
  assert.deepEqual(APP_ROLE_STEP.args, ['infrastructure/scripts/setup-postgres-app-role.sh']);
  assert.equal(APP_ROLE_STEP.env.COMPOSE_FILE, 'docker-compose.yml');
  assert.ok(!APP_ROLE_STEP.args.join(' ').includes(APP_ROLE_STEP.input.trim()));

  // DRY_RUN makes the script validate its input and stop before it needs Docker.
  const result = spawnSync(APP_ROLE_STEP.command, APP_ROLE_STEP.args, {
    cwd: root,
    input: APP_ROLE_STEP.input,
    env: { ...process.env, ...APP_ROLE_STEP.env, DRY_RUN: 'true' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Would configure role societyos_app in the postgres service of docker-compose\.yml/);
});
