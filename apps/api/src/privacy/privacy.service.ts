import { Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { AppException } from '../common/app.exception';
import { PrismaService } from '../common/prisma.service';
import { RateLimitService } from '../common/rate-limit.service';
import { runWithRlsBypass, runWithSociety } from '../common/rls-context';
import { getEnv } from '../config';
import { BiometricsService } from '../devices/biometrics.service';
import { activeBiometricMembership, lockBiometricSociety, removeBiometrics } from './biometric-privacy';
import { erasePersonalData } from './privacy-erasure';
import { exportPersonalData } from './privacy-export';
import { BIOMETRIC_NOTICE_VERSION, erasureEligibleAt } from './privacy-policy';

@Injectable()
export class PrivacyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly rateLimit: RateLimitService,
    @Optional() private readonly biometrics?: BiometricsService,
  ) {}

  async export(actorId: string, subjectId = actorId, societyId?: string) {
    if (subjectId !== actorId && !societyId) throw AppException.forbidden();
    const limit = await this.rateLimit.hit(`privacy:export:${actorId}`, 5, 3600, { failClosed: true });
    if (!limit.allowed) throw AppException.tooMany('Export limit reached. Try again later.');
    // A self-export spans every society the subject belongs to; an offline export is one society's.
    const run = <T>(fn: () => Promise<T>) =>
      societyId ? runWithSociety(societyId, fn) : runWithRlsBypass('PRIVACY_EXPORT', fn);
    return run(() => this.prisma.$transaction(async (tx) => {
      if (societyId) {
        await this.requireAdmin(tx, actorId, societyId);
        const resident = await tx.societyMembership.findFirst({
          where: { societyId, userId: subjectId, role: 'RESIDENT' }, select: { id: true },
        });
        if (!resident) throw AppException.notFound();
      } else {
        const subject = await tx.user.findUnique({ where: { id: subjectId }, select: { id: true } });
        if (!subject) throw AppException.notFound();
      }
      const data = await exportPersonalData(tx, subjectId, societyId);
      await tx.auditLog.create({ data: {
        actorUserId: actorId, societyId, entityType: 'User', entityId: subjectId,
        action: societyId ? 'PERSONAL_DATA_EXPORT_OFFLINE' : 'PERSONAL_DATA_EXPORT',
      } });
      return data;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }));
  }

  async correctProfile(userId: string, correction: { name?: string; phone?: string | null; email?: string; currentPassword?: string }) {
    const { name, phone, email, currentPassword } = correction;
    if (name === undefined && phone === undefined && email === undefined) {
      throw AppException.badRequest('NO_PROFILE_CHANGES', 'Provide a name, phone or email');
    }
    return runWithRlsBypass('PRIVACY_PROFILE', () => this.prisma.$transaction(async (tx) => {
      const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { passwordHash: true } });
      if (email !== undefined && (!currentPassword || !(await bcrypt.compare(currentPassword, user.passwordHash)))) {
        throw AppException.forbidden('PASSWORD_REQUIRED', 'Confirm your current password to change your email');
      }
      const profile = await tx.user.update({
        where: { id: userId, ...(email !== undefined && { passwordHash: user.passwordHash }) },
        data: { name, phone, email: email?.toLowerCase() },
        select: { id: true, name: true, phone: true, email: true },
      });
      await tx.auditLog.create({ data: {
        actorUserId: userId, entityType: 'User', entityId: userId, action: 'PROFILE_CORRECTED',
      } });
      return profile;
    })).catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw AppException.conflict('CONTACT_IN_USE', 'An account already uses that email or phone');
      }
      throw error;
    });
  }

  getErasureStatus(userId: string) {
    return runWithRlsBypass('PRIVACY_ERASURE', () => this.prisma.erasureRequest.findUnique({ where: { userId } }));
  }

  async requestErasure(userId: string) {
    return runWithRlsBypass('PRIVACY_ERASURE', () => this.prisma.$transaction(async (tx) => {
      await this.lockErasure(tx);
      const subject = await tx.user.findUnique({ where: { id: userId }, select: { isPlatformAdmin: true } });
      if (!subject) throw AppException.notFound();
      const existing = await tx.erasureRequest.findUnique({ where: { userId } });
      if (existing) return existing;
      const societyId = subject.isPlatformAdmin ? null : await this.singleSociety(tx, userId);
      const requestedAt = new Date();
      const request = await tx.erasureRequest.create({
        data: { userId, societyId, requestedAt, eligibleAt: erasureEligibleAt(requestedAt, getEnv().erasureCoolingOffDays) },
      });
      await tx.auditLog.create({ data: {
        actorUserId: userId, societyId, entityType: 'ErasureRequest', entityId: request.id, action: 'ERASURE_REQUESTED',
      } });
      return request;
    }));
  }

  async reviewErasure(actorId: string, requestId: string, execute: boolean, societyId?: string) {
    // Erasure removes the subject's rows in every society and checks platform-wide admins.
    return runWithRlsBypass('PRIVACY_ERASURE', () => this.prisma.$transaction(async (tx) => {
      await this.lockErasure(tx);
      await this.requireAdmin(tx, actorId, societyId);
      const request = await tx.erasureRequest.findUnique({
        where: { id: requestId },
        include: { user: { select: { id: true, name: true, email: true, phone: true, isPlatformAdmin: true } } },
      });
      if (!request || (societyId && request.societyId !== societyId)) throw AppException.notFound();
      if (request.completedAt) return this.erasureReceipt(request);
      const subject = request.user;
      if (!subject) throw AppException.notFound();
      if (societyId && (subject.isPlatformAdmin || await this.singleSociety(tx, subject.id) !== societyId)) {
        throw AppException.forbidden('PLATFORM_REVIEW_REQUIRED', 'This account requires platform administrator review');
      }
      if (subject.isPlatformAdmin && await tx.user.count({ where: { isPlatformAdmin: true } }) <= 1) {
        throw AppException.conflict('LAST_PLATFORM_ADMIN', 'Assign another platform administrator before erasing this account');
      }

      const now = new Date();
      if (execute) {
        if (!request.approvedAt) throw AppException.conflict('ERASURE_NOT_APPROVED', 'Approve this request before execution');
        if (request.eligibleAt > now) throw AppException.conflict('ERASURE_COOLING_OFF', 'The cooling-off period has not ended');
        await erasePersonalData(tx, subject, now);
      } else if (request.approvedAt) {
        return this.erasureReceipt(request);
      }

      const updated = await tx.erasureRequest.update({
        where: { id: requestId }, data: execute ? { completedAt: now } : { approvedAt: now },
      });
      await tx.auditLog.create({ data: {
        actorUserId: execute && subject.id === actorId ? null : actorId, societyId: request.societyId,
        entityType: 'ErasureRequest', entityId: requestId, action: execute ? 'ERASURE_EXECUTED' : 'ERASURE_APPROVED',
      } });
      if (execute) this.biometrics?.evictAllForUser(subject.id);
      return this.erasureReceipt(updated);
    }));
  }

  getBiometricConsent(userId: string, societyId: string) {
    return runWithSociety(societyId, () =>
      this.prisma.biometricConsent.findUnique({ where: { societyId_userId: { societyId, userId } } }));
  }

  async recordBiometricConsent(userId: string, societyId: string, grant: boolean) {
    const result = await runWithSociety(societyId, () => this.prisma.$transaction(async (tx) => {
      await lockBiometricSociety(tx, societyId);
      if (grant && !await activeBiometricMembership(tx, societyId, userId)) throw AppException.forbidden();
      const where = { societyId_userId: { societyId, userId } };
      const consent = await tx.biometricConsent.findUnique({ where });
      const now = new Date();
      if (grant && (!consent || consent.withdrawnAt)) {
        const data = { grantedAt: now, withdrawnAt: null, version: BIOMETRIC_NOTICE_VERSION };
        await tx.biometricConsent.upsert({ where, update: data, create: { societyId, userId, ...data } });
        await tx.auditLog.create({ data: {
          actorUserId: userId, societyId, entityType: 'BiometricConsent', entityId: userId,
          action: 'BIOMETRIC_CONSENT_GRANTED', meta: { version: BIOMETRIC_NOTICE_VERSION },
        } });
      } else if (!grant) {
        const hadIdentity = await removeBiometrics(tx, societyId, userId, now);
        // Withdrawing from a society with nothing on record leaves no trail in that society's audit log.
        if (consent || hadIdentity) {
          await tx.auditLog.create({ data: {
            actorUserId: userId, societyId, entityType: 'BiometricConsent', entityId: userId,
            action: 'BIOMETRIC_CONSENT_WITHDRAWN',
          } });
        }
      }
      return tx.biometricConsent.findUnique({ where });
    }));
    if (!grant) this.biometrics?.evictUser(societyId, userId);
    return result;
  }

  private async lockErasure(tx: Prisma.TransactionClient) {
    // Serialize approvals/executions, including the global last-admin check.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('account-erasure'))`;
  }

  private async requireAdmin(tx: Prisma.TransactionClient, actorId: string, societyId?: string) {
    const admin = await tx.user.findFirst({ where: {
      id: actorId,
      ...(societyId ? { memberships: { some: { societyId, status: 'ACTIVE', role: 'SOCIETY_ADMIN' } } }
        : { isPlatformAdmin: true }),
    }, select: { id: true } });
    if (!admin) throw AppException.forbidden();
  }

  private async singleSociety(tx: Prisma.TransactionClient, userId: string) {
    const societies = await tx.$queryRaw<{ societyId: string }[]>`
      SELECT "societyId" FROM "SocietyMembership" WHERE "userId" = ${userId}::uuid
      UNION SELECT b."societyId" FROM "ResidentFlatMembership" m
        JOIN "Flat" f ON f.id = m."flatId" JOIN "Building" b ON b.id = f."buildingId"
        WHERE m."userId" = ${userId}::uuid`;
    return societies.length === 1 ? societies[0].societyId : null;
  }

  private erasureReceipt({ id, requestedAt, eligibleAt, approvedAt, completedAt }: {
    id: string; requestedAt: Date; eligibleAt: Date; approvedAt: Date | null; completedAt: Date | null;
  }) {
    return { id, requestedAt, eligibleAt, approvedAt, completedAt };
  }
}
