import { ConfigError } from '../types';

export const MAX_POINTS = 128;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const DIGEST = /^[0-9a-f]{64}$/;

export interface LocalPoint {
  id: string;
  direction: 'ENTRY' | 'EXIT';
  mode: 'FAIL_SAFE' | 'FAIL_SECURE';
  emergencyHashes: string[];
}

export interface OfflineConfig {
  deviceId: string;
  deviceToken: string;
  localSecret: string;
  listenPort: number;
  actuatorPort: number;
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
    ids.add(id);
    return { id, direction, mode, emergencyHashes: hashes };
  });
  const deviceToken = secret('deviceTokenEnv');
  const localSecret = secret('localSecretEnv');
  const listenPort = port('listenPort');
  const actuatorPort = port('actuatorPort');
  if (localSecret === deviceToken || listenPort === actuatorPort) return invalid('local secret and ports must be distinct');
  const outageSeconds = number('outageSeconds', 30, 86_400);
  if (!Number.isInteger(outageSeconds)) return invalid('outageSeconds');
  return {
    deviceId, deviceToken, localSecret, listenPort, actuatorPort, points,
    outageMs: outageSeconds * 1000,
    maxCacheAgeMs: number('maxCacheAgeHours', 24, 8760) * 3_600_000,
  };
}
