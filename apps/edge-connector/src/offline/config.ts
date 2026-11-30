import { ConfigError } from '../types';
import { ContactConfig, FireInputConfig, RelayConfig, flag, parseContact, parseFireInput, parseRelay } from './hardware/config';

export const MAX_POINTS = 128;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const DIGEST = /^[0-9a-f]{64}$/;

export interface LocalPoint {
  id: string;
  direction: 'ENTRY' | 'EXIT';
  mode: 'FAIL_SAFE' | 'FAIL_SECURE';
  emergencyHashes: string[];
  releaseOnFireAlarm?: boolean;
  relay?: RelayConfig;
  requestToExit?: ContactConfig;
  obstructionInput?: ContactConfig;
}

export interface OfflineConfig {
  deviceId: string;
  deviceToken: string;
  localSecret: string;
  listenPort: number;
  actuatorPort?: number;
  fireInput?: FireInputConfig;
  outageMs: number;
  maxCacheAgeMs: number;
  points: LocalPoint[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseOfflineConfig(raw: unknown, env: NodeJS.ProcessEnv): OfflineConfig {
  const invalid = (key: string): never => { throw new ConfigError(`Invalid offline configuration: ${key}`); };
  if (!isRecord(raw)) return invalid('must be an object');
  const number = (key: string, fallback: number | undefined, max: number): number => {
    const value = raw[key] === undefined ? fallback : raw[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > max) return invalid(key);
    return value;
  };
  const port = (key: string): number => {
    const value = number(key, undefined, 65535);
    return Number.isInteger(value) ? value : invalid(key);
  };
  const secret = (key: string): string => {
    const name = raw[key];
    const value = typeof name === 'string' ? env[name] : undefined;
    return value && value.length >= 32 && /^[!-~]+$/.test(value) ? value : invalid(key);
  };
  const { deviceId, accessPoints } = raw;
  if (typeof deviceId !== 'string' || !UUID.test(deviceId)) return invalid('deviceId');
  if (!Array.isArray(accessPoints) || accessPoints.length === 0 || accessPoints.length > MAX_POINTS) {
    return invalid('accessPoints');
  }
  const ids = new Set<string>();
  const relays = new Set<string>();
  const at = (key: string) => (field: string): never => invalid(field ? `${key}.${field}` : key);
  const fireInput = raw.fireInput === undefined ? undefined : parseFireInput(raw.fireInput, at('fireInput'));
  const points = accessPoints.map((point: unknown, i): LocalPoint => {
    const key = `accessPoints[${i}]`;
    if (!isRecord(point)) return invalid(key);
    const { id, direction } = point;
    if (typeof id !== 'string' || !UUID.test(id) || ids.has(id)) return invalid(`${key}.id`);
    if (direction !== 'ENTRY' && direction !== 'EXIT') return invalid(`${key}.direction`);
    const mode = point.mode ?? (direction === 'EXIT' ? 'FAIL_SAFE' : 'FAIL_SECURE');
    if (mode !== 'FAIL_SECURE' && !(mode === 'FAIL_SAFE' && direction === 'EXIT')) return invalid(`${key}.mode`);
    const hashes = point.emergencyHashes ?? [];
    if (!Array.isArray(hashes) || hashes.length > 32 || !hashes.every((h: unknown): h is string =>
      typeof h === 'string' && DIGEST.test(h))) {
      return invalid(`${key}.emergencyHashes`);
    }
    const releaseOnFireAlarm = flag(point.releaseOnFireAlarm, false, `${key}.releaseOnFireAlarm`, invalid);
    if (releaseOnFireAlarm && direction !== 'ENTRY') return invalid(`${key}.releaseOnFireAlarm`);
    if (releaseOnFireAlarm && !fireInput) return invalid(`${key}.releaseOnFireAlarm requires offline.fireInput`);
    const relay = point.relay === undefined ? undefined : parseRelay(point.relay, at(`${key}.relay`));
    if (relay) {
      const address = relay.type === 'HTTP' ? relay.url : JSON.stringify([relay.host, relay.port, relay.unitId, relay.coil]);
      if (relays.has(address)) return invalid(`${key}.relay must have a distinct output`);
      relays.add(address);
    }
    if (point.requestToExit !== undefined && direction !== 'EXIT') return invalid(`${key}.requestToExit`);
    if (point.requestToExit !== undefined && mode !== 'FAIL_SAFE') return invalid(`${key}.requestToExit requires a FAIL_SAFE exit`);
    if (point.obstructionInput !== undefined && !relay) return invalid(`${key}.obstructionInput requires a hardware relay`);
    const requestToExit = point.requestToExit === undefined ? undefined : parseContact(point.requestToExit, at(`${key}.requestToExit`));
    const obstructionInput = point.obstructionInput === undefined ? undefined : parseContact(point.obstructionInput, at(`${key}.obstructionInput`));
    ids.add(id);
    return { id, direction, mode, emergencyHashes: hashes, releaseOnFireAlarm, relay, requestToExit, obstructionInput };
  });
  const deviceToken = secret('deviceTokenEnv');
  const localSecret = secret('localSecretEnv');
  const listenPort = port('listenPort');
  const actuatorPort = raw.actuatorPort === undefined && points.every((point) => point.relay) ? undefined : port('actuatorPort');
  if (localSecret === deviceToken || listenPort === actuatorPort) return invalid('local secret and ports must be distinct');
  const outageSeconds = number('outageSeconds', 30, 86_400);
  if (!Number.isInteger(outageSeconds)) return invalid('outageSeconds');
  return {
    deviceId, deviceToken, localSecret, listenPort, actuatorPort, points, fireInput,
    outageMs: outageSeconds * 1000,
    maxCacheAgeMs: number('maxCacheAgeHours', 24, 8760) * 3_600_000,
  };
}
