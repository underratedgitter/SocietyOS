import { createHmac } from 'node:crypto';
import * as jwt from 'jsonwebtoken';
import { AppException } from '../common/app.exception';
import { getEnv } from '../config';

const CHALLENGE_TTL_SECONDS = 300;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface MfaChallengeClaims {
  userId: string;
  revision: number;
  passwordBinding: string;
  pendingSecret?: string;
  oidcIdentityId?: string;
}

export type MfaChallengeResponse = {
  mfaRequired: true;
  challenge: string;
} & ({ mode: 'verify' } | { mode: 'enroll'; manualKey: string; otpauthUri: string });

export function mfaPasswordBinding(passwordHash: string): string {
  return createHmac('sha256', getEnv().jwtAccessSecret).update('mfa-password:').update(passwordHash).digest('hex');
}

export function signMfaChallenge(claims: MfaChallengeClaims): string {
  const env = getEnv();
  const { userId, ...payload } = claims;
  return jwt.sign({ ...payload, typ: 'mfa' }, env.jwtAccessSecret, {
    algorithm: 'HS256',
    audience: env.jwtAudience,
    issuer: env.jwtIssuer,
    subject: userId,
    expiresIn: CHALLENGE_TTL_SECONDS,
  });
}

export function readMfaChallenge(token: string): MfaChallengeClaims {
  const env = getEnv();
  try {
    const payload = jwt.verify(token, env.jwtAccessSecret, {
      algorithms: ['HS256'],
      audience: env.jwtAudience,
      issuer: env.jwtIssuer,
    });
    if (
      typeof payload !== 'string' &&
      payload.typ === 'mfa' &&
      typeof payload.exp === 'number' &&
      typeof payload.sub === 'string' && UUID_RE.test(payload.sub) &&
      typeof payload.revision === 'number' && Number.isSafeInteger(payload.revision) &&
      typeof payload.passwordBinding === 'string' &&
      (payload.pendingSecret === undefined || typeof payload.pendingSecret === 'string') &&
      (payload.oidcIdentityId === undefined ||
        (typeof payload.oidcIdentityId === 'string' && UUID_RE.test(payload.oidcIdentityId)))
    ) {
      return {
        userId: payload.sub,
        revision: payload.revision,
        passwordBinding: payload.passwordBinding,
        pendingSecret: payload.pendingSecret,
        ...(payload.oidcIdentityId ? { oidcIdentityId: payload.oidcIdentityId } : {}),
      };
    }
  } catch {
    // Expired and invalid signatures use the same error as invalid claims.
  }
  throw AppException.unauthorized('INVALID_MFA_CHALLENGE', 'Sign in again to get a new verification challenge');
}
