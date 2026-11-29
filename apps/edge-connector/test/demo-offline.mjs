import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [apiHost, deviceToken, credentialKey, expiry] = process.argv.slice(2);
const ids = Array.from({ length: 4 }, (_, i) => `0a000000-0000-4000-8000-00000000000${i}`);
const [deviceId, entry, exit1, exit2] = ids;
const dir = mkdtempSync(join(tmpdir(), 'edge-demo-'));
const localSecret = 'throwaway-local-demo-secret-2026';
const edgeConfig = join(dir, 'config.json');
const base = '/api/v1/device-api';
let connected = true;
let disconnectedCalls = 0;
let lostReplay = false;
let recovered = false;
let duplicateCount = 0;
const proxy = createServer(async (req, res) => {
  try {
    if (!connected) {
      res.writeHead(503, { 'content-type': 'application/json' }).end('{}');
      disconnectedCalls++;
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const upstream = await fetch(`http://${apiHost}:4000${req.url}`, {
      method: req.method,
      headers: { authorization: req.headers.authorization, 'content-type': 'application/json' },
      ...(bytes.length ? { body: bytes } : {}),
      signal: AbortSignal.timeout(5_000),
    });
    const response = await upstream.text();
    if (upstream.ok && req.url === `${base}/sync-offline`) {
      const result = JSON.parse(response);
      if (!lostReplay && result.syncedCount > 0) {
        lostReplay = true;
        res.destroy();
        return;
      }
      duplicateCount += result.duplicateCount;
    }
    if (upstream.ok && req.url === `${base}/health` && JSON.parse(bytes).meta?.lastOutageMs !== undefined) {
      recovered = true;
    }
    res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(response);
  } catch {
    res.writeHead(502, { 'content-type': 'application/json' }).end('{}');
  }
});
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const cloudUrl = `http://127.0.0.1:${proxy.address().port}`;
writeFileSync(edgeConfig, JSON.stringify({
  cloud: { baseUrl: cloudUrl, requestTimeoutSec: 2 },
  stateDir: dir,
  offline: {
    deviceId, deviceTokenEnv: 'DEVICE_TOKEN', localSecretEnv: 'EDGE_LOCAL_SECRET',
    listenPort: 9101, actuatorPort: 9102, outageSeconds: 1, maxCacheAgeHours: 24,
    accessPoints: [{ id: entry, direction: 'ENTRY' }, { id: exit1, direction: 'EXIT' },
      { id: exit2, direction: 'EXIT', mode: 'FAIL_SECURE' }],
  },
}));
const env = {
  ...process.env, NODE_ENV: 'development', EDGE_CONFIG: edgeConfig, EDGE_LOCAL_SECRET: localSecret,
  DEVICE_TOKEN: deviceToken, CREDENTIAL_HMAC_KEY: credentialKey, ACCESS_POINT_ID: entry, API_URL: cloudUrl,
  EDGE_SIM_CONNECTOR_PORT: '9101', EDGE_SIM_ACTUATOR_PORT: '9102', MQTT_URL: 'mqtt://edge-mqtt:1883',
};
let output = '';
const start = (app) => {
  const child = spawn(`/app/apps/${app}/node_modules/.bin/tsx`, [`/app/apps/${app}/src/index.ts`],
    { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
  return child;
};
const until = async (condition, msg) => {
  const deadline = Date.now() + 35_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`timed out: ${msg}\n${output}`);
    await delay(50);
  }
};
const sim = start('device-simulator');
let edge;
try {
  await until(() => output.includes('Commands:'), 'simulator listening');
  edge = start('edge-connector');
  await until(() => existsSync(join(dir, 'offline.snapshot')), 'initial snapshot');
  const rejectedReset = await fetch('http://127.0.0.1:9101/reset', { method: 'POST' });
  assert.equal(rejectedReset.status, 401);
  connected = false;
  await until(() => disconnectedCalls > 0, 'cloud outage');
  await delay(1_000);
  const command = async (line, expected) => {
    const offset = output.length;
    sim.stdin.write(`${line}\n`);
    await until(() => output.slice(offset).includes(expected), expected);
  };
  await command('pin 112233', 'AUTHORIZED · OFFLINE_VISITOR');
  await command('pin 112233', 'DENIED · OFFLINE_USE_LIMIT');
  await delay(Math.max(0, Number(expiry) - Date.now() + 300));
  await command('pin 223344', 'DENIED · OFFLINE_EXPIRED');
  await command(`egress ${exit1}`, `${exit1} OPEN`);
  await command('emergency', 'emergency hold asserted');
  for (const id of [exit1, exit2]) assert(output.includes(`${id} HOLD_OPEN`));
  const forbidden = await fetch('http://127.0.0.1:9101/reset', { method: 'POST' });
  assert.equal(forbidden.status, 401);
  await command('state', `"held":["${exit1}","${exit2}"]`);
  await command('reset', `${exit2} RELEASE_HOLD`);
  connected = true;
  await until(() => recovered && duplicateCount === 8, 'replayed eight decisions idempotently after losing the first receipt');
  console.log('Demo passed: visitor allow, reuse and expiry deny, fail-safe exit, hold and reset of both exits, eight replay duplicates acknowledged.');
} finally {
  edge?.kill('SIGTERM');
  sim.kill('SIGINT');
  proxy.closeAllConnections();
  proxy.close();
}
