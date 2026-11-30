import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { OfflineController, ReleaseBlocked, type OfflineCloud } from '../src/offline/controller';
import { parseOfflineConfig, type OfflineConfig } from '../src/offline/config';
import { OfflineJournal } from '../src/offline/journal';
import { SnapshotStore, type Snapshot } from '../src/offline/snapshot';
import { createLogger } from '../src/log';
import { runSources } from '../src/runner';

const time = Date.parse('2026-11-29T12:00Z');
const entry = 'a0000000-0000-4000-8000-000000000001';
const exit = 'a0000000-0000-4000-8000-000000000002';
const exit2 = 'a0000000-0000-4000-8000-000000000003';
const deviceId = 'b0000000-0000-4000-8000-000000000001';
const passId = 'c0000000-0000-4000-8000-000000000001';
const hash = (s: string) => createHmac('sha256', 'test-only').update(s).digest('hex');
const config: OfflineConfig = {
  deviceId, deviceToken: 'token-used-for-encryption', localSecret: 'local-auth-test-secret',
  listenPort: 9001, actuatorPort: 9002, outageMs: 30_000, maxCacheAgeMs: 86_400_000,
  points: [
    { id: entry, direction: 'ENTRY', mode: 'FAIL_SECURE', emergencyHashes: [hash('staff')] },
    { id: exit, direction: 'EXIT', mode: 'FAIL_SAFE', emergencyHashes: [] },
    { id: exit2, direction: 'EXIT', mode: 'FAIL_SECURE', emergencyHashes: [] },
  ],
};
const snapshot: Snapshot = {
  deviceId, serverTime: new Date(time).toISOString(),
  accessPoints: config.points.map(({ id }) => ({ id, type: 'DOOR_LOCK' })),
  credentials: [
    { kind: 'PIN', credentialHash: hash('123456'), validFrom: time - 1000, validUntil: time + 100_000,
      maxUses: 1, usedCount: 0, passId, accessPointIds: [entry] },
    { kind: 'QR', credentialHash: hash('qr'), validFrom: time - 1000, validUntil: time + 100_000,
      maxUses: 1, usedCount: 0, passId, accessPointIds: [entry] },
    { kind: 'BIOMETRIC', credentialHash: 'resident-template-hash', validFrom: 0,
      validUntil: time + 90_000_000, maxUses: 1, usedCount: 0, residentId: 'd0000000-0000-4000-8000-000000000001' },
  ],
};

function fixture(t: TestContext, pointConfig = config) {
  t.mock.timers.enable({ apis: ['Date'], now: time });
  const dir = mkdtempSync(join(tmpdir(), 'edge-offline-'));
  const file = join(dir, 'journal.sqlite');
  let journal = new OfflineJournal(file, deviceId);
  const cache = new SnapshotStore(join(dir, 'cache'), config.deviceToken, deviceId);
  const applied = new Set<number>();
  const motions: string[] = [];
  const health: Record<string, unknown>[] = [];
  const failing = new Set<string>();
  const blocked = new Set<string>();
  let reachable = true;
  let loseResponse = false;
  let outputFault = false;
  const cloud: OfflineCloud = {
    snapshot: async () => {
      if (!reachable) throw new Error('link down');
      return { ...snapshot, serverTime: new Date().toISOString() };
    },
    replay: async (events) => {
      let syncedCount = 0;
      for (const event of events) {
        if (!applied.has(event.sequence)) syncedCount++;
        applied.add(event.sequence);
      }
      if (loseResponse) throw new Error('response lost after transaction committed');
      return { syncedCount, duplicateCount: events.length - syncedCount, rejectedSequences: [] };
    },
    health: async (meta) => { health.push(meta); },
  };
  const build = () => new OfflineController(pointConfig, cloud, cache, journal, async (id, command) => {
    if (failing.has(id)) throw new Error('relay offline');
    if (blocked.has(id)) throw new ReleaseBlocked('release blocked');
    motions.push(`${id} ${command}`);
  }, createLogger('offline-test'), Date.now, undefined, () => outputFault);
  let controller = build();
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    get controller() { return controller; },
    get journal() { return journal; },
    cacheFile: join(dir, 'cache'), cache, applied, health, motions, failing, blocked,
    outputFault(value: boolean) { outputFault = value; },
    async outputError() {
      reachable = true;
      t.mock.timers.tick(60_000);
      await controller.poll();
      return health.at(-1)?.localOutputError;
    },
    reachable(value: boolean) { reachable = value; },
    loseResponse(value: boolean) { loseResponse = value; },
    restart() { journal.close(); journal = new OfflineJournal(file, deviceId); controller = build(); },
    async disconnect() { await controller.poll(); reachable = false; t.mock.timers.tick(30_000); await assert.rejects(() => controller.poll(), /link down/); },
  };
}

test('offline entry accepts cached residents and current scoped passes, and denies unknown or expired credentials', async (t) => {
  const f = fixture(t);
  await f.disconnect();
  assert.equal((await f.controller.verify(entry, 'PIN', hash('123456'))).decision, 'AUTHORIZED');
  t.mock.timers.tick(70_001);
  assert.equal((await f.controller.verify(entry, 'PIN', hash('123456'))).reasonCode, 'OFFLINE_EXPIRED');
  assert.equal((await f.controller.verify(entry, 'PIN', hash('invalid'))).decision, 'DENIED');
  assert.equal((await f.controller.verify(entry, 'BIOMETRIC', 'resident-template-hash')).decision, 'AUTHORIZED');
  assert.equal((await f.controller.verify(exit2, 'QR', hash('qr'))).decision, 'DENIED');
});

test('stale snapshots deny residents while allowing only the configured emergency list for entry', async (t) => {
  const f = fixture(t);
  await f.disconnect();
  t.mock.timers.setTime(time + config.maxCacheAgeMs);
  assert.equal((await f.controller.verify(entry, 'BIOMETRIC', 'resident-template-hash')).reasonCode, 'OFFLINE_STALE_CACHE');
  assert.equal((await f.controller.verify(entry, 'PIN', hash('staff'))).decision, 'AUTHORIZED');
});

test('cache uses authenticated encryption and tampered snapshots are rejected after restart', async (t) => {
  const f = fixture(t);
  await f.disconnect();
  const data = readFileSync(f.cacheFile);
  assert(!data.includes(Buffer.from(hash('123456'))));
  data[data.length - 1] = data.readUInt8(data.length - 1) ^ 1;
  writeFileSync(f.cacheFile, data);
  assert.throws(() => f.cache.load());
  f.restart();
  t.mock.timers.tick(30_000);
  assert.equal((await f.controller.verify(entry, 'PIN', hash('123456'))).reasonCode, 'OFFLINE_STALE_CACHE');
});

test('exit default is fail-safe and entry is fail-secure with no cache', async (t) => {
  const f = fixture(t);
  f.reachable(false);
  t.mock.timers.tick(30_000);
  assert.equal((await f.controller.verify(exit)).reasonCode, 'OFFLINE_FAIL_SAFE_EXIT');
  assert.deepEqual(f.motions, [`${exit} OPEN`]);
  assert.equal((await f.controller.verify(entry)).decision, 'DENIED');
});

test('emergency holds every configured exit even with no cache or link, survives restart, and requires reset', async (t) => {
  const f = fixture(t);
  f.reachable(false);
  await f.controller.emergency(true);
  assert.deepEqual(f.motions, [`${exit} HOLD_OPEN`, `${exit2} HOLD_OPEN`]);
  assert.equal(f.journal.pending().filter((e) => e.reasonCode === 'EMERGENCY_OVERRIDE').length, 2);
  f.restart();
  await f.controller.restoreEgress();
  assert.deepEqual(f.motions.slice(2), [`${exit} HOLD_OPEN`, `${exit2} HOLD_OPEN`]);
  await f.controller.emergency(false);
  assert.deepEqual(f.motions.slice(4), [`${exit} RELEASE_HOLD`, `${exit2} RELEASE_HOLD`]);
});

test('emergency releases opted-in entry points across restart without admitting entry credentials', async (t) => {
  const otherEntry = 'a0000000-0000-4000-8000-000000000004';
  const f = fixture(t, {
    ...config,
    points: [
      ...config.points.map((point) => ({ ...point, releaseOnFireAlarm: point.id === entry })),
      { id: otherEntry, direction: 'ENTRY', mode: 'FAIL_SECURE', emergencyHashes: [] },
    ],
  });
  await f.disconnect();
  await f.controller.emergency(true);
  assert.deepEqual(f.motions, [`${entry} HOLD_OPEN`, `${exit} HOLD_OPEN`, `${exit2} HOLD_OPEN`]);
  assert.equal((await f.controller.verify(entry)).decision, 'DENIED');
  assert.equal((await f.controller.verify(entry, 'PIN', hash('123456'))).decision, 'AUTHORIZED');
  assert.equal(f.motions.at(-1), `${entry} HOLD_OPEN`);
  assert.equal(f.journal.pending().filter((event) => event.reasonCode === 'EMERGENCY_OVERRIDE').length, 3);
  f.restart();
  await f.controller.restoreEgress();
  assert.deepEqual(f.motions.slice(4), [`${entry} HOLD_OPEN`, `${exit} HOLD_OPEN`, `${exit2} HOLD_OPEN`]);
  await f.controller.emergency(false);
  assert.deepEqual(f.motions.slice(7), [`${entry} RELEASE_HOLD`, `${exit} RELEASE_HOLD`, `${exit2} RELEASE_HOLD`]);
});

test('output errors clear on a later successful motion, per point, and blocked releases are not output errors', async (t) => {
  const f = fixture(t);
  assert.equal(await f.outputError(), false);
  f.failing.add(exit);
  await assert.rejects(f.controller.emergency(true), /local emergency output failed/);
  assert.equal(await f.outputError(), true, 'a success on another point does not mask the failure');
  f.failing.clear();
  await f.controller.restoreEgress();
  assert.equal(await f.outputError(), false);
  f.blocked.add(exit);
  await assert.rejects(f.controller.emergency(false), /local emergency output failed/);
  assert.equal(await f.outputError(), false, 'a release blocked by fire or obstruction is not an output fault');
});

test('a hardware output fault is reported as a local output error until it clears', async (t) => {
  const f = fixture(t);
  assert.equal(await f.outputError(), false);
  f.outputFault(true);
  assert.equal(await f.outputError(), true);
  f.outputFault(false);
  assert.equal(await f.outputError(), false);
});

test('a durable journal reserves use before opening, including across credentials, restart and concurrent requests', async (t) => {
  const f = fixture(t);
  await f.disconnect();
  const [pin, qr] = await Promise.all([
    f.controller.verify(entry, 'PIN', hash('123456')),
    f.controller.verify(entry, 'QR', hash('qr')),
  ]);
  assert.equal(pin.decision, 'AUTHORIZED');
  assert.equal(qr.reasonCode, 'OFFLINE_USE_LIMIT');
  const saved = f.journal.pending();
  f.restart();
  assert.deepEqual(f.journal.pending(), saved);
  t.mock.timers.tick(30_000);
  assert.equal((await f.controller.verify(entry, 'QR', hash('qr'))).reasonCode, 'OFFLINE_USE_LIMIT');
});

test('journal commits survive a process killed before closing SQLite', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'edge-journal-crash-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'journal.sqlite');
  const output = spawnSync(process.execPath, ['--import', 'tsx', '-e', `
    const { OfflineJournal } = require('./src/offline/journal');
    const journal = new OfflineJournal(${JSON.stringify(file)}, '${deviceId}');
    journal.recordEmergency(true, [{
      accessPointId: '${exit}', decision: 'AUTHORIZED', reasonCode: 'EMERGENCY_OVERRIDE',
      credentialType: 'MANUAL_EMERGENCY', timestamp: new Date().toISOString(),
    }]);
    process.kill(process.pid, 'SIGKILL');
  `], { encoding: 'utf8' });
  assert.equal(output.signal, 'SIGKILL', output.stderr);
  const recovered = new OfflineJournal(file, deviceId);
  t.after(() => recovered.close());
  assert.equal(recovered.emergencyHeld(), true);
  assert.equal(recovered.pending()[0]?.sequence, 1);
});

test('replay keeps stable sequences after a lost response and drains on idempotent retry', async (t) => {
  const f = fixture(t);
  await f.disconnect();
  await f.controller.verify(entry, 'PIN', hash('123456'));
  f.reachable(true);
  f.loseResponse(true);
  await assert.rejects(() => f.controller.poll(), /response lost/);
  const [pending] = f.journal.pending();
  assert(pending);
  const { sequence } = pending;
  assert.deepEqual([...f.applied], [sequence]);
  f.restart();
  f.loseResponse(false);
  await f.controller.poll();
  assert.deepEqual([...f.applied], [sequence]);
  assert.deepEqual(f.journal.pending(), []);
});

test('cloud loss crosses the configured threshold and recovery reports the outage', async (t) => {
  const f = fixture(t);
  await f.controller.poll();
  assert.equal(f.controller.state, 'ONLINE');
  f.reachable(false);
  t.mock.timers.tick(29_999);
  assert.equal(f.controller.state, 'ONLINE');
  t.mock.timers.tick(1);
  assert.equal(f.controller.state, 'OFFLINE');
  f.reachable(true);
  await f.controller.poll();
  assert.equal(f.controller.state, 'ONLINE');
  assert.match(JSON.stringify(f.health.at(-1)), /lastOutageMs/);
});

test('config defaults to 30 seconds, 24 hours and the policy for each point direction', () => {
  const raw = {
    deviceId, deviceTokenEnv: 'TEST_TOKEN', localSecretEnv: 'TEST_LOCAL', listenPort: 9001, actuatorPort: 9002,
    accessPoints: [{ id: entry, direction: 'ENTRY' }, { id: exit, direction: 'EXIT' }],
  };
  const env = { TEST_TOKEN: 't'.repeat(32), TEST_LOCAL: 'l'.repeat(32) };
  const cfg = parseOfflineConfig(raw, env);
  assert.equal(cfg.outageMs, 30_000);
  assert.equal(cfg.maxCacheAgeMs, 86_400_000);
  assert.deepEqual(cfg.points.map(({ mode }) => mode), ['FAIL_SECURE', 'FAIL_SAFE']);
  assert.throws(() => parseOfflineConfig({ ...raw, outageSeconds: 0 }, env), /outageSeconds/);
  assert.throws(() => parseOfflineConfig({ ...raw, maxCacheAgeHours: -1 }, env), /maxCacheAgeHours/);
});

test('warns when maxCacheAgeHours exceeds 72 hours', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'edge-warn-'));
  const journal = new OfflineJournal(join(dir, 'journal.sqlite'), deviceId);
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const warnings: string[] = [];
  const cloud: OfflineCloud = {
    snapshot: async () => snapshot,
    replay: async () => ({ syncedCount: 0, duplicateCount: 0, rejectedSequences: [] }),
    health: async () => {},
  };
  new OfflineController(
    { ...config, maxCacheAgeMs: 73 * 3_600_000 },
    cloud,
    new SnapshotStore(join(dir, 'cache'), config.deviceToken, deviceId),
    journal,
    async () => {},
    { info() {}, warn(msg) { warnings.push(msg); }, error() {} },
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /72 hours/);
});

test('offline sync caps outage backoff and recovers promptly after a lost replay response', async (t) => {
  const f = fixture(t);
  await f.controller.poll();
  f.reachable(false);
  f.loseResponse(true);

  const abort = new AbortController();
  const delays: number[] = [];
  let offlineDecisionSent = false;
  let step = 0;

  await runSources([{
    name: 'offline-cloud',
    pollIntervalSec: 2.5,
    maxRetryMs: 5_000,
    tick: () => f.controller.poll(),
    close: async () => {},
  }], abort.signal, { info() {}, warn() {}, error() {} }, {
    random: () => 1,
    sleepFn: async (ms) => {
      delays.push(ms);
      t.mock.timers.tick(ms);
      step++;
      // After 8 failed ticks (outage > 30s), record an offline admission and restore connectivity.
      if (step === 8 && !offlineDecisionSent) {
        offlineDecisionSent = true;
        assert.equal(f.controller.state, 'OFFLINE');
        assert.equal((await f.controller.verify(entry, 'PIN', hash('123456'))).decision, 'AUTHORIZED');
        f.reachable(true);
      } else if (step === 9) {
        // Tick 9 pulled snapshot and had its replay accepted, but response was lost; next retry succeeds.
        f.loseResponse(false);
      } else if (step === 10) {
        abort.abort();
      }
    },
  });

  // Backoff during prolonged outage and after the lost replay response never exceeds 5_000 ms, then resets on recovery.
  assert.deepEqual(delays, [1000, 2000, 4000, 5000, 5000, 5000, 5000, 5000, 5000, 2500]);
  assert.equal(f.controller.state, 'ONLINE');
  assert.deepEqual(f.journal.pending(), []);
  assert.equal(f.applied.size, 1);
  assert.match(JSON.stringify(f.health.at(-1)), /lastOutageMs/);
});
