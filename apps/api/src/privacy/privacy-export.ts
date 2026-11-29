import { Prisma } from '@prisma/client';

export async function exportPersonalData(tx: Prisma.TransactionClient, userId: string, societyId?: string) {
  const subject = await tx.user.findUniqueOrThrow({
    where: { id: userId },
    select: { id: true, name: true, email: true, phone: true, createdAt: true, updatedAt: true,
      ...(!societyId ? { isPlatformAdmin: true } : {}) },
  });
  const [
    memberships, flats, passes, visitorApprovals, notifications, ballots, noticeAcknowledgements,
    biometricConsents, biometricTemplates, biometricIdentities, auditEvents, accessEvents, announcements,
    tickets, bookings, invoices, expenses, sessions, pushDevices, erasureRequests, linkedIdentities,
  ] = await Promise.all([
    tx.societyMembership.findMany({
      where: { userId, societyId },
      select: { societyId: true, society: { select: { name: true } }, role: true, status: true, createdAt: true },
    }),
    tx.residentFlatMembership.findMany({
      where: { userId, flat: { building: { societyId } } },
      select: { flatId: true, relationship: true, endedAt: true, createdAt: true,
        flat: { select: { flatNumber: true, building: { select: { name: true, societyId: true } } } } },
    }),
    tx.visitorPass.findMany({
      where: { hostUserId: userId, societyId },
      select: { id: true, societyId: true, flatId: true, status: true, category: true, validFrom: true, validUntil: true,
        maxUses: true, usedCount: true, createdAt: true, revokedAt: true,
        visitor: { select: { id: true, category: true, createdAt: true } },
        uses: { select: { accessPointId: true, usedAt: true } },
        accessPoints: { select: { accessPointId: true } } },
    }),
    tx.visitorApproval.findMany({
      where: { decidedById: userId, pass: { societyId } },
      select: { passId: true, decision: true, createdAt: true },
    }),
    tx.notification.findMany({
      where: { userId, societyId },
      select: { id: true, societyId: true, channel: true, template: true, status: true, createdAt: true, sentAt: true },
    }),
    tx.pollVote.findMany({
      where: { userId, poll: { societyId } },
      select: { pollId: true, choices: true },
    }),
    tx.privacyAcknowledgement.findMany({ where: { userId, societyId }, select: { version: true, acceptedAt: true, societyId: true } }),
    tx.biometricConsent.findMany({ where: { userId, societyId }, select: {
      societyId: true, version: true, grantedAt: true, withdrawnAt: true,
    } }),
    tx.biometricTemplate.findMany({ where: { userId, societyId }, select: {
      societyId: true, type: true, algorithm: true, consentGivenAt: true, createdAt: true, updatedAt: true,
    } }),
    tx.biometricIdentity.findMany({ where: { userId, societyId }, select: {
      societyId: true, createdAt: true, revokedAt: true,
    } }),
    tx.auditLog.findMany({
      where: { actorUserId: userId, societyId },
      select: { id: true, societyId: true, actorRole: true, action: true, entityType: true, createdAt: true },
    }),
    tx.accessEvent.findMany({
      where: { societyId, OR: [
        { pass: { hostUserId: userId } },
        { meta: { path: ['userId'], equals: userId } },
        { meta: { path: ['actorUserId'], equals: userId } },
      ] },
      select: { id: true, societyId: true, accessPointId: true, decision: true, reasonCode: true, source: true, requestedAt: true },
    }),
    tx.announcement.findMany({ where: { authorId: userId, societyId }, select: {
      id: true, societyId: true, category: true, createdAt: true, updatedAt: true,
    } }),
    tx.maintenanceTicket.findMany({ where: { createdById: userId, societyId }, select: {
      id: true, societyId: true, flatId: true, category: true, priority: true, status: true, createdAt: true, updatedAt: true,
    } }),
    tx.amenityBooking.findMany({ where: { bookedById: userId, societyId }, select: {
      id: true, societyId: true, flatId: true, amenityName: true, slotStart: true, slotEnd: true,
      guestCount: true, status: true, createdAt: true,
    } }),
    tx.maintenanceInvoice.findMany({ where: { paidById: userId, societyId }, select: {
      id: true, societyId: true, flatId: true, amount: true, dueDate: true, status: true, paidAt: true,
    } }),
    tx.$queryRaw<{ id: string; societyId: string; amountMinor: number; expenseDate: Date }[]>`
      SELECT e.id, e.society_id AS "societyId", e.amount_minor AS "amountMinor", e.expense_date AS "expenseDate"
      FROM society_expenses e WHERE EXISTS (
        SELECT 1 FROM "AuditLog" a WHERE a."entityType" = 'SocietyExpense' AND a."entityId" = e.id::text
          AND a."actorUserId" = ${userId}::uuid AND a."societyId" = e.society_id
      ) AND (${societyId ?? null}::uuid IS NULL OR e.society_id = ${societyId ?? null}::uuid)`,
    societyId ? [] : tx.session.findMany({ where: { userId }, select: {
      userAgent: true, createdAt: true, expiresAt: true, revokedAt: true,
    } }),
    societyId ? [] : tx.pushDeviceToken.findMany({ where: { userId }, select: {
      platform: true, deviceName: true, createdAt: true, updatedAt: true,
    } }),
    tx.erasureRequest.findMany({ where: { userId, societyId }, select: {
      requestedAt: true, eligibleAt: true, approvedAt: true, completedAt: true,
    } }),
    // Sign-in identities are account-wide, like sessions, so only the user's own export lists them.
    societyId ? [] : tx.oidcIdentity.findMany({ where: { userId }, select: {
      issuer: true, subject: true, email: true, createdAt: true,
    } }),
  ]);
  const registrations = passes.map(({ id, visitor }) => ({ passId: id, ...visitor }));
  return {
    schemaVersion: 1, exportedAt: new Date(), societyId: societyId ?? null, profile: subject, memberships, flats,
    visitorPasses: passes.map(({ visitor: _visitor, ...pass }) => pass),
    visitorsRegistered: registrations, relatives: registrations.filter((visitor) => visitor.category === 'RELATIVE'),
    visitorApprovals, notifications, ballots, consents: { privacyNotice: noticeAcknowledgements,
      biometrics: biometricConsents, enrollments: biometricTemplates }, biometricIdentities, auditEvents, accessEvents,
    announcements, tickets, bookings, invoices, expenses, sessions, pushDevices, erasureRequests, linkedIdentities,
  };
}
