import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ActuatorRefused, OfflineController, ReleaseBlocked, type OfflineCloud } from '../src/offline/controller';
import { parseOfflineConfig, type OfflineConfig } from '../src/offline/config';
import { OfflineJournal } from '../src/offline/journal';
import { SnapshotStore, type Snapshot } from '../src/offline/snapshot';
import { loopbackActuator, offlineCloud, startLocalInput } from '../src/offline/transport';
import { createFetchClient } from '../src/http';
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
  let mqttConnected = true;
  let clockOffsetMs = 0;
  let output: () => Promise<void> = async () => {};
  let loseResponse = false;
  let rejectReplay = false;
  let outputFault = false;
  const cloud: OfflineCloud = {
    snapshot: async () => {
      if (!reachable) throw new Error('link down');
      return { ...snapshot, serverTime: new Date(Date.now() + clockOffsetMs).toISOString(), mqttConnected };
    },
    replay: async (events) => {
      let syncedCount = 0;
      for (const event of events) {
        if (!applied.has(event.sequence)) syncedCount++;
        applied.add(event.sequence);
      }
      if (loseResponse) throw new Error('response lost after transaction committed');
      if (rejectReplay) return { syncedCount: 0, duplicateCount: 0, rejectedSequences: events.map(({ sequence }) => sequence) };
      return { syncedCount, duplicateCount: events.length - syncedCount, rejectedSequences: [] };
    },
    health: async (meta) => { health.push(meta); },
  };
  const build = () => new OfflineController(pointConfig, cloud, cache, journal, async (id, command) => {
    if (failing.has(id)) throw new Error('relay offline');
    if (blocked.has(id)) throw new ReleaseBlocked('release blocked');
    motions.push(`${id} ${command}`);
    await output();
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
    mqtt(value: boolean) { mqttConnected = value; },
    clockOffset(value: number) { clockOffsetMs = value; },
    output(handler: () => Promise<void>) { output = handler; },
    loseResponse(value: boolean) { loseResponse = value; },
    rejectReplay(value: boolean) { rejectReplay = value; },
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

test('a reset still releases an emergency hold whose first journal write failed', async (t) => {
  const f = fixture(t);
  f.reachable(false);
  t.mock.method(f.journal, 'recordEmergency', () => { throw new Error('disk full'); }, { times: 1 });
  await f.controller.emergency(true);
  assert.deepEqual(f.motions, [`${exit} HOLD_OPEN`, `${exit2} HOLD_OPEN`]);
  await f.controller.emergency(false);
  assert.deepEqual(f.motions.slice(2), [`${exit} RELEASE_HOLD`, `${exit2} RELEASE_HOLD`]);
  assert.equal(f.journal.emergencyHeld(), false);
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

test('failed /verify actuation audits a denial and releases the single-use pass', async (t) => {
  const f = fixture(t);
  await f.disconnect();
  const portProbe = createServer();
  await new Promise<void>((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
  const address = portProbe.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve, reject) => portProbe.close((error) => error ? reject(error) : resolve()));
  const close = await startLocalInput({ ...config, listenPort: address.port }, f.controller, createLogger('offline-test'));
  t.after(close);
  const verify = () => fetch(`http://127.0.0.1:${address.port}/verify`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.localSecret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ accessPointId: entry, kind: 'PIN', credentialHash: hash('123456') }),
  });
  f.output(async () => {
    throw new ActuatorRefused('actuator refused');
  });
  assert.equal((await verify()).status, 503);
  assert.deepEqual(f.journal.pending().map(({ decision, reasonCode }) => ({ decision, reasonCode })), [
    { decision: 'DENIED', reasonCode: 'OFFLINE_OUTPUT_FAILED' },
  ]);
  f.output(async () => {});
  assert.deepEqual(await (await verify()).json(), { decision: 'AUTHORIZED', reasonCode: 'OFFLINE_VISITOR' });
  assert.deepEqual(await (await verify()).json(), { decision: 'DENIED', reasonCode: 'OFFLINE_USE_LIMIT' });
});

test('an actuator timeout keeps the reservation and records the output as unconfirmed', async (t) => {
  const f = fixture(t);
  await f.disconnect();
  f.output(async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); });
  await assert.rejects(() => f.controller.verify(entry, 'PIN', hash('123456')), /output not acknowledged/);
  assert.deepEqual(f.journal.pending().map(({ decision, reasonCode }) => ({ decision, reasonCode })), [
    { decision: 'AUTHORIZED', reasonCode: 'OFFLINE_OUTPUT_UNCONFIRMED' },
  ]);
  f.output(async () => {});
  assert.equal((await f.controller.verify(entry, 'PIN', hash('123456'))).reasonCode, 'OFFLINE_USE_LIMIT');
});

test('the loopback actuator treats a closed port or a non-2xx reply as a definitive refusal and a timeout as unknown', async () => {
  const open = config;
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  await assert.rejects(() => loopbackActuator(createFetchClient(1500, 'error'), { ...open, actuatorPort: address.port })(entry, 'OPEN'), ActuatorRefused);
  const reply = (status: number) => loopbackActuator({ request: async () => ({ status, headers: {}, json: undefined }) }, open);
  await assert.rejects(() => reply(503)(entry, 'OPEN'), ActuatorRefused);
  await assert.rejects(() => reply(200)(entry, 'OPEN'), (error: unknown) => error instanceof Error && !(error instanceof ActuatorRefused));
  const timedOut = loopbackActuator({ request: async () => { throw new DOMException('timeout', 'TimeoutError'); } }, open);
  await assert.rejects(() => timedOut(entry, 'OPEN'), (error: unknown) => !(error instanceof ActuatorRefused));
});

test('cloud replay cannot consume a visitor use while local actuation is in flight', async (t) => {
  const f = fixture(t);
  await f.disconnect();
  let notifyStarted!: () => void;
  let failOutput!: (error: Error) => void;
  const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
  const output = new Promise<void>((_resolve, reject) => { failOutput = reject; });
  f.output(() => { notifyStarted(); return output; });
  const verify = f.controller.verify(entry, 'PIN', hash('123456'));
  const failure = assert.rejects(verify, /output not acknowledged/);
  await started;
  f.reachable(true);
  try {
    await f.controller.poll();
    assert.equal(f.applied.size, 0);
  } finally {
    failOutput(new ActuatorRefused('actuator refused'));
    await failure;
  }
  assert.equal(f.journal.pending()[0]?.reasonCode, 'OFFLINE_OUTPUT_FAILED');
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

test('MQTT loss uses local policy while HTTPS still works and recovers when MQTT returns', async (t) => {
  const f = fixture(t);
  await f.controller.poll();
  const startup = await f.controller.verify(entry, 'PIN', hash('123456'));
  assert.equal(startup.reasonCode, 'USE_CLOUD');
  f.mqtt(false);
  await f.controller.poll();
  assert.equal(f.controller.state, 'OFFLINE');
  assert.equal((await f.controller.verify(exit)).reasonCode, 'OFFLINE_FAIL_SAFE_EXIT');
  assert.equal((await f.controller.verify(exit2)).decision, 'DENIED');
  assert.equal((await f.controller.verify(entry, 'PIN', hash('invalid'))).decision, 'DENIED');
  assert.equal((await f.controller.verify(entry, 'PIN', hash('123456'))).reasonCode, 'OFFLINE_VISITOR');
  await f.controller.poll();
  assert(f.applied.size > 0);
  f.mqtt(true);
  await f.controller.poll();
  assert.equal(f.controller.state, 'ONLINE');
  assert.equal((await f.controller.verify(entry, 'PIN', hash('123456'))).reasonCode, 'USE_CLOUD');
});

test('retained rejected events do not keep the reader on local policy after MQTT recovers', async (t) => {
  const f = fixture(t);
  await f.controller.poll();
  f.mqtt(false);
  await f.controller.poll();
  assert.equal((await f.controller.verify(entry, 'PIN', hash('123456'))).reasonCode, 'OFFLINE_VISITOR');
  f.rejectReplay(true);
  await f.controller.poll();
  assert.deepEqual(f.journal.counts(), { queued: 0, rejected: 1 });
  f.mqtt(true);
  await f.controller.poll();
  assert.equal(f.controller.state, 'ONLINE');
});

test('a failed output-result write after a successful open still authorizes and recovers for replay', async (t) => {
  const f = fixture(t);
  await f.disconnect();
  const finish = t.mock.method(f.journal, 'finishOutput', () => { throw new Error('disk full'); });
  assert.deepEqual(await f.controller.verify(entry, 'PIN', hash('123456')), { decision: 'AUTHORIZED', reasonCode: 'OFFLINE_VISITOR' });
  assert.deepEqual(f.journal.pending(), []);
  finish.mock.restore();
  f.reachable(true);
  await f.controller.poll();
  assert.equal(f.applied.size, 1);
  assert.deepEqual(f.journal.pending(), []);
  assert.deepEqual(f.journal.counts(), { queued: 0, rejected: 0 });
  assert.equal(f.health.some((meta) => meta.localAuditError === true), true);
});

test('an existing journal without output tracking is upgraded in place', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'edge-journal-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'journal.sqlite');
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE controller (id INTEGER PRIMARY KEY CHECK (id = 1), device_id TEXT NOT NULL, egress_hold INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE event (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT CHECK (sequence <= 2147483647),
      payload TEXT NOT NULL, consumed_pass TEXT, rejected INTEGER NOT NULL DEFAULT 0
    );
  `);
  legacy.prepare('INSERT INTO controller(id, device_id) VALUES (1, ?)').run(deviceId);
  legacy.prepare('INSERT INTO event(payload, consumed_pass) VALUES (?, ?)').run(JSON.stringify({
    accessPointId: entry, decision: 'AUTHORIZED', reasonCode: 'OFFLINE_VISITOR', credentialType: 'PIN', passId,
    timestamp: new Date(time).toISOString(),
  }), passId);
  legacy.close();
  const journal = new OfflineJournal(file, deviceId);
  t.after(() => journal.close());
  assert.deepEqual(journal.pending().map(({ sequence, decision, reasonCode }) => ({ sequence, decision, reasonCode })), [
    { sequence: 1, decision: 'AUTHORIZED', reasonCode: 'OFFLINE_VISITOR' },
  ]);
});

test('reopening a journal marks an output without a result as unconfirmed and keeps its reservation', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'edge-journal-unconfirmed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'journal.sqlite');
  const event = {
    accessPointId: entry, decision: 'AUTHORIZED', reasonCode: 'OFFLINE_VISITOR', credentialType: 'PIN', passId,
    timestamp: new Date(time).toISOString(),
  } as const;
  const crashed = new OfflineJournal(file, deviceId);
  assert.equal(crashed.record(event, 1, true).outputSequence, 1);
  assert.deepEqual(crashed.pending(), []);
  crashed.close();
  const journal = new OfflineJournal(file, deviceId);
  t.after(() => journal.close());
  assert.deepEqual(journal.pending().map(({ decision, reasonCode }) => ({ decision, reasonCode })), [
    { decision: 'AUTHORIZED', reasonCode: 'OFFLINE_OUTPUT_UNCONFIRMED' },
  ]);
  assert.equal(journal.record(event, 1, true).decision.reasonCode, 'OFFLINE_USE_LIMIT');
});

test('edge snapshot transport carries MQTT readiness to the controller', async () => {
  const cloud = offlineCloud({ request: async () => ({ status: 200, headers: {}, json: { ...snapshot, mqttConnected: false } }) },
    'https://cloud.invalid', config);
  assert.equal((await cloud.snapshot()).mqttConnected, false);
});

test('clock skew is reported to the API even when the snapshot cannot be installed', async (t) => {
  const f = fixture(t);
  await f.controller.poll();
  f.clockOffset(60_001);
  await assert.rejects(() => f.controller.poll(), /clock differs from cloud/);
  assert.deepEqual(f.cache.load()?.credentials, []);
  assert.equal(f.health.at(-1)?.clockError, true);
});

test('clock skew does not block replay of queued offline events', async (t) => {
  const f = fixture(t);
  await f.disconnect();
  assert.equal((await f.controller.verify(entry, 'PIN', hash('123456'))).decision, 'AUTHORIZED');
  f.reachable(true);
  f.clockOffset(60_001);
  await assert.rejects(() => f.controller.poll(), /clock differs from cloud/);
  assert.equal(f.applied.size, 1);
  assert.deepEqual(f.journal.pending(), []);
  assert.deepEqual(f.cache.load()?.credentials, []);
  assert.equal(f.health.at(-1)?.clockError, true);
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
    snapshot: async () => ({ ...snapshot, mqttConnected: true }),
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
