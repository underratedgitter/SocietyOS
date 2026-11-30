import { isIP } from 'node:net';

export interface ModbusEndpoint {
  host: string;
  port: number;
  unitId: number;
}

export interface ContactConfig extends ModbusEndpoint {
  address: number;
  activeHigh: boolean;
  debounceMs: number;
}

export interface FireInputConfig extends ContactConfig {
  failSafeOnLoss: boolean;
}

export type RelayConfig = { pulseMs: number; maxEnergizedMs: number } & (
  | ({ type: 'MODBUS_TCP'; coil: number } & ModbusEndpoint)
  | { type: 'HTTP'; url: string }
);

type Invalid = (field: string) => never;

function record(value: unknown, invalid: Invalid): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid('');
  return value as Record<string, unknown>;
}

function integer(value: unknown, min: number, max: number, field: string, invalid: Invalid): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) return invalid(field);
  return value;
}

export function flag(value: unknown, fallback: boolean, field: string, invalid: Invalid): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') return invalid(field);
  return value;
}

function endpoint(raw: Record<string, unknown>, invalid: Invalid): ModbusEndpoint {
  const { host } = raw;
  const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
  if (typeof host !== 'string' || host.length > 253 || (!isIP(host) && !host.split('.').every((label) => dnsLabel.test(label)))) {
    return invalid('host');
  }
  const unitId = raw.unitId === 255 ? 255 : integer(raw.unitId, 1, 247, 'unitId', invalid);
  return { host: host.toLowerCase(), port: integer(raw.port === undefined ? 502 : raw.port, 1, 65535, 'port', invalid), unitId };
}

export function parseContact(value: unknown, invalid: Invalid): ContactConfig {
  const raw = record(value, invalid);
  return {
    ...endpoint(raw, invalid),
    address: integer(raw.address, 0, 65535, 'address', invalid),
    activeHigh: flag(raw.activeHigh, true, 'activeHigh', invalid),
    debounceMs: integer(raw.debounceMs === undefined ? 150 : raw.debounceMs, 0, 5000, 'debounceMs', invalid),
  };
}

export function parseFireInput(value: unknown, invalid: Invalid): FireInputConfig {
  return { ...parseContact(value, invalid), failSafeOnLoss: flag(record(value, invalid).failSafeOnLoss, true, 'failSafeOnLoss', invalid) };
}

export function parseRelay(value: unknown, invalid: Invalid): RelayConfig {
  const raw = record(value, invalid);
  const pulseMs = integer(raw.pulseMs, 25, 60_000, 'pulseMs', invalid);
  const maxEnergizedMs = integer(raw.maxEnergizedMs === undefined ? 60_000 : raw.maxEnergizedMs, Math.max(pulseMs, 500), 3_600_000, 'maxEnergizedMs', invalid);
  if (raw.type === 'MODBUS_TCP') {
    return { type: raw.type, pulseMs, maxEnergizedMs, ...endpoint(raw, invalid), coil: integer(raw.coil, 0, 65535, 'coil', invalid) };
  }
  if (raw.type !== 'HTTP') return invalid('type');
  const url = typeof raw.url === 'string' ? URL.parse(raw.url) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) return invalid('url');
  return { type: raw.type, pulseMs, maxEnergizedMs, url: url.href };
}
