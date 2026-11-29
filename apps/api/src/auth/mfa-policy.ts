import { MembershipRole } from '@prisma/client';

export function requiresMfa(
  user: { isPlatformAdmin: boolean; mfaEnrollmentId: string | null },
  memberships: { role: MembershipRole }[],
): boolean {
  return user.isPlatformAdmin || !!user.mfaEnrollmentId || memberships.some(
    ({ role }) => role === 'SOCIETY_ADMIN' || role === 'PLATFORM_ADMIN',
  );
}

export function verifiedEnrollment(
  user: { mfaEnrollmentId: string | null },
  session: { mfaEnrollmentId: string | null },
): string | null {
  return session.mfaEnrollmentId && session.mfaEnrollmentId === user.mfaEnrollmentId
    ? session.mfaEnrollmentId
    : null;
}
