import { Prisma } from '@prisma/client';
import { AppException } from '../common/app.exception';
import { PrismaService } from '../common/prisma.service';
import {
  IdempotencyService, lockIdempotencyKey, readIdempotent, writeIdempotent,
} from '../visitors/idempotency.service';

export interface CommunityCreateKey {
  key: string;
  endpoint: string;
  fingerprint: string;
}

export function communityCreateKey(
  idempotency: IdempotencyService,
  endpoint: string,
  scope: { userId: string; societyId: string },
  dto: unknown,
  header?: string,
): CommunityCreateKey | undefined {
  if (header === undefined) return;
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(header)) {
    throw AppException.badRequest('INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be 8-128 URL-safe characters');
  }
  return { key: `community:${scope.societyId}:${scope.userId}:${header}`, endpoint, fingerprint: idempotency.fingerprint(dto) };
}

export function createOnce<T extends Prisma.InputJsonObject>(
  prisma: PrismaService,
  idempotency: CommunityCreateKey | undefined,
  create: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    if (!idempotency) return create(tx);
    const { key, endpoint, fingerprint } = idempotency;
    await lockIdempotencyKey(tx, key);
    const cached = await readIdempotent<T>(tx, key, endpoint, fingerprint);
    if (cached) return cached;
    const result = await create(tx);
    await writeIdempotent(tx, key, endpoint, fingerprint, result, 24);
    return result;
  });
}
