import * as bcrypt from 'bcryptjs';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../src/common/prisma.service';
import { RateLimitService } from '../src/common/rate-limit.service';
import { resetEnvCacheForTests } from '../src/config/env';
import { BiometricsService } from '../src/devices/biometrics.service';
import { erasePersonalData } from '../src/privacy/privacy-erasure';
import { exportPersonalData } from '../src/privacy/privacy-export';
import {
  BIOMETRIC_NOTICE_VERSION, erasureEligibleAt, PRIVACY_NOTICE_VERSION, retentionCutoffs, TOMBSTONE,
} from '../src/privacy/privacy-policy';
import { RegistrationController } from '../src/registration/registration.controller';
import { RegistrationService } from '../src/registration/registration.service';
import { PrivacyService } from '../src/privacy/privacy.service';

describe('Privacy deadlines', () => {
  beforeEach(() => jest.useFakeTimers().setSystemTime(new Date('2028-07-01T12:00:00Z')));
  afterEach(() => jest.useRealTimers());

  it('measures cooling-off from submission, including a zero-day policy', () => {
    const submitted = new Date();
    expect(erasureEligibleAt(submitted, 7).toISOString()).toBe('2028-07-08T12:00:00.000Z');
    expect(erasureEligibleAt(submitted, 0)).toEqual(submitted);
  });

  it('calculates separate cutoffs for visitors, telemetry, expired sessions and idempotency', () => {
    expect(retentionCutoffs(new Date(), {
      visitorRetentionDays: 180,
      eventRetentionDays: 365,
      expiredSessionRetentionDays: 7,
      expiredIdempotencyRetentionDays: 0,
    })).toEqual({
      visitors: new Date('2028-01-03T12:00:00Z'),
      events: new Date('2027-07-02T12:00:00Z'),
      sessions: new Date('2028-06-24T12:00:00Z'),
      idempotency: new Date('2028-07-01T12:00:00Z'),
    });
  });
});

describe('PrivacyService & DPDP Data Rights (Unit)', () => {
  const USER_ID = '11111111-1111-4111-8111-111111111111';
  const OTHER_USER_ID = '22222222-2222-4222-8222-222222222222';
  const ADMIN_ID = '33333333-3333-4333-8333-333333333333';
  const SOCIETY_A = '44444444-4444-4444-8444-444444444444';
  const REQUEST_ID = '55555555-5555-4555-8555-555555555555';

  function buildTx() {
    return {
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRaw: jest.fn().mockResolvedValue(1),
      user: {
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
        delete: jest.fn().mockResolvedValue({ id: USER_ID }),
        count: jest.fn().mockResolvedValue(2),
      },
      societyMembership: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
      },
      residentFlatMembership: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      visitorPass: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      visitorPassCredential: {
        deleteMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
      visitor: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      visitorApproval: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      notification: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      pollVote: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      privacyAcknowledgement: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      biometricConsent: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({ societyId: SOCIETY_A, userId: USER_ID, withdrawnAt: null }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      biometricTemplate: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      biometricIdentity: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
        delete: jest.fn().mockResolvedValue({}),
      },
      retiredBiometricIdentity: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      deviceSyncCommand: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      device: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      auditLog: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
      },
      accessEvent: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      announcement: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      maintenanceTicket: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      amenityBooking: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      maintenanceInvoice: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      session: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      pushDeviceToken: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      oidcIdentity: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      erasureRequest: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
        update: jest.fn(),
      },
    };
  }

  function buildService(tx: ReturnType<typeof buildTx>) {
    const prisma = {
      ...tx,
      $transaction: jest.fn(async (cb: (client: typeof tx) => Promise<unknown>) => cb(tx)),
    };
    const rateLimit = {
      hit: jest.fn().mockResolvedValue({ allowed: true, remaining: 4, resetAt: new Date() }),
    };
    const biometrics = {
      evictUser: jest.fn(),
      evictAllForUser: jest.fn(),
    };
    const service = new PrivacyService(
      prisma as unknown as PrismaService,
      rateLimit as unknown as RateLimitService,
      biometrics as unknown as BiometricsService,
    );
    return { service, prisma, rateLimit, biometrics };
  }

  beforeEach(() => {
    delete process.env.ERASURE_COOLING_OFF_DAYS;
    resetEnvCacheForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
    delete process.env.ERASURE_COOLING_OFF_DAYS;
    resetEnvCacheForTests();
  });

  describe('Access and export', () => {
    it('exports all user personal data categories while omitting secrets, hashes and other people PII', async () => {
      const tx = buildTx();
      tx.user.findUniqueOrThrow.mockResolvedValue({
        id: USER_ID,
        name: 'Aarav Patel',
        email: 'aarav@example.com',
        phone: '+919800000001',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-02T00:00:00Z'),
        isPlatformAdmin: false,
      });
      tx.societyMembership.findMany.mockResolvedValue([
        { societyId: SOCIETY_A, society: { name: 'Palm Grove' }, role: 'RESIDENT', status: 'ACTIVE', createdAt: new Date() },
      ]);
      tx.residentFlatMembership.findMany.mockResolvedValue([
        { flatId: 'flat-1', relationship: 'OWNER', endedAt: null, createdAt: new Date(), flat: { flatNumber: '101', building: { name: 'Tower A', societyId: SOCIETY_A } } },
      ]);
      tx.visitorPass.findMany.mockResolvedValue([
        {
          id: 'pass-rel-1',
          societyId: SOCIETY_A,
          flatId: 'flat-1',
          status: 'ACTIVE',
          category: 'RELATIVE',
          validFrom: new Date(),
          validUntil: new Date(),
          maxUses: 2,
          usedCount: 0,
          createdAt: new Date(),
          revokedAt: null,
          visitor: { id: 'vis-rel-1', category: 'RELATIVE', createdAt: new Date() },
          uses: [],
          accessPoints: [{ accessPointId: 'ap-1' }],
        },
        {
          id: 'pass-cab-1',
          societyId: SOCIETY_A,
          flatId: 'flat-1',
          status: 'EXPIRED',
          category: 'CAB',
          validFrom: new Date(),
          validUntil: new Date(),
          maxUses: 1,
          usedCount: 1,
          createdAt: new Date(),
          revokedAt: null,
          visitor: { id: 'vis-cab-1', category: 'CAB', createdAt: new Date() },
          uses: [{ accessPointId: 'ap-1', usedAt: new Date() }],
          accessPoints: [{ accessPointId: 'ap-1' }],
        },
      ]);
      tx.notification.findMany.mockResolvedValue([
        { id: 'notif-1', societyId: SOCIETY_A, channel: 'PUSH', template: 'VISITOR_ARRIVAL', status: 'SENT', createdAt: new Date(), sentAt: new Date() },
      ]);
      tx.pollVote.findMany.mockResolvedValue([{ pollId: 'poll-1', choices: [0] }]);
      tx.privacyAcknowledgement.findMany.mockResolvedValue([{ version: '2026-11-30-draft-1', acceptedAt: new Date(), societyId: SOCIETY_A }]);
      tx.biometricConsent.findMany.mockResolvedValue([{ societyId: SOCIETY_A, version: BIOMETRIC_NOTICE_VERSION, grantedAt: new Date(), withdrawnAt: null }]);
      tx.biometricTemplate.findMany.mockResolvedValue([{ societyId: SOCIETY_A, type: 'FINGERPRINT', algorithm: 'ZKFINGER_V10', consentGivenAt: new Date(), createdAt: new Date(), updatedAt: new Date() }]);
      tx.auditLog.findMany.mockResolvedValue([{ id: 'aud-1', societyId: SOCIETY_A, actorRole: 'RESIDENT', action: 'PROFILE_CORRECTED', entityType: 'User', createdAt: new Date() }]);
      tx.session.findMany.mockResolvedValue([{ userAgent: 'Chrome', createdAt: new Date(), expiresAt: new Date(), revokedAt: null }]);
      tx.pushDeviceToken.findMany.mockResolvedValue([{ platform: 'expo', deviceName: 'Pixel', createdAt: new Date(), updatedAt: new Date() }]);

      tx.oidcIdentity.findMany.mockResolvedValue([{ issuer: 'https://idp.example.com', subject: 'sub-1', email: 'aarav@example.com', createdAt: new Date() }]);

      const exported = await exportPersonalData(tx as unknown as Prisma.TransactionClient, USER_ID);
      expect(exported.linkedIdentities).toEqual([expect.objectContaining({ issuer: 'https://idp.example.com', subject: 'sub-1' })]);
      expect(tx.oidcIdentity.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: USER_ID } }));

      expect(exported.profile).toMatchObject({ id: USER_ID, name: 'Aarav Patel', email: 'aarav@example.com' });
      expect(exported.profile).not.toHaveProperty('passwordHash');
      expect(exported.profile).not.toHaveProperty('mfaSecret');
      expect(exported.memberships).toHaveLength(1);
      expect(exported.flats).toHaveLength(1);
      expect(exported.visitorPasses).toHaveLength(2);
      expect(exported.visitorsRegistered).toHaveLength(2);
      expect(exported.relatives).toEqual([expect.objectContaining({ passId: 'pass-rel-1', category: 'RELATIVE' })]);
      expect(exported.notifications).toHaveLength(1);
      expect(exported.ballots).toEqual([{ pollId: 'poll-1', choices: [0] }]);
      expect(exported.consents.privacyNotice).toHaveLength(1);
      expect(exported.consents.biometrics).toHaveLength(1);
      expect(exported.consents.enrollments[0]).not.toHaveProperty('templateHash');
      expect(exported.consents.enrollments[0]).not.toHaveProperty('encryptedTemplate');
      expect(exported.auditEvents).toHaveLength(1);
      expect(exported.sessions[0]).not.toHaveProperty('refreshTokenHash');
      expect(exported.pushDevices[0]).not.toHaveProperty('token');

      // Every query that scopes to userId passes USER_ID
      expect(tx.visitorPass.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { hostUserId: USER_ID, societyId: undefined } }));
      expect(tx.pollVote.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: USER_ID, poll: { societyId: undefined } } }));
      expect(tx.auditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { actorUserId: USER_ID, societyId: undefined } }));
    });

    it('blocks a resident from exporting another user and limits society admin export to their own society residents', async () => {
      const tx = buildTx();
      const { service, rateLimit } = buildService(tx);

      // Resident trying to export someone else without society scope
      await expect(service.export(USER_ID, OTHER_USER_ID)).rejects.toMatchObject({ status: 403 });
      expect(rateLimit.hit).not.toHaveBeenCalled();

      // Non-admin or admin of wrong society
      tx.user.findFirst.mockResolvedValueOnce(null);
      await expect(service.export(USER_ID, OTHER_USER_ID, SOCIETY_A)).rejects.toMatchObject({ status: 403 });

      // Admin of Society A exporting a user who is NOT a resident of Society A
      tx.user.findFirst.mockResolvedValueOnce({ id: ADMIN_ID });
      tx.societyMembership.findFirst.mockResolvedValueOnce(null);
      await expect(service.export(ADMIN_ID, OTHER_USER_ID, SOCIETY_A)).rejects.toMatchObject({ status: 404 });

      // Admin of Society A exporting resident of Society A: audited and society-scoped
      tx.user.findFirst.mockResolvedValueOnce({ id: ADMIN_ID });
      tx.societyMembership.findFirst.mockResolvedValueOnce({ id: 'mem-res' });
      tx.user.findUniqueOrThrow.mockResolvedValueOnce({
        id: OTHER_USER_ID, name: 'Resident B', email: 'res@example.com', phone: null, createdAt: new Date(), updatedAt: new Date(),
      });
      const result = await service.export(ADMIN_ID, OTHER_USER_ID, SOCIETY_A);
      expect(result.societyId).toBe(SOCIETY_A);
      expect(result.sessions).toEqual([]);
      expect(result.pushDevices).toEqual([]);
      expect(result.profile).not.toHaveProperty('isPlatformAdmin');
      expect(tx.auditLog.create).toHaveBeenCalledWith({
        data: {
          actorUserId: ADMIN_ID,
          societyId: SOCIETY_A,
          entityType: 'User',
          entityId: OTHER_USER_ID,
          action: 'PERSONAL_DATA_EXPORT_OFFLINE',
        },
      });
    });

    it('enforces export rate limit and audits self-exports', async () => {
      const tx = buildTx();
      const { service, rateLimit } = buildService(tx);
      tx.user.findUnique.mockResolvedValue({ id: USER_ID });
      tx.user.findUniqueOrThrow.mockResolvedValue({
        id: USER_ID, name: 'Self', email: 'self@example.com', phone: null, createdAt: new Date(), updatedAt: new Date(), isPlatformAdmin: false,
      });

      await service.export(USER_ID);
      expect(tx.auditLog.create).toHaveBeenCalledWith({
        data: {
          actorUserId: USER_ID,
          societyId: undefined,
          entityType: 'User',
          entityId: USER_ID,
          action: 'PERSONAL_DATA_EXPORT',
        },
      });

      rateLimit.hit.mockResolvedValueOnce({ allowed: false, remaining: 0, resetAt: new Date() });
      await expect(service.export(USER_ID)).rejects.toMatchObject({ status: 429 });
    });
  });

  describe('Profile self-correction', () => {
    it('updates name/phone and requires current password for email changes', async () => {
      const tx = buildTx();
      const { service } = buildService(tx);
      const hash = await bcrypt.hash('SecretPass#123', 4);
      tx.user.findUniqueOrThrow.mockResolvedValue({ passwordHash: hash });
      tx.user.update.mockResolvedValue({ id: USER_ID, name: 'Updated Name', phone: '+919900000001', email: 'old@example.com' });

      const updated = await service.correctProfile(USER_ID, { name: 'Updated Name', phone: '+919900000001' });
      expect(updated.name).toBe('Updated Name');
      expect(tx.auditLog.create).toHaveBeenCalledWith({
        data: { actorUserId: USER_ID, entityType: 'User', entityId: USER_ID, action: 'PROFILE_CORRECTED' },
      });

      await expect(service.correctProfile(USER_ID, { email: 'new@example.com', currentPassword: 'wrong' }))
        .rejects.toMatchObject({ code: 'PASSWORD_REQUIRED', status: 403 });

      tx.user.update.mockResolvedValueOnce({ id: USER_ID, name: 'Updated Name', phone: null, email: 'new@example.com' });
      const emailUpdated = await service.correctProfile(USER_ID, { email: 'NEW@Example.com', currentPassword: 'SecretPass#123' });
      expect(emailUpdated.email).toBe('new@example.com');
    });
  });

  describe('Per-table erasure, idempotency, cooling-off and last-admin refusal', () => {
    it('erases or anonymizes every user-linked table atomically', async () => {
      const tx = buildTx();
      const now = new Date('2028-07-10T12:00:00Z');
      tx.$queryRaw.mockResolvedValueOnce([{ societyId: SOCIETY_A }]);
      tx.pollVote.findMany.mockResolvedValueOnce([{ pollId: 'poll-open' }, { pollId: 'poll-closed' }]);
      tx.biometricIdentity.findUnique.mockResolvedValueOnce({ id: 'bi-1', deviceUserId: '42' });
      tx.device.findMany.mockResolvedValueOnce([{ id: 'dev-1' }]);

      await erasePersonalData(
        tx as unknown as Prisma.TransactionClient,
        { id: USER_ID, name: 'Aarav Patel', email: 'aarav@example.com', phone: '+919800000001' },
        now,
      );

      // Polls: delete OPEN/SCHEDULED ballots, detach userId on CLOSED polls
      expect(tx.pollVote.deleteMany).toHaveBeenCalledWith({
        where: { userId: USER_ID, poll: { NOT: { OR: [{ closedAt: { not: null } }, { closesAt: { lte: now } }] } } },
      });
      expect(tx.pollVote.updateMany).toHaveBeenCalledWith({
        where: { userId: USER_ID, poll: { OR: [{ closedAt: { not: null } }, { closesAt: { lte: now } }] } },
        data: { userId: null },
      });

      // Security & financial tables tombstoned / scrubbed via SQL or updateMany
      const sqlStatements = tx.$executeRaw.mock.calls.map(([strings]: [TemplateStringsArray]) => strings.join('?'));
      expect(sqlStatements.some((sql) => sql.includes('UPDATE "AccessEvent"'))).toBe(true);
      expect(sqlStatements.some((sql) => sql.includes('UPDATE "DeviceEvent"'))).toBe(true);
      expect(sqlStatements.some((sql) => sql.includes('UPDATE "SecurityAlert"'))).toBe(true);
      expect(sqlStatements.some((sql) => sql.includes('DELETE FROM "IdempotencyRecord"'))).toBe(true);
      expect(sqlStatements.some((sql) => sql.includes('DELETE FROM "Notification"'))).toBe(true);
      expect(sqlStatements.some((sql) => sql.includes('UPDATE society_expenses'))).toBe(true);
      expect(sqlStatements.some((sql) => sql.includes('UPDATE "AuditLog"'))).toBe(true);

      // Biometrics removed + retired + device sync queued
      expect(tx.biometricTemplate.deleteMany).toHaveBeenCalledWith({ where: { societyId: SOCIETY_A, userId: USER_ID } });
      expect(tx.retiredBiometricIdentity.createMany).toHaveBeenCalledWith({
        data: [{ societyId: SOCIETY_A, deviceUserId: '42' }],
        skipDuplicates: true,
      });
      expect(tx.deviceSyncCommand.createMany).toHaveBeenCalledWith({
        data: [{ deviceId: 'dev-1', kind: 'DELETE_USER', payload: { deviceUserId: '42' } }],
      });
      expect(tx.biometricIdentity.delete).toHaveBeenCalledWith({ where: { id: 'bi-1' } });
      expect(tx.biometricTemplate.updateMany).toHaveBeenCalledWith({ where: { enrolledBy: USER_ID }, data: { enrolledBy: null } });

      // Passes, credentials, visitors & invoices
      expect(tx.visitorPassCredential.deleteMany).toHaveBeenCalledWith({ where: { pass: { hostUserId: USER_ID } } });
      expect(tx.visitor.updateMany).toHaveBeenCalledWith({
        where: { passes: { some: { hostUserId: USER_ID }, none: { hostUserId: { not: USER_ID } } } },
        data: { name: TOMBSTONE, phone: null },
      });
      expect(tx.visitorPass.deleteMany).toHaveBeenCalledWith({
        where: { hostUserId: USER_ID, status: { in: ['DRAFT', 'PENDING_APPROVAL', 'ACTIVE'] }, usedCount: 0 },
      });
      expect(tx.visitorPass.updateMany).toHaveBeenCalledWith({
        where: { hostUserId: USER_ID, status: { in: ['DRAFT', 'PENDING_APPROVAL', 'ACTIVE'] } },
        data: { status: 'REVOKED', revokedAt: now },
      });
      expect(tx.maintenanceInvoice.updateMany).toHaveBeenCalledWith({
        where: { paidById: USER_ID },
        data: {
          paidById: null,
          description: null,
          paymentReference: TOMBSTONE,
          gatewayOrderId: null,
          gatewayPaymentId: null,
        },
      });

      // User deleted (cascading sessions, memberships, push tokens, acknowledgements, consents, content)
      expect(tx.user.delete).toHaveBeenCalledWith({ where: { id: USER_ID } });
    });

    it('enforces cooling-off, admin approval, society scoping, idempotency and last-admin refusal', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2028-07-01T12:00:00Z'));
      const tx = buildTx();
      const { service, biometrics } = buildService(tx);

      // Submit erasure request (7-day default cooling-off)
      tx.user.findUnique.mockResolvedValueOnce({ isPlatformAdmin: false });
      tx.$queryRaw.mockResolvedValueOnce([{ societyId: SOCIETY_A }]);
      const createdReq = {
        id: REQUEST_ID,
        userId: USER_ID,
        societyId: SOCIETY_A,
        requestedAt: new Date('2028-07-01T12:00:00Z'),
        eligibleAt: new Date('2028-07-08T12:00:00Z'),
        approvedAt: null,
        completedAt: null,
      };
      tx.erasureRequest.create.mockResolvedValueOnce(createdReq);
      const reqResult = await service.requestErasure(USER_ID);
      expect(reqResult.eligibleAt.toISOString()).toBe('2028-07-08T12:00:00.000Z');

      // Refuses execution before approval
      tx.user.findFirst.mockResolvedValueOnce({ id: ADMIN_ID });
      tx.erasureRequest.findUnique.mockResolvedValueOnce({
        ...createdReq,
        user: { id: USER_ID, name: 'Res', email: 'res@example.com', phone: null, isPlatformAdmin: false },
      });
      tx.$queryRaw.mockResolvedValueOnce([{ societyId: SOCIETY_A }]);
      await expect(service.reviewErasure(ADMIN_ID, REQUEST_ID, true, SOCIETY_A))
        .rejects.toMatchObject({ code: 'ERASURE_NOT_APPROVED', status: 409 });

      // Refuses last platform admin
      tx.user.findFirst.mockResolvedValueOnce({ id: ADMIN_ID });
      tx.erasureRequest.findUnique.mockResolvedValueOnce({
        ...createdReq,
        societyId: null,
        user: { id: USER_ID, name: 'Platform', email: 'plat@example.com', phone: null, isPlatformAdmin: true },
      });
      tx.user.count.mockResolvedValueOnce(1);
      await expect(service.reviewErasure(ADMIN_ID, REQUEST_ID, false))
        .rejects.toMatchObject({ code: 'LAST_PLATFORM_ADMIN', status: 409 });

      // Approve succeeds, then execute during cooling-off is refused
      const approvedReq = { ...createdReq, approvedAt: new Date('2028-07-02T12:00:00Z') };
      tx.user.findFirst.mockResolvedValueOnce({ id: ADMIN_ID });
      tx.erasureRequest.findUnique.mockResolvedValueOnce({
        ...approvedReq,
        user: { id: USER_ID, name: 'Res', email: 'res@example.com', phone: null, isPlatformAdmin: false },
      });
      tx.$queryRaw.mockResolvedValueOnce([{ societyId: SOCIETY_A }]);
      await expect(service.reviewErasure(ADMIN_ID, REQUEST_ID, true, SOCIETY_A))
        .rejects.toMatchObject({ code: 'ERASURE_COOLING_OFF', status: 409 });

      // Advance past cooling-off -> execute succeeds and evicts biometric cache
      jest.setSystemTime(new Date('2028-07-09T12:00:00Z'));
      tx.user.findFirst.mockResolvedValueOnce({ id: ADMIN_ID });
      tx.erasureRequest.findUnique.mockResolvedValueOnce({
        ...approvedReq,
        user: { id: USER_ID, name: 'Res', email: 'res@example.com', phone: null, isPlatformAdmin: false },
      });
      tx.$queryRaw.mockResolvedValueOnce([{ societyId: SOCIETY_A }]).mockResolvedValueOnce([]);
      const completedReq = { ...approvedReq, completedAt: new Date('2028-07-09T12:00:00Z') };
      tx.erasureRequest.update.mockResolvedValueOnce(completedReq);
      const receipt = await service.reviewErasure(ADMIN_ID, REQUEST_ID, true, SOCIETY_A);
      expect(receipt.completedAt).toEqual(new Date('2028-07-09T12:00:00Z'));
      expect(biometrics.evictAllForUser).toHaveBeenCalledWith(USER_ID);

      // Idempotent repeat execute after User deleted (user is null, completedAt is set)
      tx.user.findFirst.mockResolvedValueOnce({ id: ADMIN_ID });
      tx.erasureRequest.findUnique.mockResolvedValueOnce({ ...completedReq, userId: null, user: null });
      const repeat = await service.reviewErasure(ADMIN_ID, REQUEST_ID, true, SOCIETY_A);
      expect(repeat).toEqual(receipt);
      expect(tx.user.delete).toHaveBeenCalledTimes(1);
    });
  });

  describe('Biometric consent grant and withdrawal', () => {
    it('records audit logs and removes biometrics + evicts cache on withdrawal', async () => {
      const tx = buildTx();
      const { service, biometrics } = buildService(tx);
      tx.user.findFirst.mockResolvedValue({ id: USER_ID });

      await service.recordBiometricConsent(USER_ID, SOCIETY_A, true);
      expect(tx.biometricConsent.upsert).toHaveBeenCalled();
      expect(tx.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ action: 'BIOMETRIC_CONSENT_GRANTED', societyId: SOCIETY_A, actorUserId: USER_ID }),
      });

      tx.biometricIdentity.findUnique.mockResolvedValueOnce({ id: 'bi-1', deviceUserId: '15' });
      await service.recordBiometricConsent(USER_ID, SOCIETY_A, false);
      expect(tx.biometricTemplate.deleteMany).toHaveBeenCalledWith({ where: { societyId: SOCIETY_A, userId: USER_ID } });
      expect(tx.retiredBiometricIdentity.createMany).toHaveBeenCalledWith({
        data: [{ societyId: SOCIETY_A, deviceUserId: '15' }],
        skipDuplicates: true,
      });
      expect(tx.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ action: 'BIOMETRIC_CONSENT_WITHDRAWN', societyId: SOCIETY_A, actorUserId: USER_ID }),
      });
      expect(biometrics.evictUser).toHaveBeenCalledWith(SOCIETY_A, USER_ID);
    });

    it('writes no audit row when a withdrawal finds no consent or biometric identity', async () => {
      const tx = buildTx();
      const { service } = buildService(tx);

      await service.recordBiometricConsent(USER_ID, SOCIETY_A, false);
      expect(tx.auditLog.create).not.toHaveBeenCalled();
    });

    it('still audits the withdrawal of an existing consent', async () => {
      const tx = buildTx();
      const { service } = buildService(tx);
      tx.biometricConsent.findUnique.mockResolvedValue({ societyId: SOCIETY_A, userId: USER_ID, withdrawnAt: null });

      await service.recordBiometricConsent(USER_ID, SOCIETY_A, false);
      expect(tx.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ action: 'BIOMETRIC_CONSENT_WITHDRAWN', societyId: SOCIETY_A }),
      });
    });
  });
});

describe('Public privacy notice', () => {
  it('publishes the notice version registration requires', () => {
    const controller = new RegistrationController({} as RegistrationService, {} as RateLimitService);
    expect(controller.privacyNotice()).toEqual({ version: PRIVACY_NOTICE_VERSION, path: '/privacy' });
  });
});
