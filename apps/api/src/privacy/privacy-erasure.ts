import { Prisma } from '@prisma/client';
import { lockBiometricSociety, removeBiometrics } from './biometric-privacy';
import { TOMBSTONE } from './privacy-policy';

export async function erasePersonalData(
  tx: Prisma.TransactionClient,
  subject: { id: string; name: string; email: string; phone: string | null },
  now: Date,
) {
  const { id: userId, name, email, phone } = subject;
  const biometricIds = await tx.$queryRaw<{ societyId: string }[]>`
    SELECT "societyId" FROM "BiometricIdentity" WHERE "userId" = ${userId}::uuid
    UNION SELECT society_id FROM biometric_templates WHERE user_id = ${userId}::uuid
    UNION SELECT "societyId" FROM "BiometricConsent" WHERE "userId" = ${userId}::uuid
    ORDER BY 1`;
  for (const { societyId } of biometricIds) await lockBiometricSociety(tx, societyId);

  // Share the writer lock so a ballot cannot change status while being detached.
  const polls = await tx.pollVote.findMany({
    where: { userId }, select: { pollId: true }, orderBy: { pollId: 'asc' },
  });
  for (const { pollId } of polls) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('poll'), hashtext(${pollId}))`;
  }
  const closed = { OR: [{ closedAt: { not: null } }, { closesAt: { lte: now } }] };
  await tx.pollVote.deleteMany({ where: { userId, poll: { NOT: closed } } });
  await tx.pollVote.updateMany({ where: { userId, poll: closed }, data: { userId: null } });

  await tx.$executeRaw`SELECT set_config('societyos.dpdp_redaction', 'on', true)`;

  // Pass links and JSON keys are the attribution available in historical records.
  // Strip identifying context while preserving the security event itself.
  await tx.$executeRaw`
    UPDATE "AccessEvent" e SET "passId" = NULL, "requestId" = NULL, meta = jsonb_build_object('subject', ${TOMBSTONE}::text)
    WHERE EXISTS (SELECT 1 FROM "VisitorPass" p WHERE p.id = e."passId" AND p."hostUserId" = ${userId}::uuid)
      OR e.meta->>'userId' = ${userId} OR e.meta->>'actorUserId' = ${userId}
      OR EXISTS (SELECT 1 FROM "BiometricIdentity" b WHERE b."userId" = ${userId}::uuid
        AND b."societyId" = e."societyId" AND b."deviceUserId" = e.meta->>'deviceUserId')`;
  await tx.$executeRaw`
    UPDATE "DeviceEvent" e SET payload = '{}'::jsonb, "anonymizedAt" = ${now}
    WHERE e."anonymizedAt" IS NULL AND (
      e.payload->>'userId' = ${userId} OR e.payload->>'actorUserId' = ${userId}
      OR EXISTS (SELECT 1 FROM "BiometricIdentity" b JOIN "Device" d ON d."societyId" = b."societyId"
        WHERE b."userId" = ${userId}::uuid AND d.id = e."deviceId"
          AND b."deviceUserId" = e.payload->>'deviceUserId'))`;
  await tx.$executeRaw`
    UPDATE "SecurityAlert" a SET detail = jsonb_build_object('subject', ${TOMBSTONE}::text)
    WHERE a.detail->>'userId' = ${userId} OR a.detail->>'actorUserId' = ${userId}
      OR EXISTS (SELECT 1 FROM "BiometricIdentity" b WHERE b."userId" = ${userId}::uuid
        AND b."societyId" = a."societyId" AND b."deviceUserId" = a.detail->>'deviceUserId')`;

  for (const { societyId } of biometricIds) await removeBiometrics(tx, societyId, userId, now);
  await tx.biometricTemplate.updateMany({ where: { enrolledBy: userId }, data: { enrolledBy: null } });
  await tx.visitorApproval.updateMany({ where: { decidedById: userId }, data: { decidedById: null, reason: null } });
  await tx.visitorPass.updateMany({ where: { revokedBy: userId }, data: { revokedBy: null } });

  // Cached responses can contain pass credentials. Clear them before deleting passes.
  await tx.$executeRaw`
    DELETE FROM "IdempotencyRecord" i
    WHERE ${userId} = ANY(string_to_array(i.key, ':'))
      OR EXISTS (SELECT 1 FROM "VisitorPass" p WHERE p."hostUserId" = ${userId}::uuid
        AND i."responseBody"->>'passId' = p.id::text)`;
  await tx.$executeRaw`
    DELETE FROM "Notification" n WHERE n."userId" = ${userId}::uuid
      OR n.payload->>'email' = ${email} OR n.payload->>'phone' = ${phone}::text
      OR n.payload->>'userId' = ${userId}
      OR EXISTS (SELECT 1 FROM "VisitorPass" p WHERE p."hostUserId" = ${userId}::uuid
        AND n.payload->>'passId' = p.id::text)`;
  await tx.visitorPassCredential.deleteMany({ where: { pass: { hostUserId: userId } } });
  await tx.visitor.updateMany({
    where: { passes: { some: { hostUserId: userId }, none: { hostUserId: { not: userId } } } },
    data: { name: TOMBSTONE, phone: null },
  });
  await tx.visitorPass.deleteMany({
    where: { hostUserId: userId, status: { in: ['DRAFT', 'PENDING_APPROVAL', 'ACTIVE'] }, usedCount: 0 },
  });
  await tx.visitorPass.updateMany({
    where: { hostUserId: userId, status: { in: ['DRAFT', 'PENDING_APPROVAL', 'ACTIVE'] } },
    data: { status: 'REVOKED', revokedAt: now },
  });

  await tx.maintenanceInvoice.updateMany({
    where: { paidById: userId },
    data: {
      paidById: null,
      description: null,
      paymentReference: TOMBSTONE,
      gatewayOrderId: null,
      gatewayPaymentId: null,
    },
  });
  // Expenses have no user FK. Only redact personal fields on attributable expenses or exact contact matches.
  await tx.$executeRaw`
    UPDATE society_expenses e SET vendor = CASE WHEN lower(vendor) IN (lower(${name}), ${email}, ${phone}::text)
      THEN ${TOMBSTONE} ELSE vendor END, notes = NULL, receipt_reference = NULL
    WHERE lower(vendor) IN (${email}, ${phone}::text)
      OR EXISTS (SELECT 1 FROM "AuditLog" a WHERE a."actorUserId" = ${userId}::uuid
        AND a."entityType" = 'SocietyExpense' AND a."entityId" = e.id::text AND a."societyId" = e.society_id)`;
  await tx.$executeRaw`
    UPDATE "AuditLog" SET
      "actorUserId" = CASE WHEN "actorUserId" = ${userId}::uuid THEN NULL ELSE "actorUserId" END,
      "entityId" = CASE WHEN "entityId" = ${userId} OR "entityId" LIKE '%:' || ${userId} THEN ${TOMBSTONE} ELSE "entityId" END,
      meta = jsonb_build_object('subject', ${TOMBSTONE}::text)
    WHERE "actorUserId" = ${userId}::uuid OR "entityId" = ${userId} OR "entityId" LIKE '%:' || ${userId}
      OR meta->>'userId' = ${userId} OR meta->>'hostUserId' = ${userId}
      OR meta->>'email' = ${email} OR meta->>'phone' = ${phone}::text`;

  // Cascades remove sessions, memberships, content, devices and consent records.
  // Optional links on historical passes and the completed request are set to NULL.
  await tx.user.delete({ where: { id: userId } });
}
