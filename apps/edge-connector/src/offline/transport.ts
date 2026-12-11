import { timingSafeEqual } from 'node:crypto';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { HttpClient } from '../http';
import { Logger } from '../log';
import { ActuatorRefused, Actuator, OfflineCloud, OfflineController, SnapshotRejected } from './controller';
import { isRecord, OfflineConfig, UUID } from './config';
import { parseSnapshot } from './snapshot';

export function offlineCloud(http: HttpClient, baseUrl: string, config: OfflineConfig): OfflineCloud {
  const url = `${baseUrl}/api/v1/device-api`;
  const headers = { authorization: `Bearer ${config.deviceToken}` };
  return {
    async snapshot() {
      const res = await http.request({ method: 'GET', url: `${url}/edge-sync`, headers });
      if (res.status === 401 || res.status === 403 || res.status === 422) {
        throw new SnapshotRejected(`cloud rejected offline snapshot request with HTTP ${res.status}`);
      }
      if (res.status !== 200) throw new Error(`edge-sync failed with HTTP ${res.status}`);
      try {
        const snapshot = parseSnapshot(res.json, config.deviceId);
        if (!isRecord(res.json) || (res.json.mqttConnected !== undefined && typeof res.json.mqttConnected !== 'boolean')) {
          throw new Error('invalid MQTT readiness');
        }
        return { ...snapshot, mqttConnected: res.json.mqttConnected ?? true };
      } catch {
        throw new SnapshotRejected('cloud returned an invalid offline snapshot');
      }
    },
    async replay(events) {
      const res = await http.request({ method: 'POST', url: `${url}/sync-offline`, headers, body: { events } });
      const body = res.json;
      if ((res.status !== 200 && res.status !== 201) || !isRecord(body) || body.ok !== true) {
        throw new Error(`sync-offline failed with HTTP ${res.status}`);
      }
      const { syncedCount, duplicateCount, rejectedSequences } = body;
      if (typeof syncedCount !== 'number' || !Number.isSafeInteger(syncedCount) || syncedCount < 0 ||
          typeof duplicateCount !== 'number' || !Number.isSafeInteger(duplicateCount) || duplicateCount < 0 ||
          !Array.isArray(rejectedSequences) || !rejectedSequences.every((id: unknown): id is number =>
            typeof id === 'number' && Number.isSafeInteger(id))) {
        throw new Error('invalid sync-offline response');
      }
      return { syncedCount, duplicateCount, rejectedSequences };
    },
    async health(meta) {
      const res = await http.request({ method: 'POST', url: `${url}/health`, headers, body: { online: true, meta } });
      if (res.status !== 200 && res.status !== 201) throw new Error(`edge health failed with HTTP ${res.status}`);
    },
  };
}

export function loopbackActuator(http: HttpClient, config: OfflineConfig): Actuator {
  return async (id, command) => {
    if (config.actuatorPort === undefined) throw new Error('loopback actuator not configured');
    let res;
    try {
      res = await http.request({
        method: 'POST',
        url: `http://127.0.0.1:${config.actuatorPort}/actuate`,
        headers: { authorization: `Bearer ${config.localSecret}` },
        body: { accessPointId: id, command },
      });
    } catch (error) {
      // Only a refused connection proves the actuator never saw the command; a timeout does not.
      const code = error instanceof Error && isRecord(error.cause) ? error.cause.code : undefined;
      if (code === 'ECONNREFUSED') throw new ActuatorRefused('actuator connection refused', { cause: error });
      throw error;
    }
    if (res.status < 200 || res.status >= 300) throw new ActuatorRefused(`actuator refused with HTTP ${res.status}`);
    if (res.status !== 204) throw new Error('actuator did not acknowledge');
  };
}

function reply(res: ServerResponse, status: number, body?: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

async function readInput(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 2048) throw new Error('local request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

export async function startLocalInput(config: OfflineConfig, controller: OfflineController, log: Logger): Promise<() => Promise<void>> {
  const token = Buffer.from(`Bearer ${config.localSecret}`);
  const server = createServer({ requestTimeout: 5_000, connectionsCheckingInterval: 1_000 }, (req, res) => {
    const authorization = Buffer.from(req.headers.authorization ?? '');
    if (authorization.length !== token.length || !timingSafeEqual(token, authorization)) {
      reply(res, 401);
      return;
    }
    if (req.method !== 'POST') {
      reply(res, 405);
      return;
    }
    const handle = async () => {
      if (req.url === '/emergency' || req.url === '/reset') {
        await controller.emergency(req.url === '/emergency');
        reply(res, 204);
      } else if (req.url === '/verify') {
        const input = await readInput(req).catch(() => null);
        if (!isRecord(input) || typeof input.accessPointId !== 'string' || !UUID.test(input.accessPointId) ||
            (input.kind !== undefined && input.kind !== 'PIN' && input.kind !== 'QR' && input.kind !== 'BIOMETRIC') ||
            (input.credentialHash !== undefined && typeof input.credentialHash !== 'string')) {
          reply(res, 400);
          return;
        }
        reply(res, 200, await controller.verify(input.accessPointId, input.kind, input.credentialHash));
      } else {
        reply(res, 404);
      }
    };
    void handle().catch(() => reply(res, 503));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.listenPort, '127.0.0.1', () => {
      server.removeListener('error', reject);
      server.on('error', () => log.error('offline listener failed'));
      resolve();
    });
  });
  return () => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}
