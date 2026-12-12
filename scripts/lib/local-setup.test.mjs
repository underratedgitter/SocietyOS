import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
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
