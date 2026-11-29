import { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcryptjs';
import request from 'supertest';
import { BIOMETRIC_NOTICE_VERSION, PRIVACY_NOTICE_VERSION, TOMBSTONE } from '../../src/privacy/privacy-policy';
import { Agent, createTestApp, login, testSlug, uniqueSuffix, USERS, createOwnerPrisma } from './support';

describe('DPDP Privacy Data Rights (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let platform: Agent;
  let adminA: Agent;
  let adminB: Agent;
  let societyAId: string;
  let flatAId: string;
  let accessPointAId: string;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = createOwnerPrisma();
    platform = request.agent(app.getHttpServer());
    adminA = request.agent(app.getHttpServer());
    adminB = request.agent(app.getHttpServer());

    const membershipA = await prisma.societyMembership.findFirstOrThrow({
      where: { user: { email: USERS.adminA.email }, role: 'SOCIETY_ADMIN' },
      select: { societyId: true },
    });
    societyAId = membershipA.societyId;
    const flatA = await prisma.flat.findFirstOrThrow({
      where: { building: { societyId: societyAId } },
      select: { id: true },
    });
    flatAId = flatA.id;
    const apA = await prisma.accessPoint.findFirstOrThrow({
      where: { societyId: societyAId },
      select: { id: true },
    });
    accessPointAId = apA.id;

    await login(platform, USERS.platform);
    await login(adminA, USERS.adminA);
    await login(adminB, USERS.adminB);
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
  });

  it('acknowledges privacy notice at registration and enforces export, consent, poll anonymization and erasure', async () => {
    const suffix = uniqueSuffix();
    const email = `dpdp-res-${suffix}@societyos.dev`;
    const phone = `+9198${String(Math.floor(10_000_000 + Math.random() * 89_000_000))}`;
    const password = 'DpdpResident#2026';

    // 1. Registration rejects missing privacy notice acknowledgement, accepts current version
    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({ name: 'DPDP Test Resident', email, password, phone, societyId: societyAId, flatId: flatAId })
      .expect(400);

    const reg = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        name: 'DPDP Test Resident',
        email,
        password,
        phone,
        societyId: societyAId,
        flatId: flatAId,
        privacyNoticeVersion: PRIVACY_NOTICE_VERSION,
      })
      .expect(201);
    const userId = reg.body.user.id as string;

    const ack = await prisma.privacyAcknowledgement.findUnique({
      where: { userId_version: { userId, version: PRIVACY_NOTICE_VERSION } },
    });
    expect(ack?.societyId).toBe(societyAId);

    // Link resident to Society A flat via admin so account is ACTIVE
    await adminA
      .post(`/api/v1/flats/${flatAId}/members`)
      .send({ name: 'DPDP Test Resident', email, phone, relationship: 'OWNER' })
      .expect(201);

    const resident = request.agent(app.getHttpServer());
    await login(resident, { email, password });

    // 2. Profile self-correction
    await resident
      .patch('/api/v1/privacy/me/profile')
      .send({ name: 'DPDP Corrected Name' })
      .expect(200);

    // 3. Biometric consent grant -> terminal ID assign & template enroll -> verify -> withdraw -> verify denied
    await adminA
      .post(`/api/v1/societies/${societyAId}/biometric-identities`)
      .send({ userId })
      .expect(422);

    await resident
      .post(`/api/v1/privacy/me/societies/${societyAId}/biometrics`)
      .send({ noticeVersion: BIOMETRIC_NOTICE_VERSION })
      .expect(201);

    const assigned = await adminA
      .post(`/api/v1/societies/${societyAId}/biometric-identities`)
      .send({ userId })
      .expect(201);
    const assignedDeviceUserId = assigned.body.deviceUserId as string;

    const templateHash = `dpdp_e2e_fp_${randomUUID().replace(/-/g, '')}`;
    await adminA
      .post(`/api/v1/societies/${societyAId}/biometrics/enroll`)
      .send({ userId, type: 'FINGERPRINT', templateHash, algorithm: 'ZKFINGER_V10' })
      .expect(201);

    const verifyAllowed = await adminA
      .post(`/api/v1/societies/${societyAId}/biometrics/verify`)
      .send({ accessPointId: accessPointAId, type: 'FINGERPRINT', templateHash })
      .expect(201);
    expect(verifyAllowed.body.decision).toBe('AUTHORIZED');

    await resident
      .delete(`/api/v1/privacy/me/societies/${societyAId}/biometrics`)
      .expect(200);

    expect(await prisma.biometricTemplate.count({ where: { userId } })).toBe(0);
    expect(await prisma.biometricIdentity.count({ where: { userId } })).toBe(0);
    const retired = await prisma.retiredBiometricIdentity.findUnique({
      where: { societyId_deviceUserId: { societyId: societyAId, deviceUserId: assignedDeviceUserId } },
    });
    expect(retired).not.toBeNull();

    const verifyDenied = await adminA
      .post(`/api/v1/societies/${societyAId}/biometrics/verify`)
      .send({ accessPointId: accessPointAId, type: 'FINGERPRINT', templateHash })
      .expect(201);
    expect(verifyDenied.body.decision).toBe('DENIED');

    // 4. Create visitor pass, open poll vote, closed poll vote, paid invoice & expense
    const passRes = await resident
      .post('/api/v1/visitor-passes')
      .set('Idempotency-Key', `${userId}:${randomUUID()}`)
      .send({
        flatId: flatAId,
        visitor: { name: 'Private Guest', phone: '+919876543299' },
        category: 'RELATIVE',
        validFrom: new Date(Date.now() - 60_000).toISOString(),
        validUntil: new Date(Date.now() + 3_600_000).toISOString(),
        maxUses: 1,
        accessPointIds: [accessPointAId],
      })
      .expect(201);
    const passId = passRes.body.pass.id as string;

    const openPoll = await adminA
      .post(`/api/v1/societies/${societyAId}/polls`)
      .set('Idempotency-Key', randomUUID())
      .send({
        question: `Open Poll ${suffix}`,
        options: ['A', 'B'],
        mode: 'SINGLE',
        audience: 'SOCIETY',
        opensAt: new Date(Date.now() - 60_000).toISOString(),
        closesAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      .expect(201);
    await resident
      .put(`/api/v1/societies/${societyAId}/flats/${flatAId}/polls/${openPoll.body.id}/vote`)
      .send({ choices: [0] })
      .expect(200);

    const closedPoll = await adminA
      .post(`/api/v1/societies/${societyAId}/polls`)
      .set('Idempotency-Key', randomUUID())
      .send({
        question: `Closed Poll ${suffix}`,
        options: ['Yes', 'No'],
        mode: 'SINGLE',
        audience: 'SOCIETY',
        opensAt: new Date(Date.now() - 60_000).toISOString(),
        closesAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      .expect(201);
    await resident
      .put(`/api/v1/societies/${societyAId}/flats/${flatAId}/polls/${closedPoll.body.id}/vote`)
      .send({ choices: [1] })
      .expect(200);
    await adminA.patch(`/api/v1/societies/${societyAId}/polls/${closedPoll.body.id}/close`).expect(200);

    const invoice = await prisma.maintenanceInvoice.create({
      data: {
        societyId: societyAId,
        flatId: flatAId,
        title: 'Maintenance Nov',
        amount: 2500,
        dueDate: new Date(),
        status: 'PAID',
        paidAt: new Date(),
        paidById: userId,
        paymentReference: `UPI-REF-${suffix}`,
      },
    });

    // 5. Export completeness, isolation, and authorization
    const selfExport = await resident.post('/api/v1/privacy/me/export').expect(200);
    expect(selfExport.body.profile).toMatchObject({ id: userId, name: 'DPDP Corrected Name', email });
    expect(selfExport.body.profile.passwordHash).toBeUndefined();
    expect(selfExport.body.visitorPasses).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: passId })]),
    );
    expect(selfExport.body.ballots).toHaveLength(2);
    expect(selfExport.body.consents.privacyNotice).toEqual(
      expect.arrayContaining([expect.objectContaining({ version: PRIVACY_NOTICE_VERSION })]),
    );
    expect(JSON.stringify(selfExport.body)).not.toContain('Private Guest');
    expect(JSON.stringify(selfExport.body)).not.toContain('+919876543299');

    // Cross-society admin export is forbidden
    await adminB
      .post(`/api/v1/privacy/societies/${societyAId}/residents/${userId}/export`)
      .expect(403);

    // Same-society admin export succeeds and is audited
    const adminExport = await adminA
      .post(`/api/v1/privacy/societies/${societyAId}/residents/${userId}/export`)
      .expect(200);
    expect(adminExport.body.profile.id).toBe(userId);
    expect(adminExport.body.sessions).toEqual([]);
    expect(await prisma.auditLog.count({
      where: { entityId: userId, action: 'PERSONAL_DATA_EXPORT_OFFLINE' },
    })).toBeGreaterThanOrEqual(1);

    // 6. Erasure lifecycle: request -> cooling-off blocks -> approve -> advance clock -> execute -> immediate revocation & idempotency
    const reqRes = await resident.post('/api/v1/privacy/me/erasure').expect(201);
    const requestId = reqRes.body.id as string;

    await adminA.post(`/api/v1/privacy/societies/${societyAId}/erasures/${requestId}/approve`).expect(200);
    await adminA.post(`/api/v1/privacy/societies/${societyAId}/erasures/${requestId}/execute`).expect(409);

    // Cross-society admin cannot execute
    await adminB.post(`/api/v1/privacy/societies/${societyAId}/erasures/${requestId}/execute`).expect(403);

    // Simulate cooling-off elapsed
    await prisma.erasureRequest.update({
      where: { id: requestId },
      data: { eligibleAt: new Date(Date.now() - 1000) },
    });

    const exec1 = await adminA
      .post(`/api/v1/privacy/societies/${societyAId}/erasures/${requestId}/execute`)
      .expect(200);
    expect(exec1.body.completedAt).toBeTruthy();

    // Idempotent repeat execution
    const exec2 = await adminA
      .post(`/api/v1/privacy/societies/${societyAId}/erasures/${requestId}/execute`)
      .expect(200);
    expect(exec2.body).toEqual(exec1.body);

    // Existing session token is immediately rejected
    await resident.get('/api/v1/auth/me').expect(401);

    // User, sessions, credentials, open poll vote are deleted; closed poll vote & invoice anonymized
    expect(await prisma.user.findUnique({ where: { id: userId } })).toBeNull();
    expect(await prisma.session.count({ where: { userId } })).toBe(0);
    expect(await prisma.visitorPass.findUnique({ where: { id: passId } })).toBeNull();
    expect(await prisma.pollVote.count({ where: { pollId: openPoll.body.id } })).toBe(0);

    const closedVotes = await prisma.pollVote.findMany({ where: { pollId: closedPoll.body.id } });
    expect(closedVotes).toHaveLength(1);
    expect(closedVotes[0].userId).toBeNull();
    expect(closedVotes[0].choices).toEqual([1]);

    const updatedInvoice = await prisma.maintenanceInvoice.findUniqueOrThrow({ where: { id: invoice.id } });
    expect(updatedInvoice.paidById).toBeNull();
    expect(updatedInvoice.paymentReference).toBe(TOMBSTONE);
    expect(updatedInvoice.amount).toBe(2500);

    // Direct un-flagged mutations on append-only evidence tables remain blocked by PostgreSQL triggers
    await expect(
      prisma.$executeRaw`UPDATE "AuditLog" SET action = 'TAMPERED' WHERE id IN (SELECT id FROM "AuditLog" LIMIT 1)`,
    ).rejects.toThrow(/APPEND_ONLY_TABLE/);

    // Cleanup test polls & invoice
    await prisma.maintenanceInvoice.delete({ where: { id: invoice.id } });
    await prisma.poll.deleteMany({ where: { id: { in: [openPoll.body.id, closedPoll.body.id] } } });
  });

  it('refuses erasure for the last platform administrator and allows when another exists', async () => {
    const platformCount = await prisma.user.count({ where: { isPlatformAdmin: true } });
    expect(platformCount).toBe(1);

    const req1 = await platform.post('/api/v1/privacy/me/erasure').expect(201);
    await platform
      .post(`/api/v1/privacy/platform/erasures/${req1.body.id}/approve`)
      .expect(409);

    // Create a second platform admin temporarily so we can verify non-last erasure works cleanly, then clean up
    const secondAdmin = await prisma.user.create({
      data: {
        name: 'Second Platform Admin',
        email: `plat-2-${testSlug()}@societyos.dev`,
        passwordHash: await bcrypt.hash('Platform#2026', 4),
        isPlatformAdmin: true,
      },
    });
    // Society notices written by an erased administrator stay visible to residents.
    const notice = await prisma.announcement.create({
      data: { societyId: societyAId, title: 'Water shutdown', content: 'Tank cleaning on Sunday', authorId: secondAdmin.id },
    });
    const req2 = await prisma.erasureRequest.create({
      data: { userId: secondAdmin.id, eligibleAt: new Date(Date.now() - 1000) },
    });
    await platform.post(`/api/v1/privacy/platform/erasures/${req2.id}/approve`).expect(200);
    await platform.post(`/api/v1/privacy/platform/erasures/${req2.id}/execute`).expect(200);
    expect(await prisma.user.findUnique({ where: { id: secondAdmin.id } })).toBeNull();
    expect(await prisma.announcement.findUnique({ where: { id: notice.id } })).toMatchObject({
      title: 'Water shutdown', authorId: null,
    });
    await prisma.announcement.delete({ where: { id: notice.id } });

    // Clean up platform's pending erasure request
    await prisma.erasureRequest.delete({ where: { id: req1.body.id } });
  });
});
