import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DIGEST, isRecord, MAX_POINTS, UUID } from './config';

export type CredentialKind = 'PIN' | 'QR' | 'BIOMETRIC';

interface Credential {
  credentialHash: string;
  validFrom: number;
  validUntil: number;
  maxUses: number;
  usedCount: number;
}

type CachedCredential = Credential & (
  { kind: 'BIOMETRIC'; residentId: string } |
  { kind: 'PIN' | 'QR'; passId: string; accessPointIds: string[] }
);

export interface Snapshot {
  deviceId: string;
  serverTime: string;
  accessPoints: { id: string; type: string }[];
  credentials: CachedCredential[];
}

const MAX_BYTES = 8 * 1024 * 1024;

export function validCredentialHash(kind: CredentialKind, value: unknown): value is string {
  return typeof value === 'string' && (kind === 'BIOMETRIC' ? /^[A-Za-z0-9+/_=.-]{1,256}$/.test(value) : DIGEST.test(value));
}

export function parseSnapshot(value: unknown, deviceId: string): Snapshot {
  const bad = (): never => { throw new Error('invalid or oversized offline snapshot'); };
  if (!isRecord(value) || value.deviceId !== deviceId || typeof value.serverTime !== 'string' ||
      !Number.isFinite(Date.parse(value.serverTime)) || !Array.isArray(value.accessPoints) ||
      value.accessPoints.length > MAX_POINTS || !Array.isArray(value.credentials) ||
      value.credentials.length > 10_000) return bad();
  const accessPoints = value.accessPoints.map((p: unknown) => {
    if (!isRecord(p) || typeof p.id !== 'string' || !UUID.test(p.id) ||
        (p.type !== 'BOOM_BARRIER' && p.type !== 'SLIDING_GATE' && p.type !== 'DOOR_LOCK')) return bad();
    return { id: p.id, type: p.type };
  });
  const ids = new Set(accessPoints.map(({ id }) => id));
  if (accessPoints.length !== ids.size) return bad();
  const credentials = value.credentials.map((c: unknown): CachedCredential => {
    if (!isRecord(c)) return bad();
    const { kind, credentialHash, validFrom, validUntil, maxUses, usedCount } = c;
    if ((kind !== 'PIN' && kind !== 'QR' && kind !== 'BIOMETRIC') || !validCredentialHash(kind, credentialHash) ||
        typeof validFrom !== 'number' || typeof validUntil !== 'number' ||
        !Number.isSafeInteger(validFrom) || !Number.isSafeInteger(validUntil) || validFrom > validUntil ||
        typeof maxUses !== 'number' || typeof usedCount !== 'number' || !Number.isSafeInteger(maxUses) ||
        !Number.isSafeInteger(usedCount) || maxUses < 1 || usedCount < 0 || usedCount >= maxUses) return bad();
    const fields = { credentialHash, validFrom, validUntil, maxUses, usedCount };
    if (kind === 'BIOMETRIC') {
      return typeof c.residentId === 'string' && UUID.test(c.residentId) ? { ...fields, kind, residentId: c.residentId } : bad();
    }
    if (typeof c.passId !== 'string' || !UUID.test(c.passId) || !Array.isArray(c.accessPointIds) ||
        c.accessPointIds.length > MAX_POINTS || !c.accessPointIds.every((id: unknown): id is string =>
          typeof id === 'string' && ids.has(id))) return bad();
    return { ...fields, kind, passId: c.passId, accessPointIds: c.accessPointIds };
  });
  return { deviceId, serverTime: value.serverTime, accessPoints, credentials };
}

export class SnapshotStore {
  private readonly key: Buffer;

  constructor(private readonly file: string, token: string, private readonly deviceId: string) {
    this.key = Buffer.from(hkdfSync('sha256', token, deviceId, 'societyos/offline-snapshot/v1', 32));
  }

  load(): Snapshot | null {
    try {
      const size = statSync(this.file).size;
      if (size < 28 || size > MAX_BYTES) throw new Error('invalid offline snapshot size');
      const data = readFileSync(this.file);
      const cipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, 12));
      cipher.setAuthTag(data.subarray(12, 28));
      const plaintext = Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]);
      return parseSnapshot(JSON.parse(plaintext.toString('utf8')) as unknown, this.deviceId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  save(snapshot: Snapshot | null): void {
    const dir = dirname(this.file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // An authenticated empty record durably disables an invalid or revoked snapshot.
    const contents = snapshot ?? { deviceId: this.deviceId, serverTime: new Date(0).toISOString(), accessPoints: [], credentials: [] };
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(contents)), cipher.final()]);
    const data = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
    if (data.length > MAX_BYTES) throw new Error('offline snapshot exceeds size limit');
    const temp = `${this.file}.${randomBytes(12).toString('hex')}.tmp`;
    try {
      const fd = openSync(temp, 'wx', 0o600);
      try {
        writeFileSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, this.file);
      if (process.platform !== 'win32') {
        const parent = openSync(dir, 'r');
        try {
          fsyncSync(parent);
        } finally {
          closeSync(parent);
        }
      }
    } finally {
      try { unlinkSync(temp); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
}
