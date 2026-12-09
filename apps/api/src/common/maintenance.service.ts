import { gateCommandOutcomes } from './metrics';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { runWithRlsBypass } from './rls-context';
import { getEnv } from '../config';
import { BiometricsService } from '../devices/biometrics.service';
import { lockBiometricSociety, removeBiometrics } from '../privacy/biometric-privacy';
import { retentionCutoffs, TOMBSTONE } from '../privacy/privacy-policy';

/** Batches per table per pass. A larger backlog drains over successive 15 s sweeps. */
const MAX_PURGE_BATCHES = 10;

interface AgedTable {
  table: string;
  /** Indexed timestamp the retention window is measured on. */
  column: string;
  /** Extra guard so live rows are never purged, however old. */
  keep?: string;
  days: (env: ReturnType<typeof getEnv>) => number;
}

/** Fixed identifiers only: these are interpolated into SQL, never user input. */
const AGED_TABLES: readonly AgedTable[] = [
  { table: 'DeviceHealthLog', column: 'recordedAt', days: (env) => env.deviceHealthRetentionDays },
  { table: 'Notification', column: 'createdAt', keep: `"status" <> 'PENDING'`, days: (env) => env.notificationRetentionDays },
  { table: 'GateCommand', column: 'issuedAt', keep: `"status" NOT IN ('ISSUED', 'ACKNOWLEDGED')`, days: (env) => env.gateCommandRetentionDays },
  { table: 'SecurityAlert', column: 'createdAt', days: (env) => env.securityAlertRetentionDays },
  { table: 'AuditLog', column: 'createdAt', days: (env) => env.auditLogRetentionDays },
];

/** Postgres has no DELETE ... LIMIT; the subselect bounds the batch and SKIP LOCKED lets replicas share it. */
function purgeBatchSql({ table, column, keep }: AgedTable): string {
  return `DELETE FROM "${table}" WHERE id IN (
    SELECT id FROM "${table}" WHERE "${column}" < $1${keep ? ` AND ${keep}` : ''}
    ORDER BY "${column}" LIMIT $2 FOR UPDATE SKIP LOCKED)`;
}

/**
 * Small, bounded maintenance loop for a pilot deployment. It never opens a
 * gate; it only advances persisted state that is already past its deadline.
 * In a multi-replica production deployment this should move to BullMQ with a
 * distributed lock; the conditional updates here are idempotent.
 */
@Injectable()
export class MaintenanceService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MaintenanceService.name);
  private timer: NodeJS.Timeout | null = null;
  /** The pass in progress, and at most one queued pass for callers that arrived during it. */
  private current: Promise<void> | null = null;
  private next: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly biometrics?: BiometricsService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.sweep(), 15_000);
    this.timer.unref?.();
    setTimeout(() => void this.sweep(), 2_000).unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Passes never overlap. A call during a pass resolves after a fresh pass that starts once the
   * current one ends, so it covers rows written after that pass began; concurrent callers share it.
   */
  sweep(): Promise<void> {
    if (!this.current) return this.start();
    this.next ??= this.current.then(() => {
      this.next = null;
      return this.start();
    });
    return this.next;
  }

  /** Expiry and retention span every society, so the sweep runs as an RLS bypass. */
  private start(): Promise<void> {
    const pass = runWithRlsBypass('MAINTENANCE_SWEEP', () => this.sweepAllSocieties()).finally(() => {
      if (this.current === pass) this.current = null;
    });
    this.current = pass;
    return pass;
  }

  private async sweepAllSocieties(): Promise<void> {
    try {
      const now = new Date();
      const expiredCommands = await this.prisma.gateCommand.updateMany({
        where: { status: { in: ['ISSUED', 'ACKNOWLEDGED'] }, expiresAt: { lt: now } },
        data: { status: 'EXPIRED' },
      });
      gateCommandOutcomes.labels('expired').inc(expiredCommands.count);
      if (expiredCommands.count > 0) {
        try {
          await this.prisma.securityAlert.create({
            data: {
              severity: 'INFO',
              type: 'GATE_COMMANDS_EXPIRED',
              detail: { count: expiredCommands.count, sweptAt: now.toISOString() } as never,
            },
          });
        } catch (alertError) {
          this.logger.warn(`Failed to create security alert for expired gate commands: ${String(alertError)}`);
        }
      }

      await this.prisma.visitorPass.updateMany({
        where: { status: 'ACTIVE', validUntil: { lt: now } },
        data: { status: 'EXPIRED' },
      });

      // Prisma cannot compare two columns in updateMany, so this one is raw SQL.
      await this.prisma.$executeRaw`
        UPDATE "VisitorPass" SET status = 'EXHAUSTED'
        WHERE status = 'ACTIVE' AND "usedCount" >= "maxUses"
      `;
      const env = getEnv();
      const cutoffs = retentionCutoffs(now, env);

      // India DPDP Act 2023: anonymize visitor records past the retention window
      await this.prisma.visitor.updateMany({
        where: {
          createdAt: { lt: cutoffs.visitors },
          name: { notIn: ['ANONYMIZED_VISITOR', TOMBSTONE] },
          // Visitor rows are reused across visits; keep anyone with a pass still inside the window.
          passes: { none: { validUntil: { gte: cutoffs.visitors } } },
        },
        data: {
          name: 'ANONYMIZED_VISITOR',
          phone: null,
        },
      });

      // Purge expired/exhausted/revoked visitor passes past the retention window (default 180 days)
      const expiredPasses = await this.prisma.visitorPass.findMany({
        where: {
          OR: [
            { status: { in: ['EXPIRED', 'EXHAUSTED'] }, validUntil: { lt: cutoffs.visitors } },
            {
              status: 'REVOKED',
              OR: [
                { revokedAt: { lt: cutoffs.visitors } },
                { revokedAt: null, validUntil: { lt: cutoffs.visitors } },
              ],
            },
          ],
        },
        select: { id: true },
        take: 500,
      });
      if (expiredPasses.length > 0) {
        const expiredPassIds = expiredPasses.map((pass) => pass.id);
        await this.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('societyos.dpdp_redaction', 'on', true)`;
          await tx.accessEvent.updateMany({
            where: { passId: { in: expiredPassIds } },
            data: { passId: null },
          });
          await tx.visitorPassUse.deleteMany({
            where: { passId: { in: expiredPassIds } },
          });
          await tx.visitorPass.deleteMany({
            where: { id: { in: expiredPassIds } },
          });
        });
      }

      // Delete credentials of passes expired, exhausted, or revoked more than N days ago (default 30)
      const credCutoff = new Date(now.getTime() - env.credentialRetentionDays * 24 * 3600 * 1000);
      await this.prisma.visitorPassCredential.deleteMany({
        where: {
          pass: {
            OR: [
              { status: 'EXPIRED', validUntil: { lt: credCutoff } },
              { status: 'EXHAUSTED', validUntil: { lt: credCutoff } },
              { status: 'REVOKED', revokedAt: { lt: credCutoff } },
            ],
          },
        },
      });

      // Anonymize device events and roll up/purge access events past the event retention window (default 365 days)
      await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('societyos.dpdp_redaction', 'on', true)`;
        await tx.deviceEvent.updateMany({
          where: { anonymizedAt: null, occurredAt: { lt: cutoffs.events } },
          data: { payload: {}, anonymizedAt: now },
        });
        await tx.$executeRaw`
          INSERT INTO "AccessEventDailyTotal" ("societyId", day, decision, count)
          SELECT "societyId", DATE_TRUNC('day', "requestedAt")::date, decision, COUNT(*)::bigint
          FROM "AccessEvent"
          WHERE "requestedAt" < ${cutoffs.events}
          GROUP BY "societyId", DATE_TRUNC('day', "requestedAt")::date, decision
          ON CONFLICT ("societyId", day, decision)
          DO UPDATE SET count = "AccessEventDailyTotal".count + EXCLUDED.count`;
        await tx.accessEvent.deleteMany({ where: { requestedAt: { lt: cutoffs.events } } });
        await tx.biometricEventReceipt.deleteMany({ where: { createdAt: { lt: cutoffs.events } } });
      });

      await this.prisma.idempotencyRecord.deleteMany({ where: { expiresAt: { lt: cutoffs.idempotency } } });
      await this.prisma.session.deleteMany({
        where: {
          OR: [
            { expiresAt: { lt: cutoffs.sessions } },
            { revokedAt: { lt: cutoffs.sessions } },
          ],
        },
      });

      // Remove biometric templates and terminal IDs when consent is withdrawn or membership ends
      const staleBiometrics = await this.prisma.$queryRaw<{ societyId: string; userId: string }[]>`
        SELECT DISTINCT b."societyId", b."userId"
        FROM (
          SELECT society_id AS "societyId", user_id AS "userId" FROM biometric_templates
          UNION
          SELECT "societyId", "userId" FROM "BiometricIdentity"
        ) b
        WHERE EXISTS (
          SELECT 1 FROM "BiometricConsent" c
          WHERE c."societyId" = b."societyId" AND c."userId" = b."userId" AND c."withdrawnAt" IS NOT NULL
        )
        OR NOT EXISTS (
          SELECT 1 FROM "SocietyMembership" m
          WHERE m."societyId" = b."societyId" AND m."userId" = b."userId" AND m.status = 'ACTIVE'
        )
        OR NOT EXISTS (
          SELECT 1 FROM "ResidentFlatMembership" f
          JOIN "Flat" fl ON fl.id = f."flatId"
          JOIN "Building" bl ON bl.id = fl."buildingId"
          WHERE bl."societyId" = b."societyId" AND f."userId" = b."userId" AND f."endedAt" IS NULL
        )
        ORDER BY 1, 2
        LIMIT 200`;
      for (const { societyId, userId } of staleBiometrics) {
        await this.prisma.$transaction(async (tx) => {
          await lockBiometricSociety(tx, societyId);
          await removeBiometrics(tx, societyId, userId, now);
        });
        // The gate matches templates from memory; drop them only once the deletion is committed.
        this.biometrics?.evictUser(societyId, userId);
      }

      // Remove PIN and QR pass link from notifications older than 24 hours (no plaintext credentials).
      // One set-based statement: a capped, unfiltered batch re-read the same rows every sweep
      // and never reached older notifications that still held a PIN. The "payload ? ..." predicate
      // must stay identical to the partial index Notification_credential_scrub_idx.
      const notifCutoff = new Date(now.getTime() - 24 * 3600 * 1000);
      await this.prisma.$executeRaw`
        UPDATE "Notification" SET payload = payload - 'pin' - 'passUrl'
        WHERE "createdAt" < ${notifCutoff} AND jsonb_typeof(payload) = 'object'
          AND (payload ? 'pin' OR payload ? 'passUrl')`;
    } catch (error) {
      this.logger.warn(`Maintenance sweep failed: ${String(error)}`);
    }
    await this.purgeAgedRows(new Date());
  }

  /** Age-based retention of append-only tables. Own error handling: it must not stall, or be stalled by, expiry work. */
  private async purgeAgedRows(now: Date): Promise<void> {
    const env = getEnv();
    for (const spec of AGED_TABLES) {
      const days = spec.days(env);
      if (days === 0) continue; // 0 keeps the rows forever
      const cutoff = new Date(now.getTime() - days * 86_400_000);
      try {
        for (let batch = 0; batch < MAX_PURGE_BATCHES; batch += 1) {
          const deleted = await this.prisma.$executeRawUnsafe(purgeBatchSql(spec), cutoff, env.retentionDeleteBatchSize);
          if (deleted < env.retentionDeleteBatchSize) break;
        }
      } catch (error) {
        this.logger.warn(`Retention purge of ${spec.table} failed: ${String(error)}`);
      }
    }
  }
}
