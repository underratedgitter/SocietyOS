import { PrismaService } from './prisma.service';
import { MembershipRole } from '@prisma/client';
import { getRlsSocietyId, runWithRlsBypass, setRequestSocietyId } from './rls-context';

export type TenantOwnedRow = 'flat' | 'building' | 'device' | 'gateCommand';

/**
 * The caller's active memberships, for user-wide listings run under
 * runWithMemberSocieties. Like session validation (AUTH_SESSION), it reads only the
 * caller's own membership rows.
 */
export function activeMemberships(
  prisma: PrismaService,
  userId: string,
): Promise<{ societyId: string; role: MembershipRole }[]> {
  return runWithRlsBypass('MEMBER_SOCIETIES', () =>
    prisma.societyMembership.findMany({
      where: { userId, status: 'ACTIVE' },
      select: { societyId: true, role: true },
    }),
  );
}

/**
 * Returns the society that owns a row addressed only by its id (`/flats/:flatId`,
 * `/devices/:deviceId`, ...). This is the TENANT_RESOLVE bypass: it reads nothing but
 * the owning society id, and callers then load the row itself under tenant context.
 */
export function ownerSocietyId(prisma: PrismaService, row: TenantOwnedRow, id: string): Promise<string | null> {
  return runWithRlsBypass('TENANT_RESOLVE', async () => {
    switch (row) {
      case 'flat':
        return (await prisma.flat.findUnique({ where: { id }, select: { building: { select: { societyId: true } } } }))
          ?.building.societyId ?? null;
      case 'building':
        return (await prisma.building.findUnique({ where: { id }, select: { societyId: true } }))?.societyId ?? null;
      case 'device':
        return (await prisma.device.findUnique({ where: { id }, select: { societyId: true } }))?.societyId ?? null;
      case 'gateCommand':
        return (await prisma.gateCommand.findUnique({ where: { id }, select: { device: { select: { societyId: true } } } }))
          ?.device.societyId ?? null;
    }
  });
}

/**
 * Scopes the current request to the society that owns the row, unless the request
 * already has a society: then a row of any other society simply stays invisible.
 */
export async function scopeRequestToOwner(prisma: PrismaService, row: TenantOwnedRow, id: string): Promise<void> {
  if (getRlsSocietyId()) return;
  const societyId = await ownerSocietyId(prisma, row, id);
  if (societyId) setRequestSocietyId(societyId);
}
