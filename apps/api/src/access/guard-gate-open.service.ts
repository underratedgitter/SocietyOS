import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { randomBytes, randomUUID } from 'crypto';
import { AppException } from '../common/app.exception';
import { gateCommandOutcomes } from '../common/metrics';
import { PrismaService } from '../common/prisma.service';
import { getEnv } from '../config';
import { MqttService } from '../devices/mqtt.service';
import { COMMAND_EXPIRY_SECONDS } from './access-engine.service';

export const GUARD_GATE_OPEN_ACTION = 'GUARD_GATE_OPEN';
const CONTROLLER_STALE_MS = 120_000;
const CLAIM_RETENTION_MS = 600_000;
const CLOCK_SKEW_MS = 5_000;
const ENDPOINT = 'access.open-gate';

function controllerUnavailable() {
  return new AppException('CONTROLLER_UNAVAILABLE', 'The gate controller is unavailable. Open the gate manually.', HttpStatus.SERVICE_UNAVAILABLE);
}

function dispatchFailed() {
  return new AppException('GATE_COMMAND_DISPATCH_FAILED', 'The gate command could not be delivered. Open the gate manually.', HttpStatus.BAD_GATEWAY);
}

function alreadyUsed() {
  return AppException.conflict('GATE_OPEN_ALREADY_USED', 'A gate command has already been issued for this verification.');
}

@Injectable()
export class GuardGateOpenService {
  private readonly logger = new Logger(GuardGateOpenService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mqtt: MqttService,
  ) {}

  async open(societyId: string, actorUserId: string, accessPointId: string, accessEventId: string) {
    const command = await this.prisma.$transaction(async (tx) => {
      const decision = await tx.accessEvent.findFirst({
        where: { id: accessEventId, societyId, accessPointId, decision: 'AUTHORIZED', source: 'GUARD_CONSOLE' },
        select: { requestedAt: true, meta: true },
      });
      const meta = decision?.meta;
      if (!decision || !meta || typeof meta !== 'object' || Array.isArray(meta) || meta.actorUserId !== actorUserId) {
        throw AppException.forbidden('GATE_OPEN_NOT_AUTHORIZED', 'An allowed verification by this guard at this gate is required.');
      }
      const windowMs = getEnv().guardGateOpenWindowSeconds * 1000;
      const checkFresh = () => {
        const now = Date.now();
        if (decision.requestedAt.getTime() > now + CLOCK_SKEW_MS || now - decision.requestedAt.getTime() >= windowMs) {
          throw AppException.conflict('GATE_OPEN_EXPIRED', 'The open window for this verification has expired.');
        }
        return new Date(now);
      };
      checkFresh();
      const key = `${ENDPOINT}:${accessEventId}`;
      if (await tx.idempotencyRecord.findUnique({ where: { key }, select: { id: true } })) throw alreadyUsed();
      if (!this.mqtt.connected) throw controllerUnavailable();

      const controller = await tx.device.findFirst({
        where: {
          societyId, status: 'ACTIVE', protocol: 'NATIVE',
          lastSeenAt: { gt: new Date(Date.now() - CONTROLLER_STALE_MS) },
          accessPoints: { some: { accessPointId } },
          credentials: { some: { revokedAt: null, commandSecretEnc: { not: null } } },
        },
        orderBy: [{ lastSeenAt: 'desc' }, { id: 'asc' }],
        select: { id: true },
      });
      if (!controller) throw controllerUnavailable();

      const commandId = randomUUID();
      // A unique claim lives beyond the maximum verification window and commits with the command.
      const claimed = await tx.idempotencyRecord.createMany({
        data: {
          key, endpoint: ENDPOINT, responseBody: { commandId },
          expiresAt: new Date(decision.requestedAt.getTime() + CLAIM_RETENTION_MS),
        },
        skipDuplicates: true,
      });
      if (claimed.count !== 1) throw alreadyUsed();

      const now = checkFresh();
      const issued = await tx.gateCommand.create({
        data: {
          id: commandId,
          deviceId: controller.id,
          accessPointId,
          type: 'OPEN',
          nonce: randomBytes(16).toString('hex'),
          issuedAt: now,
          expiresAt: new Date(now.getTime() + COMMAND_EXPIRY_SECONDS * 1000),
        },
        select: { id: true, status: true },
      });
      await tx.auditLog.create({
        data: {
          societyId, actorUserId, actorRole: 'GUARD', action: GUARD_GATE_OPEN_ACTION,
          entityType: 'AccessEvent', entityId: accessEventId,
          meta: { accessPointId, commandId: issued.id, outcome: issued.status },
        },
      });
      return issued;
    });

    try {
      await this.mqtt.publishCommand(command.id);
    } catch {
      this.logger.warn(`Guard gate command ${command.id} could not be dispatched`);
      // Keep the claim: a failure after publish can leave delivery uncertain.
      const expired = await this.prisma.gateCommand.updateMany({
        where: { id: command.id, status: 'ISSUED' }, data: { status: 'EXPIRED' },
      });
      gateCommandOutcomes.labels('failed').inc(expired.count);
      throw dispatchFailed();
    }
    return { commandId: command.id, status: command.status };
  }
}
