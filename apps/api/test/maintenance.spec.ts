import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { MaintenanceService } from '../src/common/maintenance.service';
import { loadEnv, resetEnvCacheForTests } from '../src/config/env';

const AGE_RETENTION_VARS = [
  'DEVICE_HEALTH_RETENTION_DAYS',
  'NOTIFICATION_RETENTION_DAYS',
  'GATE_COMMAND_RETENTION_DAYS',
  'SECURITY_ALERT_RETENTION_DAYS',
  'AUDIT_LOG_RETENTION_DAYS',
  'RETENTION_DELETE_BATCH_SIZE',
] as const;

describe('MaintenanceService', () => {
  let mockPrisma: any;
  let service: MaintenanceService;
  let biometrics: { evictUser: jest.Mock };

  beforeEach(() => {
    delete process.env.CREDENTIAL_RETENTION_DAYS;
    delete process.env.VISITOR_RETENTION_DAYS;
    delete process.env.EVENT_RETENTION_DAYS;
    delete process.env.EXPIRED_SESSION_RETENTION_DAYS;
    delete process.env.EXPIRED_IDEMPOTENCY_RETENTION_DAYS;
    for (const key of AGE_RETENTION_VARS) delete process.env[key];
    resetEnvCacheForTests();
    mockPrisma = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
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
    biometrics = { evictUser: jest.fn() };
    service = new MaintenanceService(mockPrisma, biometrics as any);
  });

  afterEach(() => {
    jest.useRealTimers();
    delete process.env.CREDENTIAL_RETENTION_DAYS;
    delete process.env.VISITOR_RETENTION_DAYS;
    delete process.env.EVENT_RETENTION_DAYS;
    delete process.env.EXPIRED_SESSION_RETENTION_DAYS;
    delete process.env.EXPIRED_IDEMPOTENCY_RETENTION_DAYS;
    for (const key of AGE_RETENTION_VARS) delete process.env[key];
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

  it('marks every exhausted pass with one set-based UPDATE instead of scanning a page of rows', async () => {
    await service.sweep();

    const statements = mockPrisma.$executeRaw.mock.calls.map(([sql]: [TemplateStringsArray]) => sql.join('?'));
    const update = statements.find((sql: string) => sql.includes('"VisitorPass"') && sql.includes('EXHAUSTED'));
    expect(update).toMatch(/status = 'ACTIVE'/);
    expect(update).toMatch(/"usedCount" >= "maxUses"/);
    expect(mockPrisma.visitorPass.findMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { status: 'ACTIVE' } }),
    );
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

  describe('credential scrub of notifications', () => {
    const migrationsDir = join(__dirname, '../prisma/migrations');
    const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim();

    it('is served by a partial index that only holds rows still carrying a pin or pass link', () => {
      const migration = readdirSync(migrationsDir)
        .map((dir) => join(migrationsDir, dir, 'migration.sql'))
        .filter((path) => { try { return readFileSync(path, 'utf8').includes('Notification_credential_scrub_idx'); } catch { return false; } });
      expect(migration).toHaveLength(1);
      const ddl = normalize(readFileSync(migration[0], 'utf8').replace(/--.*$/gm, ''));
      const predicate = /ON "Notification"\s*\("createdAt"\) WHERE (.+);$/.exec(ddl)?.[1];
      expect(predicate).toBeDefined();
      // One statement, so CREATE INDEX CONCURRENTLY is allowed.
      expect(ddl.match(/;/g)).toHaveLength(1);
      expect(ddl).toContain('CREATE INDEX CONCURRENTLY');

      return service.sweep().then(() => {
        const scrub = mockPrisma.$executeRaw.mock.calls.find(([strings]: [TemplateStringsArray]) =>
          strings.join('?').includes('UPDATE "Notification" SET payload'),
        );
        // Postgres only uses a partial index when the query repeats its predicate. Sent and failed rows
        // have their pin/passUrl removed by the outbox drain, so they are not in the index and the
        // sweep never reads them.
        expect(normalize(scrub[0].join('?'))).toContain(predicate);
      });
    });
  });

  describe('age-based retention of unbounded tables', () => {
    const NOW = new Date('2028-07-01T12:00:00Z');
    const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
    type Call = { sql: string; cutoff: Date; batch: number };
    const purgeCalls = (): Call[] =>
      mockPrisma.$executeRawUnsafe.mock.calls.map(([sql, cutoff, batch]: [string, Date, number]) => ({ sql, cutoff, batch }));
    const forTable = (table: string) => purgeCalls().filter((call) => call.sql.includes(`FROM "${table}"`));

    it('deletes DeviceHealthLog, Notification, GateCommand, SecurityAlert and AuditLog past their default windows', async () => {
      jest.useFakeTimers().setSystemTime(NOW);

      await service.sweep();

      expect(forTable('DeviceHealthLog').map((c) => c.cutoff)).toEqual([daysAgo(30)]);
      expect(forTable('Notification').map((c) => c.cutoff)).toEqual([daysAgo(90)]);
      expect(forTable('GateCommand').map((c) => c.cutoff)).toEqual([daysAgo(180)]);
      expect(forTable('SecurityAlert').map((c) => c.cutoff)).toEqual([daysAgo(365)]);
      expect(forTable('AuditLog').map((c) => c.cutoff)).toEqual([daysAgo(365)]);
    });

    it('never issues an unbounded DELETE: each batch is limited, ordered by the indexed column and skips locked rows', async () => {
      await service.sweep();

      expect(purgeCalls()).toHaveLength(5);
      for (const { sql, batch } of purgeCalls()) {
        expect(sql).toMatch(/LIMIT \$2/);
        expect(sql).toMatch(/ORDER BY "(recordedAt|createdAt|issuedAt)"/);
        expect(sql).toContain('FOR UPDATE SKIP LOCKED');
        expect(batch).toBe(1000);
      }
    });

    it('does not purge live rows: pending notifications and unfinished gate commands are kept', async () => {
      await service.sweep();

      expect(forTable('Notification')[0].sql).toContain(`"status" <> 'PENDING'`);
      expect(forTable('GateCommand')[0].sql).toContain(`"status" NOT IN ('ISSUED', 'ACKNOWLEDGED')`);
    });

    it('keeps looping while a batch comes back full, stops at a partial batch, and caps work per sweep', async () => {
      process.env.RETENTION_DELETE_BATCH_SIZE = '100';
      resetEnvCacheForTests();
      mockPrisma.$executeRawUnsafe.mockImplementation(async (sql: string) => {
        if (sql.includes('"DeviceHealthLog"')) return 100; // backlog never drains
        if (sql.includes('"AuditLog"')) return mockPrisma.$executeRawUnsafe.mock.calls.filter(([s]: [string]) => s.includes('"AuditLog"')).length < 3 ? 100 : 7;
        return 0;
      });

      await service.sweep();

      expect(forTable('AuditLog')).toHaveLength(3);
      expect(forTable('DeviceHealthLog')).toHaveLength(10);
      expect(forTable('Notification')).toHaveLength(1);
      expect(forTable('DeviceHealthLog').every((c) => c.batch === 100)).toBe(true);
    });

    it('keeps AuditLog forever when AUDIT_LOG_RETENTION_DAYS=0 but still purges the other tables', async () => {
      process.env.AUDIT_LOG_RETENTION_DAYS = '0';
      resetEnvCacheForTests();

      await service.sweep();

      expect(forTable('AuditLog')).toHaveLength(0);
      expect(forTable('DeviceHealthLog')).toHaveLength(1);
    });

    it('honours per-table env overrides', async () => {
      jest.useFakeTimers().setSystemTime(NOW);
      process.env.DEVICE_HEALTH_RETENTION_DAYS = '7';
      process.env.NOTIFICATION_RETENTION_DAYS = '14';
      resetEnvCacheForTests();

      await service.sweep();

      expect(forTable('DeviceHealthLog')[0].cutoff).toEqual(daysAgo(7));
      expect(forTable('Notification')[0].cutoff).toEqual(daysAgo(14));
    });

    it('a failure purging one table does not stop the others or fail the sweep', async () => {
      mockPrisma.$executeRawUnsafe.mockImplementation(async (sql: string) => {
        if (sql.includes('"DeviceHealthLog"')) throw new Error('lock timeout');
        return 0;
      });

      await expect(service.sweep()).resolves.toBeUndefined();

      expect(forTable('AuditLog')).toHaveLength(1);
      expect(forTable('Notification')).toHaveLength(1);
    });

    it('validates the retention env vars', () => {
      for (const key of AGE_RETENTION_VARS.filter((name) => name !== 'RETENTION_DELETE_BATCH_SIZE')) {
        resetEnvCacheForTests();
        process.env[key] = '36501';
        expect(() => loadEnv()).toThrow(`${key} must be an integer between 0 and 36500`);
        resetEnvCacheForTests();
        process.env[key] = '1.5';
        expect(() => loadEnv()).toThrow(key);
        resetEnvCacheForTests();
        process.env[key] = '0';
        expect(() => loadEnv()).not.toThrow();
        delete process.env[key];
      }
      for (const bad of ['99', '10001', 'abc', '0']) {
        resetEnvCacheForTests();
        process.env.RETENTION_DELETE_BATCH_SIZE = bad;
        expect(() => loadEnv()).toThrow('RETENTION_DELETE_BATCH_SIZE must be an integer between 100 and 10000');
      }
      resetEnvCacheForTests();
      delete process.env.RETENTION_DELETE_BATCH_SIZE;
      expect(loadEnv()).toMatchObject({
        deviceHealthRetentionDays: 30,
        notificationRetentionDays: 90,
        gateCommandRetentionDays: 180,
        securityAlertRetentionDays: 365,
        auditLogRetentionDays: 365,
        retentionDeleteBatchSize: 1000,
      });
    });
  });

  describe('DPDP retention cutoffs with fake clocks', () => {
    it('uses configurable cutoffs for visitors/passes (180d), events (365d), sessions (7d) and idempotency (0d)', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2028-07-01T12:00:00Z'));
      mockPrisma.visitorPass.findMany.mockResolvedValueOnce([{ id: 'pass-old-1' }]); // expired passes past 180d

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

    it('evicts cached templates of every user whose biometrics it removed, so they stop working at once', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([
        { societyId: 'soc-1', userId: 'user-1' },
        { societyId: 'soc-2', userId: 'user-2' },
      ]);

      await service.sweep();

      expect(biometrics.evictUser.mock.calls).toEqual([['soc-1', 'user-1'], ['soc-2', 'user-2']]);
    });

    it('keeps the cache when the removal did not commit', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([{ societyId: 'soc-1', userId: 'user-1' }]);
      mockPrisma.biometricTemplate.deleteMany.mockRejectedValueOnce(new Error('db down'));

      await service.sweep();

      expect(biometrics.evictUser).not.toHaveBeenCalled();
    });
  });
});
