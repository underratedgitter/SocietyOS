import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createLogger } from '../src/log';
import { type OfflineConfig, parseOfflineConfig } from '../src/offline/config';
import { Contact } from '../src/offline/hardware/contacts';
import { createHardwareIo } from '../src/offline/hardware/io';
import { type Actuator, OfflineController, ReleaseBlocked } from '../src/offline/controller';
import { OfflineJournal } from '../src/offline/journal';
import { SnapshotStore } from '../src/offline/snapshot';
import { runSources } from '../src/runner';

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

async function discreteInputs(t: TestContext, values: Map<number, boolean>, lost = new Set<number>()): Promise<number> {
  const server = createServer((socket) => {
    socket.on('data', (packet: Buffer) => {
      if (packet.length < 12) return;
      const address = packet.readUInt16BE(8);
      if (lost.has(address)) { socket.end(); return; }
      const reply = Buffer.concat([packet.subarray(0, 8), Buffer.from([1, Number(values.get(address))])]);
      reply.writeUInt16BE(4, 4);
      socket.end(reply);
    });
  });
  return listen(server, t);
}

async function modbusCoil(t: TestContext, hang = false): Promise<{ port: number; writes: { on: boolean; at: number }[] }> {
  const writes: { on: boolean; at: number }[] = [];
  const server = createServer((socket) => {
    socket.on('data', (packet: Buffer) => {
      if (packet.length < 12 || hang) return;
      writes.push({ on: packet.readUInt16BE(10) === 0xff00, at: performance.now() });
      socket.end(packet);
    });
  });
  return { port: await listen(server, t), writes };
}

async function httpRelay(t: TestContext): Promise<{ url: string; states: boolean[]; reject: boolean }> {
  const board = { url: '', states: [] as boolean[], reject: false };
  const server = createHttpServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      if (board.reject) { response.writeHead(500).end(); return; }
      board.states.push((JSON.parse(body) as { on: boolean }).on);
      response.writeHead(200).end('OK');
    });
  });
  board.url = `http://127.0.0.1:${await listen(server, t)}/relay`;
  return board;
}

function controllerFor(t: TestContext, cfg: OfflineConfig, io: ReturnType<typeof createHardwareIo>, now: () => number) {
  const dir = mkdtempSync(join(tmpdir(), 'edge-hardware-'));
  const journal = new OfflineJournal(join(dir, 'journal.sqlite'), cfg.deviceId);
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const cache = new SnapshotStore(join(dir, 'snapshot'), cfg.deviceToken, cfg.deviceId);
  return new OfflineController(cfg, {
    snapshot: async () => assert.fail('no cloud request expected'),
    replay: async () => assert.fail('no cloud replay expected'),
    health: async () => assert.fail('no cloud health expected'),
  }, cache, journal, io.actuate, log, now, io.canResetEmergency);
}

const abort = new AbortController().signal;
const fireContact = (port: number) => ({ host: '127.0.0.1', port, unitId: 1, address: 1, debounceMs: 0, failSafeOnLoss: true });

test('a loop stall does not reset the debounce of a still-asserted contact', async (t) => {
  const port = await discreteInputs(t, new Map([[1, true]]));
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

test('a failed fire hold is latched and retried by restoreEgress instead of re-run on every poll', async (t) => {
  const board = await httpRelay(t);
  board.reject = true;
  const cfg = parseOfflineConfig({ ...rawConfig, fireInput: fireContact(await discreteInputs(t, new Map([[1, true]]))),
    accessPoints: [{ id: exit, direction: 'EXIT', relay: { type: 'HTTP', url: board.url, pulseMs: 50 } }] }, env);
  let now = 0;
  const io = createHardwareIo(cfg, noLoopback, log, () => now);
  const controller = controllerFor(t, cfg, io, () => now);
  let alarms = 0;
  const [fireSource] = io.sources({
    async emergency(held: boolean) { alarms++; await controller.emergency(held); },
    verify: async () => assert.fail('no exit request expected'),
  });
  assert.equal(fireSource?.name, 'offline-fire-input');
  for (let i = 0; i < 5; i++) {
    now += 100;
    await fireSource?.tick(abort);
  }
  assert.equal(alarms, 1);
  assert.deepEqual(board.states, []);
  board.reject = false;
  await controller.restoreEgress(io.canRelease);
  assert.deepEqual(board.states, [true]);
});

test('an opted-in entry relay stays held and cannot close while the fire input blocks it', async (t) => {
  const board = await httpRelay(t);
  const contacts = new Map([[1, true]]);
  const cfg = parseOfflineConfig({ ...rawConfig, fireInput: fireContact(await discreteInputs(t, contacts)),
    accessPoints: [{ id: entry, direction: 'ENTRY', releaseOnFireAlarm: true, relay: { type: 'HTTP', url: board.url, pulseMs: 50 } }] }, env);
  let now = 0;
  const io = createHardwareIo(cfg, noLoopback, log, () => now);
  const controller = controllerFor(t, cfg, io, () => now);
  const [fireSource] = io.sources({ emergency: (held) => controller.emergency(held), verify: async () => undefined });
  await fireSource?.tick(abort);
  assert.deepEqual(board.states, [true]);
  assert.equal(io.canRelease(entry), false);
  await io.actuate(entry, 'OPEN');
  await assert.rejects(io.actuate(entry, 'RELEASE_HOLD'), ReleaseBlocked);
  now += 1_000;
  await io.tickOutputs();
  assert.deepEqual(board.states, [true], 'neither a pulse nor a tick de-energizes a held relay during fire');
  await assert.rejects(controller.emergency(false), /fire input must be clear/);
  contacts.set(1, false);
  await fireSource?.tick(abort);
  await controller.emergency(false);
  assert.deepEqual(board.states, [true, false]);
});

test('the loopback fallback rejects RELEASE_HOLD while fire blocks, and passes it through once clear', async (t) => {
  const contacts = new Map([[1, true]]);
  const cfg = parseOfflineConfig({ ...rawConfig, actuatorPort: 9002, fireInput: fireContact(await discreteInputs(t, contacts)),
    accessPoints: [{ id: entry, direction: 'ENTRY' }] }, env);
  const calls: unknown[][] = [];
  const io = createHardwareIo(cfg, async (...args) => { calls.push(args); }, log, () => 0);
  const [fireSource] = io.sources({ emergency: async () => undefined, verify: async () => undefined });
  await fireSource?.tick(abort);
  await assert.rejects(io.actuate(entry, 'RELEASE_HOLD'), ReleaseBlocked);
  assert.deepEqual(calls, []);
  await io.actuate(entry, 'OPEN');
  assert.deepEqual(calls, [[entry, 'OPEN']]);
  contacts.set(1, false);
  await fireSource?.tick(abort);
  await io.actuate(entry, 'RELEASE_HOLD');
  assert.deepEqual(calls, [[entry, 'OPEN'], [entry, 'RELEASE_HOLD']]);
});

test('only a non-emergency relay is driven off at startup', async (t) => {
  const [entryBoard, exitBoard] = [await httpRelay(t), await httpRelay(t)];
  const cfg = parseOfflineConfig({ ...rawConfig, accessPoints: [
    { id: entry, direction: 'ENTRY', relay: { type: 'HTTP', url: entryBoard.url, pulseMs: 50 } },
    { id: exit, direction: 'EXIT', relay: { type: 'HTTP', url: exitBoard.url, pulseMs: 50 } },
  ] }, env);
  const io = createHardwareIo(cfg, noLoopback, log, () => 0);
  await io.tickOutputs();
  await io.tickOutputs();
  assert.deepEqual(entryBoard.states, [false], 'the entry relay starts de-energized, once');
  assert.deepEqual(exitBoard.states, [], 'the exit relay is left to the emergency state');
});

test('maxEnergizedMs is validated and defaults to 60 seconds', () => {
  const relay = { type: 'MODBUS_TCP', host: '127.0.0.1', unitId: 1, coil: 0, pulseMs: 500 };
  const parse = (overrides: Record<string, unknown>) => parseOfflineConfig({ ...rawConfig, accessPoints: [
    { id: entry, direction: 'ENTRY', relay: { ...relay, ...overrides } },
  ] }, env).points[0]?.relay;
  assert.equal(parse({})?.maxEnergizedMs, 60_000);
  assert.equal(parse({ maxEnergizedMs: 500 })?.maxEnergizedMs, 500);
  assert.equal(parse({ maxEnergizedMs: 3_600_000 })?.maxEnergizedMs, 3_600_000);
  assert.throws(() => parse({ maxEnergizedMs: 499 }), /maxEnergizedMs/);
  assert.throws(() => parse({ maxEnergizedMs: 3_600_001 }), /maxEnergizedMs/);
  assert.throws(() => parse({ maxEnergizedMs: 1000.5 }), /maxEnergizedMs/);
  assert.throws(() => parse({ maxEnergizedMs: '1000' }), /maxEnergizedMs/);
});

test('an entry relay is released after maxEnergizedMs only when its obstruction sensor is unavailable', async (t) => {
  const [entryCoil, exitCoil] = [await modbusCoil(t), await modbusCoil(t)];
  const contacts = new Map([[3, false]]);
  const lost = new Set<number>();
  const sensor = { host: '127.0.0.1', port: await discreteInputs(t, contacts, lost), unitId: 7, address: 3, debounceMs: 0 };
  const relay = (port: number, coil: number) => ({ type: 'MODBUS_TCP', host: '127.0.0.1', port, unitId: 7, coil, pulseMs: 50, maxEnergizedMs: 1_000 });
  const cfg = parseOfflineConfig({ ...rawConfig, accessPoints: [
    { id: entry, direction: 'ENTRY', relay: relay(entryCoil.port, 1), obstructionInput: sensor },
    { id: exit, direction: 'EXIT', relay: relay(exitCoil.port, 2), obstructionInput: sensor },
  ] }, env);
  let now = 0;
  const io = createHardwareIo(cfg, noLoopback, log, () => now);
  const sources = io.sources({ emergency: async () => undefined, verify: async () => undefined });
  const sense = sources.find(({ name }) => name === 'offline-obstruction-input');
  assert(sense);
  const step = async (ms: number) => { now += ms; await sense.tick(abort); await io.tickOutputs(); };
  const states = (coil: typeof entryCoil) => coil.writes.map(({ on }) => on);
  await step(0);
  assert.deepEqual(states(entryCoil), [false], 'startup de-energizes the entry relay');
  assert.equal(io.outputFault(), false);

  // An actively asserted obstruction is never overridden, however long it lasts.
  await io.actuate(entry, 'OPEN');
  await io.actuate(exit, 'OPEN');
  contacts.set(3, true);
  for (let i = 0; i < 10; i++) await step(500);
  assert.deepEqual(states(entryCoil), [false, true]);
  assert.equal(io.outputFault(), false);

  // An unreadable sensor releases the entry relay, but not before the limit and never an exit.
  lost.add(3);
  await step(100);
  await step(100);
  assert.deepEqual(states(entryCoil), [false, true], 'the limit counts from when the sensor was lost');
  await step(900);
  assert.deepEqual(states(entryCoil), [false, true, false]);
  assert.deepEqual(states(exitCoil), [true], 'an exit stays energized for egress');
  assert.equal(io.outputFault(), true);

  await io.actuate(entry, 'OPEN');
  await step(500);
  assert.deepEqual(states(entryCoil), [false, true, false, true], 'not released before the limit');
  await step(500);
  assert.deepEqual(states(entryCoil), [false, true, false, true, false]);
  assert.equal(io.outputFault(), true);

  lost.delete(3);
  contacts.set(3, false);
  await step(1);
  assert.equal(io.outputFault(), false, 'the fault clears once the sensor is readable again');
});

test('a sensor lost after a long asserted obstruction does not release the entry relay until maxEnergizedMs after the loss', async (t) => {
  const coil = await modbusCoil(t);
  const contacts = new Map([[3, false]]);
  const lost = new Set<number>();
  const sensor = { host: '127.0.0.1', port: await discreteInputs(t, contacts, lost), unitId: 7, address: 3, debounceMs: 0 };
  const cfg = parseOfflineConfig({ ...rawConfig, accessPoints: [
    { id: entry, direction: 'ENTRY', obstructionInput: sensor,
      relay: { type: 'MODBUS_TCP', host: '127.0.0.1', port: coil.port, unitId: 7, coil: 1, pulseMs: 50, maxEnergizedMs: 1_000 } },
  ] }, env);
  let now = 0;
  const io = createHardwareIo(cfg, noLoopback, log, () => now);
  const sense = io.sources({ emergency: async () => undefined, verify: async () => undefined })
    .find(({ name }) => name === 'offline-obstruction-input');
  assert(sense);
  const step = async (ms: number) => { now += ms; await sense.tick(abort); await io.tickOutputs(); };
  const states = () => coil.writes.map(({ on }) => on);
  await step(0);
  await io.actuate(entry, 'OPEN');
  contacts.set(3, true);
  for (let i = 0; i < 14; i++) await step(100);
  assert.deepEqual(states(), [false, true], 'an asserted obstruction holds the relay past the limit');

  lost.add(3);
  await step(100);
  await step(800);
  assert.deepEqual(states(), [false, true], 'the person may still be in the gate: not released right after the loss');
  assert.equal(io.outputFault(), false);
  await step(200);
  assert.deepEqual(states(), [false, true, false], 'released after the limit of continuous unavailability');
  assert.equal(io.outputFault(), true);
});

test('a sensor that recovers restarts the unavailability timer', async (t) => {
  const coil = await modbusCoil(t);
  const contacts = new Map([[3, false]]);
  const lost = new Set<number>();
  const sensor = { host: '127.0.0.1', port: await discreteInputs(t, contacts, lost), unitId: 7, address: 3, debounceMs: 0 };
  const cfg = parseOfflineConfig({ ...rawConfig, accessPoints: [
    { id: entry, direction: 'ENTRY', obstructionInput: sensor,
      relay: { type: 'MODBUS_TCP', host: '127.0.0.1', port: coil.port, unitId: 7, coil: 1, pulseMs: 50, maxEnergizedMs: 1_000 } },
  ] }, env);
  let now = 0;
  const io = createHardwareIo(cfg, noLoopback, log, () => now);
  const sense = io.sources({ emergency: async () => undefined, verify: async () => undefined })
    .find(({ name }) => name === 'offline-obstruction-input');
  assert(sense);
  const step = async (ms: number) => { now += ms; await sense.tick(abort); await io.tickOutputs(); };
  const states = () => coil.writes.map(({ on }) => on);
  await step(0);
  await io.actuate(entry, 'OPEN');
  contacts.set(3, true);
  await step(100);
  lost.add(3);
  await step(100);
  await step(800);
  lost.delete(3);
  await step(100);
  lost.add(3);
  await step(100);
  await step(800);
  assert.deepEqual(states(), [false, true], 'two short outages do not add up');
  await step(200);
  assert.deepEqual(states(), [false, true, false]);
});

test('a hung relay does not delay another relay closing its pulse', async (t) => {
  const stuck = await modbusCoil(t, true);
  const healthy = await modbusCoil(t);
  const relay = (port: number, coil: number) => ({ type: 'MODBUS_TCP', host: '127.0.0.1', port, unitId: 7, coil, pulseMs: 50 });
  const cfg = parseOfflineConfig({ ...rawConfig, accessPoints: [
    { id: entry, direction: 'ENTRY', relay: relay(stuck.port, 1) },
    { id: exit, direction: 'EXIT', relay: relay(healthy.port, 2) },
  ] }, env);
  const io = createHardwareIo(cfg, noLoopback, log);
  const stop = new AbortController();
  const running = runSources(io.sources({ emergency: async () => undefined, verify: async () => undefined }), stop.signal, log);
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const opened = performance.now();
    await io.actuate(exit, 'OPEN');
    await new Promise((resolve) => setTimeout(resolve, 300));
    const closed = healthy.writes.find((write) => !write.on);
    assert(closed, 'the healthy relay was closed');
    assert(closed.at - opened < 250, `closed ${Math.round(closed.at - opened)} ms after opening`);
  } finally {
    stop.abort();
    await running;
  }
});
