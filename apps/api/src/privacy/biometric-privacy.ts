import { Prisma } from '@prisma/client';
import { AppException } from '../common/app.exception';

export async function lockBiometricSociety(tx: Prisma.TransactionClient, societyId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('biometric-identity'), hashtext(${societyId}))`;
}

export async function activeBiometricMembership(tx: Prisma.TransactionClient, societyId: string, userId: string) {
  return Boolean(await tx.user.findFirst({
    where: { id: userId, memberships: { some: { societyId, status: 'ACTIVE' } },
      flatMemberships: { some: { endedAt: null, flat: { building: { societyId } } } } },
    select: { id: true },
  }));
}

export async function requireBiometricConsent(tx: Prisma.TransactionClient, societyId: string, userId: string) {
  const consent = await tx.biometricConsent.findUnique({ where: { societyId_userId: { societyId, userId } } });
  if (!consent || consent.withdrawnAt) {
    throw AppException.unprocessable('BIOMETRIC_CONSENT_REQUIRED', 'The resident must grant biometric consent first');
  }
  return consent;
}

/**
 * Caller holds the society lock. Keep a terminal ID reservation without a user link.
 * Returns whether the user had a device identity to remove.
 */
export async function removeBiometrics(tx: Prisma.TransactionClient, societyId: string, userId: string, now: Date): Promise<boolean> {
  const where = { societyId, userId };
  const identity = await tx.biometricIdentity.findUnique({ where: { societyId_userId: where } });
  await tx.biometricTemplate.deleteMany({ where });
  await tx.biometricConsent.updateMany({ where: { ...where, withdrawnAt: null }, data: { withdrawnAt: now } });
  if (!identity) return false;

  const { deviceUserId } = identity;
  await tx.retiredBiometricIdentity.createMany({ data: [{ societyId, deviceUserId }], skipDuplicates: true });
  await tx.deviceSyncCommand.deleteMany({
    where: { device: { societyId }, payload: { path: ['deviceUserId'], equals: deviceUserId } },
  });
  const devices = await tx.device.findMany({
    where: { societyId, protocol: { not: 'NATIVE' }, status: { not: 'REVOKED' } },
    select: { id: true },
  });
  if (devices.length) {
    await tx.deviceSyncCommand.createMany({
      data: devices.map(({ id }) => ({ deviceId: id, kind: 'DELETE_USER', payload: { deviceUserId } })),
    });
  }
  await tx.biometricIdentity.delete({ where: { id: identity.id } });
  return true;
}
