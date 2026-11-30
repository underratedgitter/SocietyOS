import { Body, Controller, Get, Post, Req, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, IsUUID, Max, Min, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { DeviceAuthGuard } from './device-auth.guard';
import { AuthedRequest } from '../auth/jwt-auth.guard';
import { CredentialType, Prisma } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { AppException } from '../common/app.exception';
import { MqttService } from './mqtt.service';

const DEVICE_EVENT_TYPES = [
  'COMMAND_RECEIVED',
  'ACK',
  'STATE_CHANGED',
  'SENSOR',
  'HEARTBEAT',
  'TAMPER',
  'FAULT',
] as const;

type EdgeAlertType = 'EDGE_LOCAL_AUDIT_ERROR' | 'EDGE_LOCAL_OUTPUT_ERROR' | 'EDGE_CLOCK_ERROR' | 'EDGE_OFFLINE_EVENTS_REJECTED';
const EDGE_ALERT_INTERVAL_MS = 60 * 60_000;

/** Call under the device-sync transaction lock so concurrent health and replay requests share the throttle. */
async function recordEdgeAlerts(
  tx: Prisma.TransactionClient,
  deviceId: string,
  societyId: string,
  faults: ReadonlyMap<EdgeAlertType, Prisma.InputJsonObject>,
): Promise<void> {
  if (!faults.size) return;
  const recent = await tx.securityAlert.findMany({
    where: {
      societyId,
      type: { in: [...faults.keys()] },
      createdAt: { gte: new Date(Date.now() - EDGE_ALERT_INTERVAL_MS) },
      detail: { path: ['deviceId'], equals: deviceId },
    },
    select: { type: true },
  });
  const reported = new Set(recent.map(({ type }) => type));
  const data = [...faults].filter(([type]) => !reported.has(type)).map(([type, detail]) => ({
    societyId, type, severity: 'WARNING', detail: { ...detail, deviceId },
  }));
  if (data.length) await tx.securityAlert.createMany({ data });
}

export class QueuedOfflineEventDto {
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  sequence!: number;

  @IsUUID()
  accessPointId!: string;

  @IsString()
  credentialType!: string;

  @IsIn(['AUTHORIZED', 'DENIED'])
  decision!: 'AUTHORIZED' | 'DENIED';

  @IsString()
  reasonCode!: string;

  @IsString()
  timestamp!: string;

  @IsOptional()
  @IsString()
  passId?: string;

  @IsOptional()
  @IsString()
  credentialHash?: string;
}

export class SyncOfflineEventsDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => QueuedOfflineEventDto)
  events!: QueuedOfflineEventDto[];
}


export class DeviceHealthDto {
  @IsBoolean()
  online!: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  uptimeS?: number;

  @IsOptional()
  @IsInt()
  @Min(-150)
  @Max(0)
  rssi?: number;

  @IsOptional()
  @IsObject()
  meta?: Record<string, unknown>;
}

export class DeviceEventDto {
  @IsIn(DEVICE_EVENT_TYPES)
  type!: (typeof DEVICE_EVENT_TYPES)[number];

  @IsOptional()
  @IsUUID()
  accessPointId?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  sequence?: number;

  @IsObject()
  payload!: Record<string, unknown>;
}

@ApiTags('device-api')
@Controller('device-api')
@UseGuards(DeviceAuthGuard)
export class DeviceApiController {
  constructor(private readonly prisma: PrismaService, private readonly mqtt: MqttService) {}

  @Get('me')
  me(@Req() req: AuthedRequest) {
    return this.prisma.device.findUnique({
      where: { id: req.device!.id },
      select: {
        id: true,
        deviceUid: true,
        name: true,
        societyId: true,
        status: true,
        firmware: true,
        lastSeenAt: true,
        accessPoints: {
          include: { accessPoint: { select: { id: true, name: true, type: true, location: true } } },
        },
      },
    });
  }

  @Post('health')
  async health(@Req() req: AuthedRequest, @Body() dto: DeviceHealthDto) {
    const meta = dto.meta ?? {};
    const payloadSize = JSON.stringify(meta).length;
    if (payloadSize > 4096) throw AppException.unprocessable('PAYLOAD_TOO_LARGE', 'Health metadata is too large');
    const { id: deviceId, societyId } = req.device!;
    const faults = new Map<EdgeAlertType, Prisma.InputJsonObject>();
    if (meta.localAuditError === true) faults.set('EDGE_LOCAL_AUDIT_ERROR', {});
    if (meta.localOutputError === true) faults.set('EDGE_LOCAL_OUTPUT_ERROR', {});
    if (meta.clockError === true) faults.set('EDGE_CLOCK_ERROR', {});
    // The retained rejected count is telemetry only: it never returns to zero, so alerting on it would repeat hourly.
    // EDGE_OFFLINE_EVENTS_REJECTED is raised once, by sync-offline, when the cloud rejects events.
    await this.prisma.$transaction(async (tx) => {
      if (faults.size) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('device-sync'), hashtext(${deviceId}))`;
        await recordEdgeAlerts(tx, deviceId, societyId, faults);
      }
      await tx.deviceHealthLog.create({
        data: {
          deviceId,
          online: dto.online,
          uptimeS: dto.uptimeS,
          rssi: dto.rssi,
          meta: meta as Prisma.InputJsonObject,
        },
      });
      await tx.device.update({
        where: { id: deviceId },
        data: { lastSeenAt: new Date() },
      });
    });
    return { ok: true, serverTime: new Date().toISOString() };
  }

  @Post('events')
  async events(@Req() req: AuthedRequest, @Body() dto: DeviceEventDto) {
    if (JSON.stringify(dto.payload).length > 8192) {
      throw AppException.unprocessable('PAYLOAD_TOO_LARGE', 'Event payload is too large');
    }
    if (dto.accessPointId) {
      const link = await this.prisma.deviceAccessPoint.findUnique({
        where: {
          deviceId_accessPointId: {
            deviceId: req.device!.id,
            accessPointId: dto.accessPointId,
          },
        },
      });
      if (!link) throw AppException.forbidden('WRONG_ACCESS_POINT', 'Access point is not assigned to this device');
    }
    if (dto.sequence != null) {
      const existing = await this.prisma.deviceEvent.findFirst({
        where: { deviceId: req.device!.id, sequence: dto.sequence },
        select: { id: true },
      });
      if (existing) {
        await this.prisma.device.update({
          where: { id: req.device!.id },
          data: { lastSeenAt: new Date() },
        });
        return { ok: true, eventId: existing.id, duplicate: true };
      }
    }

    try {
      const event = await this.prisma.deviceEvent.create({
        data: {
          deviceId: req.device!.id,
          accessPointId: dto.accessPointId,
          type: dto.type,
          sequence: dto.sequence,
          payload: dto.payload as never,
        },
      });
      await this.prisma.device.update({
        where: { id: req.device!.id },
        data: { lastSeenAt: new Date() },
      });
      return { ok: true, eventId: event.id };
    } catch (err: unknown) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002' &&
        dto.sequence != null
      ) {
        const existing = await this.prisma.deviceEvent.findFirst({
          where: { deviceId: req.device!.id, sequence: dto.sequence },
          select: { id: true },
        });
        return { ok: true, eventId: existing?.id, duplicate: true };
      }
      throw err;
    }
  }

  @Post('sync-offline')
  async syncOffline(@Req() req: AuthedRequest, @Body() dto: SyncOfflineEventsDto) {
    if (!dto.events || !Array.isArray(dto.events)) {
      throw AppException.badRequest('INVALID_PAYLOAD', 'events must be an array');
    }
    if (dto.events.length > 500) {
      throw AppException.unprocessable('BATCH_TOO_LARGE', 'Maximum 500 events per batch');
    }

    const deviceId = req.device!.id;
    const societyId = req.device!.societyId;

    const apIds = Array.from(new Set(dto.events.map((e) => e.accessPointId)));
    const validAps = await this.prisma.accessPoint.findMany({
      where: {
        id: { in: apIds },
        societyId,
        devices: { some: { deviceId } },
      },
      select: { id: true },
    });
    const validApSet = new Set(validAps.map((ap) => ap.id));

    let syncedCount = 0;
    let duplicateCount = 0;
    const rejectedSequences: number[] = [];
    const faults = new Map<EdgeAlertType, Prisma.InputJsonObject>();
    const now = new Date();
    const seenSequencesInBatch = new Set<number>();

    await this.prisma.$transaction(async (tx) => {
      // Serialize offline event ingestion for this device using advisory lock
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('device-sync'), hashtext(${deviceId}))`;

      const batchSeqs = dto.events.map((e) => e.sequence).filter((s): s is number => s != null);
      const existingInDb =
        batchSeqs.length > 0
          ? await tx.deviceEvent.findMany({
              where: { deviceId, sequence: { in: batchSeqs } },
              select: { sequence: true },
            })
          : [];
      const dbSeqSet = new Set(existingInDb.map((e) => e.sequence));

      for (const ev of dto.events) {
        // A committed sequence remains acknowledged even after its access point is unassigned.
        if (dbSeqSet.has(ev.sequence)) {
          duplicateCount++;
          continue;
        }
        if (!validApSet.has(ev.accessPointId)) {
          rejectedSequences.push(ev.sequence);
          continue;
        }

        // Replay / duplicate prevention by sequence within batch and database
        if (ev.sequence != null) {
          if (seenSequencesInBatch.has(ev.sequence)) {
            duplicateCount++;
            continue;
          }
          seenSequencesInBatch.add(ev.sequence);
        }

        // Additional sequence check if sequence exists
        if (ev.sequence != null) {
          const existing = await tx.deviceEvent.findFirst({
            where: {
              deviceId,
              sequence: ev.sequence,
            },
            select: { id: true },
          });
          if (existing) {
            duplicateCount++;
            continue;
          }
        }

        const credType: CredentialType | null =
          ev.credentialType === 'PIN' || ev.credentialType === 'QR' ? ev.credentialType : null;
        const requestedAt = new Date(ev.timestamp);
        const invalidTimestamp = Number.isNaN(requestedAt.getTime());
        const driftMs = invalidTimestamp ? 0 : requestedAt.getTime() - now.getTime();
        // Clamp future drift for ledger chronology. Older timestamps may be legitimate buffered events.
        const validTime = invalidTimestamp || driftMs > 60_000 ? now : requestedAt;
        const clockDriftDetected = invalidTimestamp || driftMs > 60_000 || driftMs < -30 * 86400_000;

        // Atomically reserve the device event sequence BEFORE creating access events or updating pass usage
        await tx.$executeRaw`SAVEPOINT dev_ev_ins`;
        try {
          await tx.deviceEvent.create({
            data: {
              deviceId,
              accessPointId: ev.accessPointId,
              type: 'ACK',
              sequence: ev.sequence,
              payload: {
                offlineSequence: ev.sequence,
                decision: ev.decision,
                reasonCode: ev.reasonCode,
                source: 'OFFLINE_CONTROLLER_SYNC',
                clockDriftDetected,
              } as never,
            },
          });
          await tx.$executeRaw`RELEASE SAVEPOINT dev_ev_ins`;
        } catch (err: unknown) {
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT dev_ev_ins`;
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            duplicateCount++;
            continue;
          }
          throw err;
        }

        const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        let passId = ev.passId;
        if (!passId && ev.credentialHash) {
          const cred = await tx.visitorPassCredential.findFirst({
            where: { credentialHash: ev.credentialHash, pass: { societyId } },
            select: { passId: true },
          });
          if (cred) passId = cred.passId;
        }
        const candidatePassId = passId && UUID_REGEX.test(passId) ? passId : undefined;

        // passId is device-supplied: only accept passes owned by the device's own society,
        // otherwise a device could consume or exhaust another tenant's passes.
        let ownedPass: { id: string; usedCount: number; maxUses: number; status: string } | null = null;
        if (candidatePassId) {
          const pass = await tx.visitorPass.findUnique({
            where: { id: candidatePassId },
            select: { id: true, societyId: true, usedCount: true, maxUses: true, status: true },
          });
          if (pass && pass.societyId === societyId) ownedPass = pass;
        }
        const validPassId = ownedPass?.id;

        await tx.accessEvent.create({
          data: {
            societyId,
            accessPointId: ev.accessPointId,
            deviceId,
            passId: validPassId,
            decision: ev.decision,
            reasonCode: ev.reasonCode,
            source: 'OFFLINE_EDGE_CONTROLLER',
            credentialType: credType,
            requestedAt: validTime,
            meta: {
              offlineSequence: ev.sequence,
              rawCredentialType: ev.credentialType,
              resyncedAt: now.toISOString(),
              reportedTimestamp: ev.timestamp,
              clockDriftDetected,
              driftMs,
            } as never,
          },
        });

        if (clockDriftDetected && !faults.has('EDGE_CLOCK_ERROR')) {
          faults.set('EDGE_CLOCK_ERROR', { sequence: ev.sequence, driftMs, invalidTimestamp });
        }
        let passUseConflict = ev.reasonCode === 'OFFLINE_USE_LIMIT' && ev.decision === 'DENIED';
        if (ev.decision === 'AUTHORIZED' && ownedPass) {
          // Guard at the atomic write: parallel online/offline redemptions cannot
          // consume revoked, invalid or exhausted passes.
          const counted = await tx.visitorPass.updateMany({
            where: {
              id: ownedPass.id, societyId, status: ownedPass.status === 'EXPIRED' ? 'EXPIRED' : 'ACTIVE', revokedAt: null,
              usedCount: { lt: ownedPass.maxUses },
              validFrom: { lte: validTime }, validUntil: { gte: validTime },
              accessPoints: { some: { accessPointId: ev.accessPointId } },
            },
            data: { usedCount: { increment: 1 } },
          });
          passUseConflict = counted.count === 0;
          if (!passUseConflict) {
            await tx.visitorPass.updateMany({
              where: { id: ownedPass.id, status: 'ACTIVE', usedCount: { gte: ownedPass.maxUses } },
              data: { status: 'EXHAUSTED' },
            });
          }
        }

        if (passUseConflict) {
          await tx.securityAlert.create({
            data: {
              societyId,
              type: 'OFFLINE_PASS_USE_CONFLICT',
              severity: 'WARNING',
              detail: { deviceId, sequence: ev.sequence, accessPointId: ev.accessPointId, passId: validPassId ?? null },
            },
          });
        }

        syncedCount++;
      }

      if (rejectedSequences.length) faults.set('EDGE_OFFLINE_EVENTS_REJECTED', { rejectedCount: rejectedSequences.length });
      await recordEdgeAlerts(tx, deviceId, societyId, faults);
      await tx.device.update({
        where: { id: deviceId },
        data: { lastSeenAt: now },
      });
    });

    return { ok: true, syncedCount, duplicateCount, rejectedSequences, serverTime: now.toISOString() };
  }

  @Get('edge-sync')
  async edgeSync(@Req() req: AuthedRequest) {
    const deviceId = req.device!.id;
    const societyId = req.device!.societyId;

    const maxAccessPoints = 128;
    const maxCredentials = 10_000;
    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
      select: {
        accessPoints: {
          select: { accessPointId: true, accessPoint: { select: { id: true, type: true } } },
          take: maxAccessPoints + 1,
        },
      },
    });

    const apIds = device?.accessPoints.map((ap) => ap.accessPointId) ?? [];
    if (apIds.length > maxAccessPoints) {
      throw AppException.unprocessable('EDGE_SNAPSHOT_TOO_LARGE', 'Too many assigned access points');
    }
    const apSet = new Set(apIds);
    const now = new Date();
    const boundedFuture = new Date(now.getTime() + 24 * 3600 * 1000);

    const passes = await this.prisma.visitorPass.findMany({
      where: {
        societyId,
        status: 'ACTIVE',
        validUntil: { gte: now },
        validFrom: { lte: boundedFuture },
        revokedAt: null,
        OR: [
          { accessPoints: { none: {} } },
          { accessPoints: { some: { accessPointId: { in: apIds } } } },
        ],
      },
      take: maxCredentials + 1,
      include: {
        accessPoints: { where: { accessPointId: { in: apIds } }, select: { accessPointId: true } },
        visitor: { select: { name: true } },
        flat: { select: { flatNumber: true, building: { select: { name: true } } } },
        credentials: { select: { credentialHash: true, type: true } },
      },
    });

    if (passes.length > maxCredentials) {
      throw AppException.unprocessable('EDGE_SNAPSHOT_TOO_LARGE', 'Too many visitor passes');
    }
    const credentialsList = passes
      .filter((p) => p.usedCount < p.maxUses)
      .flatMap((p) =>
        p.credentials.map((c) => ({
          passId: p.id,
          accessPointIds: (p.accessPoints ?? []).map(({ accessPointId }) => accessPointId).filter((id) => apSet.has(id)),
          credentialHash: c.credentialHash,
          kind: c.type,
          visitorName: p.visitor.name,
          flatNumber: `${p.flat.building.name} · ${p.flat.flatNumber}`,
          validFrom: p.validFrom.getTime(),
          validUntil: p.validUntil.getTime(),
          maxUses: p.maxUses,
          usedCount: p.usedCount,
        })),
      );

    const biometricTemplates = await this.prisma.biometricTemplate.findMany({
      take: maxCredentials + 1,
      where: {
        societyId,
        consentGivenAt: { lte: now },
        user: {
          memberships: { some: { societyId, status: 'ACTIVE' } },
          flatMemberships: {
            some: {
              flat: { building: { societyId } },
              endedAt: null,
            },
          },
        },
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            flatMemberships: {
              where: {
                flat: { building: { societyId } },
                endedAt: null,
              },
              include: {
                flat: { select: { flatNumber: true, building: { select: { name: true } } } },
              },
            },
          },
        },
      },
    });

    if (biometricTemplates.length + credentialsList.length > maxCredentials) {
      throw AppException.unprocessable('EDGE_SNAPSHOT_TOO_LARGE', 'Too many credentials');
    }
    const residentCredentials = biometricTemplates.map((t) => {
      const primaryFlat = t.user.flatMemberships[0]?.flat;
      const flatNumber = primaryFlat
        ? `${primaryFlat.building.name} · ${primaryFlat.flatNumber}`
        : '';
      return {
        credentialHash: t.templateHash,
        residentId: t.user.id,
        kind: 'BIOMETRIC' as const,
        visitorName: `${t.user.name} (Resident)`,
        flatNumber,
        validFrom: 0,
        validUntil: now.getTime() + 365 * 86400_000,
        maxUses: 999999,
        usedCount: 0,
      };
    });

    const oneDayAgo = new Date(now.getTime() - 24 * 3600 * 1000);
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 3600 * 1000);
    const MAX_REVOKED_HASHES = 1000;

    const revokedPasses = await this.prisma.visitorPass.findMany({
      where: {
        societyId,
        OR: [{ status: 'REVOKED' }, { revokedAt: { not: null } }],
        validUntil: { gt: oneDayAgo },
      },
      include: {
        credentials: { select: { credentialHash: true } },
      },
      // Newest revocations first: those are the credentials most likely still cached on a device.
      orderBy: [{ revokedAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
      take: MAX_REVOKED_HASHES + 1,
    });
    const revokedPassHashes = (revokedPasses || []).flatMap((p) => p.credentials.map((c) => c.credentialHash));

    const endedResidents = await this.prisma.residentFlatMembership.findMany({
      where: {
        flat: { building: { societyId } },
        endedAt: { not: null, gte: thirtyDaysAgo },
      },
      select: { userId: true },
      orderBy: [{ endedAt: 'desc' }, { id: 'asc' }],
      take: MAX_REVOKED_HASHES + 1,
    });
    const endedUserIds = Array.from(new Set((endedResidents || []).map((r) => r.userId)));
    const endedTemplates = endedUserIds.length > 0
      ? await this.prisma.biometricTemplate.findMany({
          where: {
            societyId,
            userId: { in: endedUserIds },
          },
          select: { templateHash: true },
          take: MAX_REVOKED_HASHES,
        })
      : [];
    const activeResidentHashes = new Set(residentCredentials.map((c) => c.credentialHash));
    const endedResidentHashes = (endedTemplates || [])
      .map((t) => t.templateHash)
      .filter((h) => !activeResidentHashes.has(h));

    const allRevokedHashes = Array.from(new Set([...revokedPassHashes, ...endedResidentHashes]));
    // Fetching one past the cap reveals truncation; the device must then fall back to treating
    // anything absent from `credentials` as invalid rather than trusting its old cache.
    const revokedHashesTruncated =
      (revokedPasses ?? []).length > MAX_REVOKED_HASHES ||
      (endedResidents ?? []).length > MAX_REVOKED_HASHES ||
      allRevokedHashes.length > MAX_REVOKED_HASHES;

    return {
      ok: true,
      serverTime: now.toISOString(),
      societyId,
      deviceId,
      mqttConnected: this.mqtt.connected,
      assignedAccessPoints: apIds,
      accessPoints: device?.accessPoints.map(({ accessPoint }) => accessPoint) ?? [],
      policy: {
        offlineValidityWindowHours: 24,
        maxOfflineEvents: 500,
        syncIntervalSeconds: 300,
      },
      credentials: [...residentCredentials, ...credentialsList],
      revokedHashes: allRevokedHashes.slice(0, MAX_REVOKED_HASHES),
      revokedHashesTruncated,
    };
  }
}

