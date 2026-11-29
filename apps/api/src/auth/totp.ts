import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function generateTotpSecret(): string {
  const bytes = randomBytes(20);
  let output = '';
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32[(value >>> bits) & 31];
    }
  }
  return output;
}

function decodeSecret(secret: string): Buffer {
  const bytes: number[] = [];
  let value = 0;
  let bits = 0;
  for (const char of secret) {
    const digit = BASE32.indexOf(char);
    if (digit === -1) throw new Error('Invalid base32 authenticator key');
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 255);
    }
  }
  return Buffer.from(bytes);
}

export function totpAtStep(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', decodeSecret(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

export function matchTotpStep(secret: string, code: string, now: number, lastStep: number | null): number | null {
  if (!/^[0-9]{6}$/.test(code)) return null;
  const provided = Buffer.from(code);
  const step = Math.floor(now / 30_000);
  let matched: number | null = null;
  for (const candidate of [step - 1, step, step + 1]) {
    if (candidate < 0) continue;
    const equal = timingSafeEqual(provided, Buffer.from(totpAtStep(secret, candidate)));
    if (equal) matched = candidate;
  }
  return matched !== null && matched > (lastStep ?? -1) ? matched : null;
}
