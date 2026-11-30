import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createLogger } from '../src/log';
import { parseOfflineConfig } from '../src/offline/config';
import { Contact } from '../src/offline/hardware/contacts';
import { createHardwareIo } from '../src/offline/hardware/io';
import { type Actuator, OfflineController } from '../src/offline/controller';
import { OfflineJournal } from '../src/offline/journal';
import { SnapshotStore } from '../src/offline/snapshot';

const entry = 'a0000000-0000-4000-8000-000000000001';
const exit = 'a0000000-0000-4000-8000-000000000002';
const env = { TEST_TOKEN: 'd'.repeat(32), TEST_LOCAL: 'l'.repeat(32) };
const rawConfig = {
  deviceId: 'b0000000-0000-4000-8000-000000000001',
  deviceTokenEnv: 'TEST_TOKEN', localSecretEnv: 'TEST_LOCAL', listenPort: 9001,
};
const log = createLogger('hardware-test');
const noLoopback: Actuator = async () => assert.fail('expected a hardware relay');

test('validates local hardware config, defaults entry release off, and retains the loopback path', () => {
  const relay = { type: 'MODBUS_TCP', host: '127.0.0.1', unitId: 1, coil: 0, pulseMs: 50 };
  const point = { id: entry, direction: 'ENTRY', relay };
  const parse = (accessPoints: unknown[], overrides: Record<string, unknown> = {}) =>
    parseOfflineConfig({ ...rawConfig, accessPoints, ...overrides }, env);
  assert.equal(parse([point]).points[0]?.releaseOnFireAlarm, false);
  const fireInput = { host: relay.host, unitId: 1, address: 0 };
  assert.equal(parse([{ ...point, releaseOnFireAlarm: true }], { fireInput }).points[0]?.releaseOnFireAlarm, true);
  assert.throws(() => parse([{ ...point, releaseOnFireAlarm: true }]), /releaseOnFireAlarm requires offline\.fireInput/);
  const exitPoint = { id: exit, direction: 'EXIT', requestToExit: { host: relay.host, unitId: 1, address: 1 } };
  assert.equal(parse([exitPoint], { actuatorPort: 9002 }).points[0]?.requestToExit?.address, 1);
  assert.throws(() => parse([{ ...exitPoint, mode: 'FAIL_SECURE' }], { actuatorPort: 9002 }), /requestToExit requires a FAIL_SAFE exit/);
  assert.throws(() => parse([{ ...point, releaseOnFireAlarm: 'true' }]), /releaseOnFireAlarm/);
  assert.throws(() => parse([{ ...point, releaseOnFireAlarm: null }]), /releaseOnFireAlarm/);
  assert.throws(() => parse([{ ...point, direction: 'EXIT', releaseOnFireAlarm: true }]), /releaseOnFireAlarm/);
  assert.throws(() => parse([{ ...point, relay: { ...relay, coil: 65_536 } }]), /coil/);
  assert.throws(() => parse([{ ...point, relay: { ...relay, pulseMs: 0 } }]), /pulseMs/);
  assert.throws(() => parse([{ ...point, relay: { ...relay, type: 'HTTP', url: 'http://user@board/relay' } }]), /url/);
  assert.throws(() => parse([point, { ...point, id: exit, direction: 'EXIT' }]), /relay/);
  assert.throws(() => parse([{ ...point, requestToExit: { host: relay.host, unitId: 1, address: 0 } }]), /requestToExit/);
  assert.throws(() => parse([{ id: exit, direction: 'EXIT', obstructionInput: { host: relay.host, unitId: 1, address: 0 } }], { actuatorPort: 9002 }), /obstructionInput/);
  assert.throws(() => parse([point], { fireInput: { host: relay.host, unitId: 1, address: 0, failSafeOnLoss: 1 } }), /failSafeOnLoss/);
  const mixed = parse([point, { id: exit, direction: 'EXIT' }], { actuatorPort: 9002 });
  assert.equal(mixed.actuatorPort, 9002);
});

test('a loop stall does not reset the debounce of a still-asserted contact', async (t) => {
  const server = createServer((socket) => {
    socket.on('data', (packet: Buffer) => {
      if (packet.length < 12) return;
      const reply = Buffer.concat([packet.subarray(0, 8), Buffer.from([1, 1])]);
      reply.writeUInt16BE(4, 4);
      socket.end(reply);
    });
  });
  const port = await listen(server, t);
  let now = 0;
  const contact = new Contact({ host: '127.0.0.1', port, unitId: 7, address: 1, activeHigh: true, debounceMs: 150 }, () => now, log, 'fire alarm');
  await contact.poll();
  assert.equal(contact.active(), false);
  now = 150;
  await contact.poll();
  assert.equal(contact.active(), true);
  now = 1_700;
  assert.equal(contact.available(), false, 'a stalled loop leaves the reading stale');
  await contact.poll();
  assert.equal(contact.active(), true, 'continuously asserted contact stays active after a stall');
});

async function listen(server: ReturnType<typeof createServer>, t: TestContext): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return address.port;
}

test('HTTP uses explicit relay state, preserves hold, and routes unconfigured points to loopback', async (t) => {
  const requests: unknown[] = [];
  const server = createHttpServer((request, response) => {
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/relay/1');
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      requests.push(JSON.parse(body) as unknown);
      response.writeHead(200).end('OK');
    });
  });
  const port = await listen(server, t);
  const cfg = parseOfflineConfig({ ...rawConfig, actuatorPort: 9002, accessPoints: [
    { id: exit, direction: 'EXIT', relay: { type: 'HTTP', url: `http://127.0.0.1:${port}/relay/1`, pulseMs: 50 } },
    { id: entry, direction: 'ENTRY' },
  ] }, env);
  const loopback: unknown[] = [];
  let now = 0;
  const io = createHardwareIo(cfg, async (...args) => { loopback.push(args); }, log, () => now);
  await io.actuate(exit, 'OPEN');
  now = 49;
  await io.tickOutputs();
  assert.deepEqual(requests, [{ on: true }]);
  now = 50;
  await io.tickOutputs();
  await io.actuate(exit, 'HOLD_OPEN');
  await io.actuate(exit, 'HOLD_OPEN');
  await io.actuate(exit, 'OPEN');
  now = 100;
  await io.tickOutputs();
  await io.actuate(exit, 'RELEASE_HOLD');
  await io.actuate(exit, 'RELEASE_HOLD');
  await io.actuate(entry, 'OPEN');
  assert.deepEqual(requests, [{ on: true }, { on: false }, { on: true }, { on: true }, { on: false }]);
  assert.deepEqual(loopback, [[entry, 'OPEN']]);
});

test('Modbus TCP bench: pulse, latched hold, obstruction, debounced contacts and loss of fire input', async (t) => {
  const contacts = new Map([[1, false], [2, false], [3, false]]);
  const writes: boolean[] = [];
  const lost = new Set<number>();
  const server = createServer((socket) => {
    let packet = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      packet = Buffer.concat([packet, chunk]);
      if (packet.length < 12) return;
      assert.equal(packet.readUInt16BE(2), 0);
      assert.equal(packet.readUInt16BE(4), 6);
      assert.equal(packet[6], 7);
      const address = packet.readUInt16BE(8);
      const value = packet.readUInt16BE(10);
      if (packet[7] === 5) {
        assert.equal(address, 8);
        assert(value === 0xff00 || value === 0);
        writes.push(value === 0xff00);
        socket.end(packet);
      } else {
        assert.equal(packet[7], 2);
        assert.equal(value, 1);
        assert(contacts.has(address));
        if (lost.has(address)) {
          socket.end();
          return;
        }
        const reply = Buffer.concat([packet.subarray(0, 8), Buffer.from([1, Number(contacts.get(address))])]);
        reply.writeUInt16BE(4, 4);
        socket.write(reply.subarray(0, 5));
        setImmediate(() => socket.end(reply.subarray(5)));
      }
    });
  });
  const port = await listen(server, t);
  const endpoint = { host: '127.0.0.1', port, unitId: 7 };
  const contact = (address: number) => ({ ...endpoint, address, debounceMs: 30 });
  const cfg = parseOfflineConfig({ ...rawConfig, fireInput: { ...contact(1), failSafeOnLoss: true }, accessPoints: [
    { id: exit, direction: 'EXIT', relay: { type: 'MODBUS_TCP', ...endpoint, coil: 8, pulseMs: 50 },
      requestToExit: contact(2), obstructionInput: contact(3) },
  ] }, env);
  let now = 0;
  const io = createHardwareIo(cfg, noLoopback, log, () => now);
  const dir = mkdtempSync(join(tmpdir(), 'edge-hardware-'));
  const journal = new OfflineJournal(join(dir, 'journal.sqlite'), cfg.deviceId);
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const cache = new SnapshotStore(join(dir, 'snapshot'), cfg.deviceToken, cfg.deviceId);
  const controller = new OfflineController(cfg, {
    snapshot: async () => assert.fail('bench must work without a cloud request'),
    replay: async () => assert.fail('bench must work without cloud replay'),
    health: async () => assert.fail('bench must work without cloud health'),
  }, cache, journal, io.actuate, log, () => now, io.canResetEmergency);
  const requests: string[] = [];
  let alarms = 0;
  const input = {
    async emergency(held: boolean) {
      assert.equal(held, true);
      alarms++;
      await controller.emergency(held);
    },
    async verify(id: string) {
      requests.push(id);
      assert.equal((await controller.verify(id)).reasonCode, 'OFFLINE_FAIL_SAFE_EXIT');
    },
  };
  const inputPoller = (hardware: typeof io) => {
    const signal = new AbortController().signal;
    const inputs = hardware.sources(input).filter(({ name }) => name.endsWith('-input'));
    return async (ms: number) => {
      now += ms;
      await Promise.all(inputs.map((source) => source.tick(signal)));
    };
  };
  const poll = inputPoller(io);

  await controller.restoreEgress(io.canRelease);
  assert.deepEqual(writes, []);
  await poll(0);
  assert.equal(io.canResetEmergency(), false);
  now += 30;
  assert.equal(io.canResetEmergency(), false, 'elapsed time alone cannot confirm a clear contact');
  await poll(0);
  assert.equal(io.canResetEmergency(), true);
  await io.actuate(exit, 'OPEN');
  now += 49;
  await io.tickOutputs();
  assert.deepEqual(writes, [true]);
  await poll(1);
  await io.tickOutputs();
  assert.deepEqual(writes, [true, false]);

  contacts.set(2, true);
  await poll(1);
  contacts.set(2, false);
  await poll(10);
  assert.deepEqual(requests, []);
  contacts.set(2, true);
  await poll(1);
  await poll(30);
  await poll(1);
  assert.deepEqual(requests, [exit]);
  lost.add(2);
  contacts.set(3, true);
  await poll(50);
  await io.tickOutputs();
  assert.deepEqual(writes, [true, false, true]);
  contacts.set(3, false);
  await poll(1);
  await io.tickOutputs();
  assert.equal(writes.at(-1), true);
  lost.add(3);
  await poll(30);
  await io.tickOutputs();
  assert.equal(writes.at(-1), true);
  lost.delete(3);
  lost.delete(2);
  await poll(1);
  await poll(30);
  await io.tickOutputs();
  assert.deepEqual(requests, [exit]);
  assert.deepEqual(writes, [true, false, true, false]);

  lost.add(1);
  await poll(1);
  assert.equal(alarms, 1);
  assert.equal(io.canResetEmergency(), false);
  await assert.rejects(controller.emergency(false), /fire input must be clear/);
  assert.equal(writes.at(-1), true);
  await poll(1);
  assert.equal(alarms, 1);
  lost.delete(1);
  await poll(1);
  assert.equal(io.canResetEmergency(), false);
  await poll(30);
  assert.equal(io.canResetEmergency(), true);
  assert.equal(writes.at(-1), true, 'recovery does not reset a hold');
  contacts.set(3, true);
  await poll(1);
  await assert.rejects(controller.emergency(false), /local emergency output failed/);
  contacts.set(3, false);
  await poll(1);
  await poll(30);
  await controller.restoreEgress();
  await controller.emergency(false);
  assert.deepEqual(writes, [true, false, true, false, true, false]);

  contacts.set(1, true);
  await poll(1);
  assert.equal(alarms, 1);
  assert.equal(io.canResetEmergency(), false);
  await poll(30);
  assert.equal(alarms, 2);
  assert.equal(writes.at(-1), true);

  lost.add(1);
  const ignoreLossCfg = parseOfflineConfig({ ...rawConfig, actuatorPort: 9002,
    fireInput: { ...contact(1), activeHigh: false, failSafeOnLoss: false },
    accessPoints: [{ id: exit, direction: 'EXIT' }],
  }, env);
  const ignoreLoss = createHardwareIo(ignoreLossCfg, noLoopback, log, () => now);
  const alarmsBeforeLoss = alarms;
  const pollIgnoringLoss = inputPoller(ignoreLoss);
  await pollIgnoringLoss(0);
  assert.equal(alarms, alarmsBeforeLoss);
  assert.equal(ignoreLoss.canResetEmergency(), false);
  lost.delete(1);
  await pollIgnoringLoss(0);
  await pollIgnoringLoss(30);
  assert.equal(ignoreLoss.canResetEmergency(), true);
});
