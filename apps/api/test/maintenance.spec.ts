import { MaintenanceService } from '../src/common/maintenance.service';
import { loadEnv, resetEnvCacheForTests } from '../src/config/env';

describe('MaintenanceService', () => {
  let mockPrisma: any;
  let service: MaintenanceService;

  beforeEach(() => {
    delete process.env.CREDENTIAL_RETENTION_DAYS;
    delete process.env.VISITOR_RETENTION_DAYS;
    delete process.env.EVENT_RETENTION_DAYS;
    delete process.env.EXPIRED_SESSION_RETENTION_DAYS;
    delete process.env.EXPIRED_IDEMPOTENCY_RETENTION_DAYS;
    resetEnvCacheForTests();
    mockPrisma = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(async (cb: (tx: typeof mockPrisma) => Promise<unknown>) => cb(mockPrisma)),
      gateCommand: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      securityAlert: {
        create: jest.fn().mockResolvedValue({ id: 'alert-1' }),
      },
      visitorPass: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      visitorPassUse: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      visitor: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      visitorPassCredential: {
        deleteMany: jest.fn().mockResolvedValue({ count: 5 }),
      },
      deviceEvent: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      accessEvent: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      biometricEventReceipt: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      biometricIdentity: {
        findUnique: jest.fn().mockResolvedValue(null),
        delete: jest.fn().mockResolvedValue({}),
      },
      biometricTemplate: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      biometricConsent: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      retiredBiometricIdentity: {
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      deviceSyncCommand: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      device: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      idempotencyRecord: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      session: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      notification: {
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    service = new MaintenanceService(mockPrisma);
  });

  afterEach(() => {
    jest.useRealTimers();
    delete process.env.CREDENTIAL_RETENTION_DAYS;
    delete process.env.VISITOR_RETENTION_DAYS;
    delete process.env.EVENT_RETENTION_DAYS;
    delete process.env.EXPIRED_SESSION_RETENTION_DAYS;
    delete process.env.EXPIRED_IDEMPOTENCY_RETENTION_DAYS;
    resetEnvCacheForTests();
  });

  it('runs a fresh pass for a sweep requested while another is in flight', async () => {
    let release!: () => void;
    const firstPassBlocked = new Promise<void>((resolve) => { release = resolve; });
    mockPrisma.gateCommand.updateMany
      .mockImplementationOnce(async () => { await firstPassBlocked; return { count: 0 }; })
      .mockResolvedValue({ count: 0 });

    const scheduled = service.sweep();
    const requested = service.sweep();
    release();
    await Promise.all([scheduled, requested]);

    // The second caller must not return on the first pass's flag: it sees data written after that pass began.
    expect(mockPrisma.gateCommand.updateMany).toHaveBeenCalledTimes(2);
  });

  it('does not anonymize repeat visitors who still hold a pass inside the retention window', async () => {
    await service.sweep();

    const where = mockPrisma.visitor.updateMany.mock.calls[0][0].where;
    const cutoff = where.createdAt.lt;
    expect(where.passes).toEqual({ none: { validUntil: { gte: cutoff } } });
  });

  it('deletes credentials of passes expired or revoked more than 30 days ago by default', async () => {
    const beforeSweep = Date.now();
    await service.sweep();

    expect(mockPrisma.visitorPassCredential.deleteMany).toHaveBeenCalledTimes(1);
    const callArg = mockPrisma.visitorPassCredential.deleteMany.mock.calls[0][0];
    expect(callArg).toBeDefined();
    expect(callArg.where).toBeDefined();
    expect(callArg.where.pass).toBeDefined();

    const orClauses = callArg.where.pass.OR;
    expect(Array.isArray(orClauses)).toBe(true);

    const expiredClause = orClauses.find((c: any) => c.status === 'EXPIRED');
    expect(expiredClause).toBeDefined();
    const cutoff30Days = 30 * 24 * 3600 * 1000;
    const actualCutoff = new Date(expiredClause.validUntil.lt).getTime();
    expect(beforeSweep - actualCutoff).toBeGreaterThanOrEqual(cutoff30Days - 2000);
    expect(beforeSweep - actualCutoff).toBeLessThanOrEqual(cutoff30Days + 2000);

    const revokedClause = orClauses.find((c: any) => c.status === 'REVOKED');
    expect(revokedClause).toBeDefined();
  });

  it('honors configurable CREDENTIAL_RETENTION_DAYS environment variable', async () => {
    process.env.CREDENTIAL_RETENTION_DAYS = '14';
    const beforeSweep = Date.now();
    await service.sweep();

    expect(mockPrisma.visitorPassCredential.deleteMany).toHaveBeenCalledTimes(1);
    const callArg = mockPrisma.visitorPassCredential.deleteMany.mock.calls[0][0];
    const expiredClause = callArg.where.pass.OR.find((c: any) => c.status === 'EXPIRED');
    const cutoff14Days = 14 * 24 * 3600 * 1000;
    const actualCutoff = new Date(expiredClause.validUntil.lt).getTime();
    expect(beforeSweep - actualCutoff).toBeGreaterThanOrEqual(cutoff14Days - 2000);
    expect(beforeSweep - actualCutoff).toBeLessThanOrEqual(cutoff14Days + 2000);
  });

  it('covers EXHAUSTED passes with validUntil older than cutoff during credential purge', async () => {
    const beforeSweep = Date.now();
    await service.sweep();

    expect(mockPrisma.visitorPassCredential.deleteMany).toHaveBeenCalledTimes(1);
    const callArg = mockPrisma.visitorPassCredential.deleteMany.mock.calls[0][0];
    const orClauses = callArg.where.pass.OR;
    const exhaustedClause = orClauses.find((c: any) => c.status === 'EXHAUSTED');
    expect(exhaustedClause).toBeDefined();
    expect(exhaustedClause.validUntil).toBeDefined();
    const cutoff30Days = 30 * 24 * 3600 * 1000;
    const actualCutoff = new Date(exhaustedClause.validUntil.lt).getTime();
    expect(beforeSweep - actualCutoff).toBeGreaterThanOrEqual(cutoff30Days - 2000);
    expect(beforeSweep - actualCutoff).toBeLessThanOrEqual(cutoff30Days + 2000);
  });

  it('validates CREDENTIAL_RETENTION_DAYS as positive integer defaulting to 30', () => {
    resetEnvCacheForTests();
    delete process.env.CREDENTIAL_RETENTION_DAYS;
    expect(loadEnv().credentialRetentionDays).toBe(30);

    resetEnvCacheForTests();
    process.env.CREDENTIAL_RETENTION_DAYS = '60';
    expect(loadEnv().credentialRetentionDays).toBe(60);

    resetEnvCacheForTests();
    process.env.CREDENTIAL_RETENTION_DAYS = '  45  ';
    expect(loadEnv().credentialRetentionDays).toBe(45);

    resetEnvCacheForTests();
    process.env.CREDENTIAL_RETENTION_DAYS = '0';
    expect(() => loadEnv()).toThrow('CREDENTIAL_RETENTION_DAYS must be a positive integer');

    resetEnvCacheForTests();
    process.env.CREDENTIAL_RETENTION_DAYS = 'invalid-number';
    expect(() => loadEnv()).toThrow('CREDENTIAL_RETENTION_DAYS must be a positive integer');

    resetEnvCacheForTests();
    process.env.CREDENTIAL_RETENTION_DAYS = '30.5';
    expect(() => loadEnv()).toThrow('CREDENTIAL_RETENTION_DAYS must be a positive integer');

    resetEnvCacheForTests();
    process.env.CREDENTIAL_RETENTION_DAYS = '30days';
    expect(() => loadEnv()).toThrow('CREDENTIAL_RETENTION_DAYS must be a positive integer');

    resetEnvCacheForTests();
    process.env.CREDENTIAL_RETENTION_DAYS = '-5';
    expect(() => loadEnv()).toThrow('CREDENTIAL_RETENTION_DAYS must be a positive integer');
  });

  it('clears pin from every notification older than 24 hours in one set-based update', async () => {
    const beforeSweep = Date.now();

    await service.sweep();

    const pinScrub = mockPrisma.$executeRaw.mock.calls.find(([strings]: [TemplateStringsArray]) =>
      strings.join('?').includes('UPDATE "Notification" SET payload = payload - \'pin\''),
    );
    expect(pinScrub).toBeDefined();
    // No row cap: the old take: 500 batch re-read the same rows and never reached the rest.
    expect(pinScrub[0].join('?')).not.toMatch(/LIMIT/i);
    expect(pinScrub[0].join('?')).toContain("payload ? 'pin'");
    // The visitor's QR pass link carries the QR token and is scrubbed with the PIN.
    expect(pinScrub[0].join('?')).toContain("- 'passUrl'");

    const cutoffTime = (pinScrub[1] as Date).getTime();
    const cutoff24Hours = 24 * 3600 * 1000;
    expect(beforeSweep - cutoffTime).toBeGreaterThanOrEqual(cutoff24Hours - 2000);
    expect(beforeSweep - cutoffTime).toBeLessThanOrEqual(cutoff24Hours + 2000);
  });

  describe('DPDP retention cutoffs with fake clocks', () => {
    it('uses configurable cutoffs for visitors/passes (180d), events (365d), sessions (7d) and idempotency (0d)', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2028-07-01T12:00:00Z'));
      mockPrisma.visitorPass.findMany
        .mockResolvedValueOnce([]) // exhausted active passes check
        .mockResolvedValueOnce([{ id: 'pass-old-1' }]); // expired passes past 180d

      await service.sweep();

      // Visitors & passes: 180 days before 2028-07-01T12:00:00Z = 2028-01-03T12:00:00Z
      expect(mockPrisma.visitor.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            createdAt: { lt: new Date('2028-01-03T12:00:00.000Z') },
          }),
        }),
      );
      expect(mockPrisma.accessEvent.updateMany).toHaveBeenCalledWith({
        where: { passId: { in: ['pass-old-1'] } },
        data: { passId: null },
      });
      expect(mockPrisma.visitorPassUse.deleteMany).toHaveBeenCalledWith({
        where: { passId: { in: ['pass-old-1'] } },
      });
      expect(mockPrisma.visitorPass.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['pass-old-1'] } },
      });

      // Events: 365 days before 2028-07-01T12:00:00Z = 2027-07-02T12:00:00Z
      expect(mockPrisma.deviceEvent.updateMany).toHaveBeenCalledWith({
        where: { anonymizedAt: null, occurredAt: { lt: new Date('2027-07-02T12:00:00.000Z') } },
        data: { payload: {}, anonymizedAt: new Date('2028-07-01T12:00:00.000Z') },
      });
      expect(mockPrisma.accessEvent.deleteMany).toHaveBeenCalledWith({
        where: { requestedAt: { lt: new Date('2027-07-02T12:00:00.000Z') } },
      });
      expect(mockPrisma.biometricEventReceipt.deleteMany).toHaveBeenCalledWith({
        where: { createdAt: { lt: new Date('2027-07-02T12:00:00.000Z') } },
      });
      const rollupSql = mockPrisma.$executeRaw.mock.calls.find(([strings]: [TemplateStringsArray]) =>
        strings.join('?').includes('INSERT INTO "AccessEventDailyTotal"'),
      );
      expect(rollupSql).toBeDefined();
      expect(rollupSql[1]).toEqual(new Date('2027-07-02T12:00:00.000Z'));

      // Sessions (7d) & Idempotency (0d)
      expect(mockPrisma.session.deleteMany).toHaveBeenCalledWith({
        where: {
          OR: [
            { expiresAt: { lt: new Date('2028-06-24T12:00:00.000Z') } },
            { revokedAt: { lt: new Date('2028-06-24T12:00:00.000Z') } },
          ],
        },
      });
      expect(mockPrisma.idempotencyRecord.deleteMany).toHaveBeenCalledWith({
        where: { expiresAt: { lt: new Date('2028-07-01T12:00:00.000Z') } },
      });
    });

    it('honors custom VISITOR_RETENTION_DAYS, EVENT_RETENTION_DAYS, EXPIRED_SESSION_RETENTION_DAYS and EXPIRED_IDEMPOTENCY_RETENTION_DAYS', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2028-07-01T12:00:00Z'));
      process.env.VISITOR_RETENTION_DAYS = '90';
      process.env.EVENT_RETENTION_DAYS = '30';
      process.env.EXPIRED_SESSION_RETENTION_DAYS = '1';
      process.env.EXPIRED_IDEMPOTENCY_RETENTION_DAYS = '2';
      resetEnvCacheForTests();

      await service.sweep();

      expect(mockPrisma.visitor.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ createdAt: { lt: new Date('2028-04-02T12:00:00.000Z') } }),
        }),
      );
      expect(mockPrisma.deviceEvent.updateMany).toHaveBeenCalledWith({
        where: { anonymizedAt: null, occurredAt: { lt: new Date('2028-06-01T12:00:00.000Z') } },
        data: { payload: {}, anonymizedAt: new Date('2028-07-01T12:00:00.000Z') },
      });
      expect(mockPrisma.session.deleteMany).toHaveBeenCalledWith({
        where: {
          OR: [
            { expiresAt: { lt: new Date('2028-06-30T12:00:00.000Z') } },
            { revokedAt: { lt: new Date('2028-06-30T12:00:00.000Z') } },
          ],
        },
      });
      expect(mockPrisma.idempotencyRecord.deleteMany).toHaveBeenCalledWith({
        where: { expiresAt: { lt: new Date('2028-06-29T12:00:00.000Z') } },
      });
    });

    it('removes biometrics when consent is withdrawn or society membership ended', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2028-07-01T12:00:00Z'));
      mockPrisma.$queryRaw.mockResolvedValueOnce([{ societyId: 'soc-1', userId: 'user-1' }]);
      mockPrisma.biometricIdentity.findUnique.mockResolvedValueOnce({ id: 'bio-1', deviceUserId: '101' });
      mockPrisma.device.findMany.mockResolvedValueOnce([{ id: 'dev-1' }]);

      await service.sweep();

      expect(mockPrisma.biometricTemplate.deleteMany).toHaveBeenCalledWith({ where: { societyId: 'soc-1', userId: 'user-1' } });
      expect(mockPrisma.retiredBiometricIdentity.createMany).toHaveBeenCalledWith({
        data: [{ societyId: 'soc-1', deviceUserId: '101' }],
        skipDuplicates: true,
      });
      expect(mockPrisma.deviceSyncCommand.createMany).toHaveBeenCalledWith({
        data: [{ deviceId: 'dev-1', kind: 'DELETE_USER', payload: { deviceUserId: '101' } }],
      });
      expect(mockPrisma.biometricIdentity.delete).toHaveBeenCalledWith({ where: { id: 'bio-1' } });
    });
  });
});
