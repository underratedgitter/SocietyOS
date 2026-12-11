import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { getEnv } from '../config';
import { randomToken, sha256 } from '../common/crypto.util';

export const PASSWORD_SET_TTL_MS = 48 * 3600 * 1000;
/** A resend inside this window is refused, so an administrator cannot flood a resident's inbox. */
export const PASSWORD_SET_RESEND_COOLDOWN_MS = 5 * 60 * 1000;
export const PASSWORD_SET_TEMPLATE = 'RESIDENT_PASSWORD_INVITE';

const TOKEN_FORMAT = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;

/** Splits "<tokenId>.<secret>"; null for anything else, so malformed input never reaches the database. */
export function parsePasswordSetToken(token: string): { id: string; secret: string } | null {
  const match = TOKEN_FORMAT.exec(token);
  return match ? { id: match[1], secret: match[2] } : null;
}

/**
 * Issues a password-set invite inside the caller's transaction and queues it on the notification
 * outbox: email, plus SMS when the resident has a phone. Only a SHA-256 digest of the secret is
 * stored. The link carries the token in the URL fragment, which browsers never send to a server,
 * so it stays out of access logs. Earlier unused invites for the user stop working.
 */
export async function issuePasswordSetInvite(
  tx: Prisma.TransactionClient,
  input: { societyId: string; user: { id: string; name: string; phone: string | null } },
): Promise<void> {
  const now = new Date();
  const id = randomUUID();
  const secret = randomToken(32);
  const expiresAt = new Date(now.getTime() + PASSWORD_SET_TTL_MS);
  await tx.passwordSetToken.updateMany({ where: { userId: input.user.id, usedAt: null }, data: { usedAt: now } });
  await tx.passwordSetToken.create({ data: { id, userId: input.user.id, tokenHash: sha256(secret), expiresAt } });

  const payload = {
    name: input.user.name,
    setPasswordUrl: `${getEnv().webUrl}/set-password#token=${encodeURIComponent(`${id}.${secret}`)}`,
    expiresAt: expiresAt.toISOString(),
  };
  const channels = input.user.phone ? (['EMAIL', 'SMS'] as const) : (['EMAIL'] as const);
  await tx.notification.createMany({
    data: channels.map((channel) => ({
      societyId: input.societyId,
      userId: input.user.id,
      channel,
      template: PASSWORD_SET_TEMPLATE,
      payload,
      nextAttemptAt: now,
    })),
  });
}
