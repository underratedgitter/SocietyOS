import { Injectable, Logger } from '@nestjs/common';
import * as crypto from 'crypto';
import { CredentialType, MembershipRole, Prisma } from '@prisma/client';
import { accessDecisions, gateCommandOutcomes } from '../common/metrics';
import { AppException } from '../common/app.exception';
import { PrismaService } from '../common/prisma.service';
import { CredentialsService } from '../visitors/credentials.service';
import { RateLimitService } from '../common/rate-limit.service';
import { MqttService } from '../devices/mqtt.service';
import { NotificationsService } from '../notifications/notifications.service';
import { BiometricsService } from '../devices/biometrics.service';
import { getEnv } from '../config';

export interface VerifyContext {
  societyId: string;
  accessPointId: string;
  credentialType: 'PIN' | 'QR' | 'BIOMETRIC' | 'FINGERPRINT' | 'FACE';
  credential: string;
  requestId: string;
  source: 'DEVICE' | 'GUARD_CONSOLE' | 'BIOMETRIC_READER';
  deviceId?: string;
  deviceUid?: string;
  actorUserId?: string;
  actorRole?: MembershipRole;
}

export interface VerifyResponse {
  decision: 'AUTHORIZED' | 'DENIED';
  reasonCode: string;
  accessEventId: string;
  commandId?: string;
  expiresAt?: string;
  gateOpenExpiresAt?: string;
}

export const REASON = {
  VALID: 'VALID_VISITOR_PASS',
  EXPIRED: 'PASS_EXPIRED',
  NOT_YET_VALID: 'PASS_NOT_YET_VALID',
  REVOKED: 'PASS_REVOKED',
  ALREADY_USED: 'PASS_ALREADY_USED',
  INVALID: 'INVALID_CREDENTIAL',
  WRONG_AP: 'WRONG_ACCESS_POINT',
  WRONG_SOCIETY: 'WRONG_SOCIETY',
  APPROVAL: 'APPROVAL_REQUIRED',
  DEVICE_DISABLED: 'DEVICE_DISABLED',
  RATE_LIMIT: 'RATE_LIMIT_EXCEEDED',
  CONTROLLER: 'CONTROLLER_UNAVAILABLE',
} as const;


export const COMMAND_EXPIRY_SECONDS = 30;
/** A PIN has only a million values, so wrong guesses are limited per actor, whichever values they try. */
const PIN_GUESS_LIMIT = 20;
const PIN_GUESS_WINDOW_SECONDS = 15 * 60;
const IDEMPOTENCY_TTL_MINUTES = 10;

type AuthorizedOutcome = {
  kind: 'AUTHORIZED';
  accessEventId: string;
  commandId?: string;
  redemptionId: string;
  expiresAt: Date;
  passId: string;
  hostUserId: string | null;
  visitorName: string;
  societyId: string;
  deviceId?: string;
  accessPointId: string;
  accessPointName: string;
  flatNumber?: string;
};

type TxOutcome =
  | { kind: 'DENIED'; reasonCode: string; accessEventId: string }
  | AuthorizedOutcome;

@Injectable()
export class AccessEngineService {
  private readonly logger = new Logger(AccessEngineService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly credentials: CredentialsService,
    private readonly rateLimit: RateLimitService,
    private readonly mqtt: MqttService,
    private readonly notifications: NotificationsService,
    private readonly biometrics: BiometricsService,
  ) {}

  async verify(ctx: VerifyContext): Promise<VerifyResponse> {
    const response = await this.evaluate(ctx);
    accessDecisions.inc({ decision: response.decision, source: ctx.source });
    return response;
  }

  private async evaluate(ctx: VerifyContext): Promise<VerifyResponse> {
    const actor = ctx.deviceId ?? ctx.actorUserId ?? 'anon';
    const idemKey = `access-verify:${actor}:${ctx.requestId}`;
    const credentialHash = this.credentials.hash(ctx.credential);

    const cached = await this.prisma.idempotencyRecord.findUnique({ where: { key: idemKey } });
    if (cached && (!cached.expiresAt || cached.expiresAt > new Date())) {
      return this.replay(cached, credentialHash);
    }
    if (cached) {
      // Expired record for a reused requestId: clear it so this evaluation can claim the key.
      await this.prisma.idempotencyRecord.deleteMany({
        where: { key: idemKey, expiresAt: { lte: new Date() } },
      });
    }

    const deviceLimit = await this.rateLimit.hit(`verify:device:${actor}`, 60, 60);
    if (!deviceLimit.allowed) return this.denyImmediate(ctx, REASON.RATE_LIMIT, idemKey, credentialHash);

    if (
      ctx.credentialType === 'BIOMETRIC' ||
      ctx.credentialType === 'FINGERPRINT' ||
      ctx.credentialType === 'FACE'
    ) {
      // Claim before dispatch: a database unique key protects across API workers.
      try {
        await this.prisma.idempotencyRecord.create({
          data: this.idempotencyData(idemKey, { pending: true }, credentialHash),
        });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          const winner = await this.prisma.idempotencyRecord.findUnique({ where: { key: idemKey } });
          if (winner) return this.replay(winner, credentialHash);
        }
        throw error;
      }
      const bioResult = await this.biometrics.verifyResidentBiometric(
        ctx.societyId,
        {
          accessPointId: ctx.accessPointId,
          templateHash: ctx.credential,
          type: ctx.credentialType === 'FACE' ? 'FACE' : 'FINGERPRINT',
        },
        ctx.source === 'DEVICE' && ctx.deviceId
          ? { deviceId: ctx.deviceId, requestId: ctx.requestId }
          : ctx.source === 'GUARD_CONSOLE' && ctx.actorUserId
            ? { actorUserId: ctx.actorUserId, actorRole: ctx.actorRole, requestId: ctx.requestId }
            : undefined,
      );
      const bioResponse: VerifyResponse = {
        decision: bioResult.decision,
        reasonCode: bioResult.reasonCode,
        accessEventId: bioResult.accessEventId,
        ...('gateOpenExpiresAt' in bioResult ? { gateOpenExpiresAt: bioResult.gateOpenExpiresAt } : {}),
      };
      await this.prisma.idempotencyRecord.update({
        where: { key: idemKey },
        data: { responseBody: bioResponse as unknown as Prisma.InputJsonValue },
      });
      return bioResponse;
    }

    // The per-credential counter below only catches the same value being retried; a guesser
    // walking through PINs needs a counter that does not depend on the value.
    const guessKey = ctx.credentialType === 'PIN' ? `verify:pin-guess:${actor}` : null;
    if (guessKey) {
      const guessLimit = await this.rateLimit.hit(guessKey, PIN_GUESS_LIMIT, PIN_GUESS_WINDOW_SECONDS);
      if (!guessLimit.allowed) {
        await this.alertBruteForce(ctx, guessLimit.count, PIN_GUESS_WINDOW_SECONDS);
        return this.denyImmediate(ctx, REASON.RATE_LIMIT, idemKey, credentialHash);
      }
    }

    const credentialLimit = await this.rateLimit.hit(`verify:credential:${credentialHash}`, 15, 15 * 60);
    if (!credentialLimit.allowed) {
      await this.alertBruteForce(ctx, credentialLimit.count, 900);
      return this.denyImmediate(ctx, REASON.RATE_LIMIT, idemKey, credentialHash);
    }

    let outcome: TxOutcome;
    try {
      outcome = await this.prisma.$transaction(async (tx) => {
        const evaluated = await this.evaluateAndConsume(tx, ctx, credentialHash);
        // The replay record is written in the same transaction as the redemption. A concurrent
        // duplicate of this requestId (device retry while the first call is in flight) blocks on
        // the unique key, fails, and rolls back its own redemption instead of consuming the pass
        // and opening the gate a second time.
        await tx.idempotencyRecord.create({
          data: this.idempotencyData(idemKey, this.toResponse(evaluated, ctx), credentialHash),
        });
        return evaluated;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const winner = await this.prisma.idempotencyRecord.findUnique({ where: { key: idemKey } });
        if (winner) return this.replay(winner, credentialHash);
      }
      throw error;
    }
    const response = this.toResponse(outcome, ctx);
    // Only a PIN that matches nothing is a guess; a real PIN that was expired or used is not.
    if (guessKey && !(outcome.kind === 'DENIED' && outcome.reasonCode === REASON.INVALID)) {
      await this.rateLimit.decrement(guessKey);
    }
    if (outcome.kind === 'DENIED') return response;

    if (ctx.source === 'DEVICE' && outcome.commandId) {
      const commandId = outcome.commandId;
      try {
        await this.mqtt.publishCommand(commandId);
      } catch (error) {
        this.logger.warn(`Gate command ${commandId} could not be dispatched: ${String(error)}`);
        return this.compensate(outcome, commandId, ctx, idemKey);
      }
    }

    if (outcome.hostUserId) {
      await this.notifications
        .notifyGateArrival({
          societyId: outcome.societyId,
          hostUserId: outcome.hostUserId,
          visitorName: outcome.visitorName,
          accessPointName: outcome.accessPointName,
          flatNumber: outcome.flatNumber,
        })
        .catch((error) => this.logger.warn(`Notification enqueue failed: ${String(error)}`));
    }

    return response;
  }

  private async alertBruteForce(ctx: VerifyContext, attempts: number, windowSec: number): Promise<void> {
    await this.prisma.securityAlert.create({
      data: {
        societyId: ctx.societyId,
        severity: 'WARNING',
        type: 'CREDENTIAL_BRUTE_FORCE',
        detail: { source: ctx.source, attempts, windowSec } as never,
      },
    }).catch(() => undefined);
  }

  private toResponse(outcome: TxOutcome, ctx: VerifyContext): VerifyResponse {
    if (outcome.kind === 'DENIED') {
      return { decision: 'DENIED', reasonCode: outcome.reasonCode, accessEventId: outcome.accessEventId };
    }
    return {
      decision: 'AUTHORIZED',
      reasonCode: REASON.VALID,
      accessEventId: outcome.accessEventId,
      ...(ctx.source === 'DEVICE'
        ? { commandId: outcome.commandId, expiresAt: outcome.expiresAt.toISOString() }
        : {}),
      ...(ctx.source === 'GUARD_CONSOLE' && ctx.actorUserId && ctx.actorRole === 'GUARD'
        ? { gateOpenExpiresAt: outcome.expiresAt.toISOString() }
        : {}),
    };
  }

  private replay(
    record: { requestHash: string | null; responseBody: Prisma.JsonValue },
    credentialHash: string,
  ): VerifyResponse {
    if (record.requestHash && record.requestHash !== credentialHash) {
      throw AppException.conflict(
        'IDEMPOTENCY_PAYLOAD_MISMATCH',
        'This request ID was already used with a different credential',
      );
    }
    if (
      record.responseBody &&
      typeof record.responseBody === 'object' &&
      !Array.isArray(record.responseBody) &&
      record.responseBody.pending === true
    ) {
      throw AppException.conflict('REQUEST_IN_PROGRESS', 'This request is still being processed');
    }
    return record.responseBody as unknown as VerifyResponse;
  }

  private idempotencyData(key: string, response: VerifyResponse | { pending: true }, requestHash: string) {
    return {
      key,
      endpoint: 'access.verify',
      responseBody: response as unknown as Prisma.InputJsonValue,
      requestHash,
      expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MINUTES * 60 * 1000),
    };
  }

  private async evaluateAndConsume(
    tx: Prisma.TransactionClient,
    ctx: VerifyContext,
    credentialHash: string,
  ): Promise<TxOutcome> {
    const now = new Date();
    const accessPoint = await tx.accessPoint.findFirst({
      where: { id: ctx.accessPointId, societyId: ctx.societyId },
      select: { id: true, name: true },
    });
    if (!accessPoint) {
      return {
        kind: 'DENIED',
        reasonCode: REASON.WRONG_AP,
        accessEventId: await this.recordAccess(tx, ctx, 'DENIED', REASON.WRONG_AP, null, null),
      };
    }

    if (ctx.source === 'DEVICE') {
      const device = await tx.device.findUnique({
        where: { id: ctx.deviceId! },
        select: { id: true, societyId: true, status: true },
      });
      if (!device || device.societyId !== ctx.societyId) {
        return {
          kind: 'DENIED',
          reasonCode: REASON.DEVICE_DISABLED,
          accessEventId: await this.recordAccess(tx, ctx, 'DENIED', REASON.DEVICE_DISABLED, null),
        };
      }
      if (device.status !== 'ACTIVE') {
        return {
          kind: 'DENIED',
          reasonCode: REASON.DEVICE_DISABLED,
          accessEventId: await this.recordAccess(tx, ctx, 'DENIED', REASON.DEVICE_DISABLED, null),
        };
      }
      const link = await tx.deviceAccessPoint.findUnique({
        where: {
          deviceId_accessPointId: {
            deviceId: ctx.deviceId!,
            accessPointId: ctx.accessPointId,
          },
        },
      });
      if (!link) {
        return {
          kind: 'DENIED',
          reasonCode: REASON.WRONG_AP,
          accessEventId: await this.recordAccess(tx, ctx, 'DENIED', REASON.WRONG_AP, null),
        };
      }
    }

    const credential = await tx.visitorPassCredential.findFirst({
      where: {
        credentialHash,
        type: ctx.credentialType as CredentialType,
        ...(ctx.credentialType === 'PIN'
          ? {
              OR: [
                { societyId: ctx.societyId },
                { pass: { societyId: ctx.societyId } },
              ],
            }
          : {}),
      },
      include: {
        pass: {
          include: {
            visitor: true,
            accessPoints: true,
            flat: { select: { flatNumber: true } },
          },
        },
      },
    });
    if (!credential || credential.type !== ctx.credentialType) {
      return {
        kind: 'DENIED',
        reasonCode: REASON.INVALID,
        accessEventId: await this.recordAccess(tx, ctx, 'DENIED', REASON.INVALID, null),
      };
    }
    const pass = credential.pass;

    if (pass.societyId !== ctx.societyId) {
      return {
        kind: 'DENIED',
        reasonCode: REASON.WRONG_SOCIETY,
        accessEventId: await this.recordAccess(tx, ctx, 'DENIED', REASON.WRONG_SOCIETY, pass.id),
      };
    }
    if (!pass.accessPoints.some((link) => link.accessPointId === ctx.accessPointId)) {
      return {
        kind: 'DENIED',
        reasonCode: REASON.WRONG_AP,
        accessEventId: await this.recordAccess(tx, ctx, 'DENIED', REASON.WRONG_AP, pass.id),
      };
    }
    if (pass.status === 'REVOKED') {
      return {
        kind: 'DENIED',
        reasonCode: REASON.REVOKED,
        accessEventId: await this.recordAccess(tx, ctx, 'DENIED', REASON.REVOKED, pass.id),
      };
    }
    if (pass.status === 'PENDING_APPROVAL' || pass.status === 'DRAFT') {
      return {
        kind: 'DENIED',
        reasonCode: REASON.APPROVAL,
        accessEventId: await this.recordAccess(tx, ctx, 'DENIED', REASON.APPROVAL, pass.id),
      };
    }
    if (now < pass.validFrom) {
      return {
        kind: 'DENIED',
        reasonCode: REASON.NOT_YET_VALID,
        accessEventId: await this.recordAccess(tx, ctx, 'DENIED', REASON.NOT_YET_VALID, pass.id),
      };
    }
    if (now > pass.validUntil) {
      return {
        kind: 'DENIED',
        reasonCode: REASON.EXPIRED,
        accessEventId: await this.recordAccess(tx, ctx, 'DENIED', REASON.EXPIRED, pass.id),
      };
    }
    if (pass.usedCount >= pass.maxUses) {
      return {
        kind: 'DENIED',
        reasonCode: REASON.ALREADY_USED,
        accessEventId: await this.recordAccess(tx, ctx, 'DENIED', REASON.ALREADY_USED, pass.id),
      };
    }

    if (ctx.source === 'DEVICE') {
      const commandCredential = await tx.deviceCredential.findFirst({
        where: { deviceId: ctx.deviceId!, revokedAt: null, commandSecretEnc: { not: null } },
        select: { id: true },
      });
      if (!commandCredential) {
        return {
          kind: 'DENIED',
          reasonCode: REASON.CONTROLLER,
          accessEventId: await this.recordAccess(tx, ctx, 'DENIED', REASON.CONTROLLER, pass.id),
        };
      }
    }

    const consumed = await tx.visitorPass.updateMany({
      where: {
        id: pass.id,
        status: 'ACTIVE',
        usedCount: { lt: pass.maxUses },
        validFrom: { lte: now },
        validUntil: { gte: now },
      },
      data: { usedCount: { increment: 1 } },
    });
    if (consumed.count !== 1) {
      const fresh = await tx.visitorPass.findUnique({ where: { id: pass.id } });
      let reasonCode: string = REASON.ALREADY_USED;
      if (!fresh) reasonCode = REASON.INVALID;
      else if (fresh.status === 'REVOKED') reasonCode = REASON.REVOKED;
      else if (fresh.status === 'PENDING_APPROVAL' || fresh.status === 'DRAFT') reasonCode = REASON.APPROVAL;
      else if (now < fresh.validFrom) reasonCode = REASON.NOT_YET_VALID;
      else if (now > fresh.validUntil) reasonCode = REASON.EXPIRED;
      return {
        kind: 'DENIED',
        reasonCode,
        accessEventId: await this.recordAccess(tx, ctx, 'DENIED', reasonCode, pass.id),
      };
    }

    const redemptionId = crypto.randomUUID();
    await tx.visitorPassUse.create({
      data: {
        passId: pass.id,
        redemptionId,
        deviceId: ctx.deviceId,
        accessPointId: ctx.accessPointId,
      },
    });

    if (ctx.source === 'GUARD_CONSOLE') {
      return {
        kind: 'AUTHORIZED',
        accessEventId: await this.recordAccess(tx, ctx, 'AUTHORIZED', REASON.VALID, pass.id, ctx.accessPointId, now),
        redemptionId,
        expiresAt: new Date(now.getTime() + getEnv().guardGateOpenWindowSeconds * 1000),
        passId: pass.id,
        hostUserId: pass.hostUserId,
        visitorName: pass.visitor.name,
        societyId: ctx.societyId,
        accessPointId: ctx.accessPointId,
        accessPointName: accessPoint.name,
        flatNumber: pass.flat?.flatNumber,
      };
    }

    const commandId = crypto.randomUUID();
    const expiresAt = new Date(now.getTime() + COMMAND_EXPIRY_SECONDS * 1000);
    await tx.gateCommand.create({
      data: {
        id: commandId,
        deviceId: ctx.deviceId!,
        accessPointId: ctx.accessPointId,
        type: 'OPEN',
        nonce: crypto.randomBytes(16).toString('hex'),
        status: 'ISSUED',
        issuedAt: now,
        expiresAt,
      },
    });

    return {
      kind: 'AUTHORIZED',
      accessEventId: await this.recordAccess(tx, ctx, 'AUTHORIZED', REASON.VALID, pass.id),
      commandId,
      redemptionId,
      expiresAt,
      passId: pass.id,
      hostUserId: pass.hostUserId,
      visitorName: pass.visitor.name,
      societyId: ctx.societyId,
      deviceId: ctx.deviceId,
      accessPointId: ctx.accessPointId,
      accessPointName: accessPoint.name,
      flatNumber: pass.flat?.flatNumber,
    };
  }

  private async recordAccess(
    tx: Prisma.TransactionClient,
    ctx: VerifyContext,
    decision: 'AUTHORIZED' | 'DENIED',
    reasonCode: string,
    passId: string | null,
    accessPointId: string | null = ctx.accessPointId,
    requestedAt?: Date,
  ): Promise<string> {
    const event = await tx.accessEvent.create({
      data: {
        societyId: ctx.societyId,
        accessPointId,
        deviceId: ctx.deviceId,
        passId,
        decision,
        reasonCode,
        credentialType: ctx.credentialType as CredentialType,
        source: ctx.source,
        requestId: ctx.requestId,
        requestedAt,
        ...(ctx.source === 'GUARD_CONSOLE' && decision === 'AUTHORIZED' && ctx.actorUserId
          ? { meta: { actorUserId: ctx.actorUserId } }
          : {}),
      },
    });
    return event.id;
  }

  /** The command could not be dispatched; roll back the redemption, keep the denial event. */
  private async compensate(
    outcome: AuthorizedOutcome,
    commandId: string,
    ctx: VerifyContext,
    idemKey: string,
  ): Promise<VerifyResponse> {
    const result = await this.prisma.$transaction(async (tx) => {
      const expired = await tx.gateCommand.updateMany({
        where: { id: commandId, status: 'ISSUED' },
        data: { status: 'EXPIRED' },
      });
      await tx.visitorPassUse.deleteMany({ where: { redemptionId: outcome.redemptionId } });
      await tx.visitorPass.updateMany({
        where: { id: outcome.passId, usedCount: { gt: 0 } },
        data: { usedCount: { decrement: 1 } },
      });
      const event = await tx.accessEvent.create({
        data: {
          societyId: ctx.societyId,
          accessPointId: ctx.accessPointId,
          deviceId: ctx.deviceId,
          passId: outcome.passId,
          decision: 'DENIED',
          reasonCode: REASON.CONTROLLER,
          credentialType: ctx.credentialType as CredentialType,
          source: ctx.source,
          requestId: ctx.requestId,
        },
      });
      const response: VerifyResponse = {
        decision: 'DENIED',
        reasonCode: REASON.CONTROLLER,
        accessEventId: event.id,
      };
      // The AUTHORIZED replay record was committed with the redemption; a retry must now see
      // the denial, not a command that never reached the gate.
      await tx.idempotencyRecord.update({
        where: { key: idemKey },
        data: { responseBody: response as unknown as Prisma.InputJsonValue },
      });
      return { response, expired: expired.count };
    });
    gateCommandOutcomes.labels('failed').inc(result.expired);
    return result.response;
  }

  private async denyImmediate(
    ctx: VerifyContext,
    reasonCode: string,
    idemKey: string,
    credentialHash: string,
  ): Promise<VerifyResponse> {
    const event = await this.prisma.accessEvent.create({
      data: {
        societyId: ctx.societyId,
        accessPointId: ctx.accessPointId,
        deviceId: ctx.deviceId,
        decision: 'DENIED',
        reasonCode,
        credentialType: ctx.credentialType as CredentialType,
        source: ctx.source,
        requestId: ctx.requestId,
      },
    });
    const response: VerifyResponse = { decision: 'DENIED', reasonCode, accessEventId: event.id };
    await this.remember(idemKey, response, credentialHash);
    return response;
  }

  private async remember(key: string, response: VerifyResponse, requestHash: string): Promise<void> {
    await this.prisma.idempotencyRecord
      .create({ data: this.idempotencyData(key, response, requestHash) })
      .catch(() => undefined);
  }
}
