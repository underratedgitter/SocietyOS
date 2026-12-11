import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { AppException } from '../common/app.exception';
import { decryptSecret, randomToken, sha256 } from '../common/crypto.util';
import { PrismaService } from '../common/prisma.service';
import { RlsBypass } from '../common/rls-context';
import { matchTotpStep } from './totp';

const INVITE_TTL_MS = 24 * 60 * 60 * 1000;

function unavailableInvite() {
  return new AppException('PLATFORM_ADMIN_INVITE_UNAVAILABLE', 'This invitation is invalid, expired, or already used', HttpStatus.GONE);
}

@Injectable()
export class PlatformAdminInvitesService {
  constructor(private readonly prisma: PrismaService) {}

  @RlsBypass('PLATFORM_ADMIN_INVITE')
  async issue(actorUserId: string, enrollmentId: string, input: { email: string; name: string; code: string }) {
    const email = input.email.trim().toLowerCase();
    return this.prisma.$transaction(async (tx) => {
      const admin = await tx.user.findUnique({
        where: { id: actorUserId, isPlatformAdmin: true, mfaEnrollmentId: enrollmentId },
        select: { mfaSecret: true, mfaLastStep: true, mfaRevision: true },
      });
      if (!admin?.mfaSecret) throw AppException.forbidden('PLATFORM_ADMIN_REQUIRED', 'An enrolled platform administrator is required');
      const now = Date.now();
      const secret = decryptSecret(admin.mfaSecret, `mfa-enrolled:${actorUserId}`);
      const step = matchTotpStep(secret, input.code, now, admin.mfaLastStep);
      if (step === null) {
        throw AppException.unauthorized('INVALID_MFA_CODE', 'Enter a fresh code from your authenticator app');
      }
      // Refuse an address that already has an account before the code is consumed, so a rejected
      // request never spends (or, on rollback, un-records) a valid code.
      if (await tx.user.findUnique({ where: { email }, select: { id: true } })) {
        throw AppException.conflict('EMAIL_IN_USE', 'An account with this email address already exists');
      }
      const verified = await tx.user.updateMany({
        where: {
          id: actorUserId, isPlatformAdmin: true, mfaEnrollmentId: enrollmentId, mfaRevision: admin.mfaRevision,
        },
        data: { mfaLastStep: step, mfaRevision: { increment: 1 } },
      });
      if (verified.count !== 1) {
        throw AppException.unauthorized('INVALID_MFA_CODE', 'Enter a fresh code from your authenticator app');
      }

      const token = randomToken();
      const expiresAt = new Date(now + INVITE_TTL_MS);
      const details = { name: input.name, tokenHash: sha256(token), expiresAt };
      const invite = await tx.platformAdminInvite.upsert({
        where: { email },
        create: { email, ...details },
        update: { ...details, consumedAt: null },
        select: { id: true },
      });
      await tx.auditLog.create({
        data: {
          actorUserId, actorRole: 'PLATFORM_ADMIN', action: 'PLATFORM_ADMIN_INVITE_CREATED',
          entityType: 'PlatformAdminInvite', entityId: invite.id, meta: { email, expiresAt: expiresAt.toISOString() },
        },
      });
      return { token, expiresAt };
    });
  }

  @RlsBypass('PLATFORM_ADMIN_INVITE')
  async accept(token: string, password: string) {
    if (bcrypt.truncates(password)) {
      throw AppException.badRequest('INVALID_PASSWORD_LENGTH', 'Password must be at most 72 bytes');
    }
    const tokenHash = sha256(token);
    const invite = await this.prisma.platformAdminInvite.findUnique({
      where: { tokenHash, consumedAt: null, expiresAt: { gt: new Date() } },
      select: { id: true, email: true, name: true },
    });
    if (!invite) throw unavailableInvite();

    const passwordHash = await bcrypt.hash(password, 12);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const now = new Date();
        const consumed = await tx.platformAdminInvite.updateMany({
          where: { id: invite.id, tokenHash, consumedAt: null, expiresAt: { gt: now } },
          data: { consumedAt: now },
        });
        if (consumed.count !== 1) throw unavailableInvite();

        const user = await tx.user.create({
          data: { email: invite.email, name: invite.name, passwordHash, isPlatformAdmin: true },
          select: { id: true },
        });
        await tx.auditLog.create({
          data: {
            actorUserId: user.id, action: 'PLATFORM_ADMIN_INVITE_ACCEPTED',
            entityType: 'PlatformAdminInvite', entityId: invite.id, meta: { email: invite.email, userId: user.id },
          },
        });
        return { email: invite.email };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw AppException.conflict('EMAIL_IN_USE', 'An account with this email address already exists');
      }
      throw error;
    }
  }
}
