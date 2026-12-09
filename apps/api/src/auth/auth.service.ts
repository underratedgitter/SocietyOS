import { Injectable } from '@nestjs/common';
import { MembershipRole, Prisma, User } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import * as jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { PrismaService } from '../common/prisma.service';
import { AppException } from '../common/app.exception';
import { RlsBypass } from '../common/rls-context';
import {
  constantTimeEqual, decryptSecret, encryptSecret, generateTemporaryPassword, randomToken, sha256,
} from '../common/crypto.util';
import { getEnv } from '../config';
import { MfaChallengeClaims, MfaChallengeResponse, mfaPasswordBinding, signMfaChallenge } from './mfa-challenge';
import type { OidcIdentityClaims } from './oidc-provider';
import { requiresMfa, verifiedEnrollment } from './mfa-policy';
import { compareLoginPassword } from './password-check';
import { parsePasswordSetToken } from './password-set';
import { generateTotpSecret, matchTotpStep } from './totp';

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export interface SafeUser {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  isPlatformAdmin: boolean;
  mustChangePassword: boolean;
}

type UserRecord = {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  isPlatformAdmin: boolean;
  mustChangePassword: boolean;
};

const ACCESS_TTL_SECONDS = 900;
const REFRESH_TTL_DAYS = 30;
const NO_TOKEN_DIGEST = sha256('');
// A valid bcrypt hash used only to equalize login timing for unknown emails.
const DUMMY_HASH = '$2b$12$DKaIwekXY3Ezhe.MhdVmk.o7Gr39ANzrCrS//GJ3FqrrLyxT21oUS';
const BCRYPT_ROUNDS = 12;

@Injectable()
export class AuthService {
  constructor(private readonly prisma: PrismaService) {}

  @RlsBypass('AUTH_SIGN_IN')
  async login(
    email: string,
    password: string,
    userAgent?: string,
  ): Promise<MfaChallengeResponse | (TokenPair & { user: SafeUser })> {
    const normalized = email.toLowerCase().trim();
    const user = await this.prisma.user.findUnique({ where: { email: normalized } });
    const passwordMatches = await compareLoginPassword(password, user?.passwordHash ?? DUMMY_HASH);
    if (!user || !passwordMatches) {
      throw AppException.unauthorized('INVALID_CREDENTIALS', 'Invalid email or password');
    }
    return this.completePrimarySignIn(user, userAgent);
  }

  @RlsBypass('AUTH_SIGN_IN')
  async loginWithOidc(identity: OidcIdentityClaims, userAgent?: string) {
    return this.prisma.$transaction(async (tx) => {
      const link = await tx.oidcIdentity.findUnique({
        where: { issuer_subject: { issuer: identity.issuer, subject: identity.subject } },
        select: { id: true, user: true },
      });
      if (!link || !await this.lockOidcIdentity(tx, link.id, link.user.id)) {
        throw AppException.unauthorized(
          'OIDC_IDENTITY_NOT_LINKED', 'This sign-in is not linked. Ask your society admin for help.',
        );
      }
      const result = await this.completePrimarySignIn(link.user, userAgent, tx, link.id);
      await this.auditOidc(
        tx, link.user.id, link.id, 'mfaRequired' in result ? 'OIDC_MFA_REQUIRED' : 'OIDC_SIGN_IN_SUCCEEDED',
      );
      return result;
    });
  }

  private async completePrimarySignIn(
    user: User,
    userAgent?: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
    oidcIdentityId?: string,
  ): Promise<MfaChallengeResponse | (TokenPair & { user: SafeUser })> {
    const memberships = await this.activeMemberships(user.id, user.isPlatformAdmin, db);
    if (requiresMfa(user, memberships)) {
      const claims = {
        userId: user.id, revision: user.mfaRevision, passwordBinding: mfaPasswordBinding(user.passwordHash),
        oidcIdentityId,
      };
      if (user.mfaEnrollmentId) {
        return { mfaRequired: true, mode: 'verify', challenge: signMfaChallenge(claims) };
      }
      if (oidcIdentityId) {
        throw AppException.forbidden('OIDC_MFA_ENROLLMENT_REQUIRED', 'Sign in with your password to set up your authenticator.');
      }
      const manualKey = generateTotpSecret();
      const pendingSecret = encryptSecret(manualKey, `mfa-pending:${user.id}`);
      const label = encodeURIComponent(`SocietyOS:${user.email}`);
      return {
        mfaRequired: true,
        mode: 'enroll',
        challenge: signMfaChallenge({ ...claims, pendingSecret }),
        manualKey,
        otpauthUri: `otpauth://totp/${label}?secret=${manualKey}&issuer=SocietyOS&algorithm=SHA1&digits=6&period=30`,
      };
    }
    const tokens = await this.issueTokens(user, userAgent, db);
    return { ...tokens, user: this.toSafeUser(user) };
  }

  @RlsBypass('AUTH_SIGN_IN')
  async verifyMfa(claims: MfaChallengeClaims, code: string, userAgent?: string) {
    const user = await this.prisma.user.findUnique({ where: { id: claims.userId } });
    if (!user) throw AppException.unauthorized('INVALID_MFA_CHALLENGE', 'Sign in again to continue');
    const fail = async (challengeInvalid = false): Promise<never> => {
      await this.prisma.auditLog.create({
        data: { actorUserId: user.id, action: 'MFA_VERIFY_FAILED', entityType: 'User', entityId: user.id },
      });
      if (claims.oidcIdentityId) {
        await this.auditOidc(this.prisma, user.id, claims.oidcIdentityId, 'OIDC_SIGN_IN_FAILED');
      }
      throw challengeInvalid
        ? AppException.unauthorized('INVALID_MFA_CHALLENGE', 'Sign in again to get a new verification challenge')
        : AppException.unauthorized('INVALID_MFA_CODE', 'Invalid or already used verification code');
    };
    const enrolling = !!claims.pendingSecret;
    if (
      user.mfaRevision !== claims.revision ||
      !constantTimeEqual(mfaPasswordBinding(user.passwordHash), claims.passwordBinding) ||
      enrolling === !!user.mfaEnrollmentId
    ) {
      return fail(true);
    }
    const memberships = await this.activeMemberships(user.id, user.isPlatformAdmin, this.prisma);
    if (!requiresMfa(user, memberships)) return fail(true);

    const ciphertext = claims.pendingSecret ?? user.mfaSecret;
    if (!ciphertext) return fail(true);
    const secret = /^[0-9]{6}$/.test(code)
      ? decryptSecret(ciphertext, `mfa-${enrolling ? 'pending' : 'enrolled'}:${user.id}`)
      : null;
    const step = secret ? matchTotpStep(secret, code, Date.now(), user.mfaLastStep) : null;
    const allowRecovery = !enrolling && !claims.oidcIdentityId;
    const recoveryHash = allowRecovery && /^[A-Za-z0-9_-]{22}$/.test(code) ? sha256(code) : null;
    const remainingHashes = recoveryHash
      ? user.mfaRecoveryHashes.filter((hash) => !constantTimeEqual(hash, recoveryHash))
      : user.mfaRecoveryHashes;
    const usedRecovery = remainingHashes.length < user.mfaRecoveryHashes.length;
    if (step === null && !usedRecovery) return fail();

    const recoveryCodes = enrolling ? Array.from({ length: 10 }, () => randomToken(16)) : undefined;
    const enrollmentId = user.mfaEnrollmentId ?? randomUUID();
    const tokens = await this.prisma.$transaction(async (tx) => {
      if (claims.oidcIdentityId && !await this.lockOidcIdentity(tx, claims.oidcIdentityId, user.id)) return null;
      const updated = await tx.user.updateMany({
        where: { id: user.id, mfaRevision: claims.revision, passwordHash: user.passwordHash },
        data: {
          mfaRevision: { increment: 1 },
          ...(step !== null ? { mfaLastStep: step } : {}),
          ...(enrolling && secret ? {
            mfaSecret: encryptSecret(secret, `mfa-enrolled:${user.id}`),
            mfaEnrollmentId: enrollmentId,
          } : {}),
          mfaRecoveryHashes: recoveryCodes?.map(sha256) ?? remainingHashes,
        },
      });
      if (updated.count !== 1) return null;
      if (enrolling || usedRecovery) {
        await tx.auditLog.create({
          data: {
            actorUserId: user.id,
            action: enrolling ? 'MFA_ENROLLED' : 'MFA_RECOVERY_CODE_USED',
            entityType: 'User',
            entityId: user.id,
          },
        });
      }
      if (claims.oidcIdentityId) {
        await this.auditOidc(tx, user.id, claims.oidcIdentityId, 'OIDC_SIGN_IN_SUCCEEDED');
      }
      return this.issueTokens(user, userAgent, tx, enrollmentId);
    });
    if (!tokens) return fail(true);
    return { ...tokens, user: this.toSafeUser(user), recoveryCodes };
  }

  @RlsBypass('PLATFORM_MFA_RESET')
  async resetMfa(actor: { sub: string; isPlatformAdmin: boolean }, userId: string) {
    if (!actor.isPlatformAdmin) {
      throw AppException.forbidden('PLATFORM_ADMIN_REQUIRED', 'Only platform administrators can reset MFA');
    }
    if (actor.sub.toLowerCase() === userId.toLowerCase()) {
      throw AppException.forbidden('MFA_SELF_RESET_FORBIDDEN', 'Ask another platform administrator to reset your MFA');
    }
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.user.updateMany({
        where: { id: userId },
        data: {
          mfaSecret: null,
          mfaEnrollmentId: null,
          mfaLastStep: null,
          mfaRecoveryHashes: [],
          mfaRevision: { increment: 1 },
        },
      });
      if (updated.count !== 1) throw AppException.notFound('USER_NOT_FOUND', 'User not found');
      await tx.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
      await tx.auditLog.create({
        data: {
          actorUserId: actor.sub, actorRole: 'PLATFORM_ADMIN',
          action: 'MFA_ADMIN_RESET', entityType: 'User', entityId: userId,
        },
      });
    });
    return { ok: true };
  }

  @RlsBypass('AUTH_SESSION')
  async refresh(refreshToken: string, userAgent?: string) {
    if (!refreshToken || refreshToken.length > 512) {
      throw AppException.unauthorized('INVALID_SESSION', 'Session is invalid or expired');
    }
    const hash = sha256(refreshToken);
    const session = await this.prisma.session.findUnique({
      where: { refreshTokenHash: hash },
      include: { user: true },
    });
    if (!session || session.revokedAt || session.expiresAt <= new Date()) {
      throw AppException.unauthorized('INVALID_SESSION', 'Session is invalid or expired');
    }

    const now = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      const revoked = await tx.session.updateMany({
        where: { id: session.id, revokedAt: null, expiresAt: { gt: now } },
        data: { revokedAt: now },
      });
      if (revoked.count !== 1) {
        throw AppException.unauthorized('INVALID_SESSION', 'Session is invalid or expired');
      }
      // Checked under FOR SHARE inside the rotation: a membership disabled concurrently either
      // waits for this rotation to commit or is seen here, never slips between check and issue.
      let active: { role: MembershipRole }[] = [];
      if (!session.user.isPlatformAdmin) {
        active = await tx.$queryRaw<{ role: MembershipRole }[]>`
          SELECT "role" FROM "SocietyMembership"
          WHERE "userId" = ${session.user.id}::uuid AND "status" = 'ACTIVE'
          FOR SHARE`;
        if (active.length === 0) {
          throw AppException.forbidden('ACCOUNT_DISABLED', 'This account has no active society membership');
        }
      }
      const enrollmentId = verifiedEnrollment(session.user, session);
      if (!enrollmentId && (session.mfaEnrollmentId || requiresMfa(session.user, active))) {
        throw AppException.unauthorized('MFA_REQUIRED', 'Sign in again to verify your administrator account');
      }
      const tokens = await this.issueTokens(session.user, userAgent ?? session.userAgent ?? undefined, tx, enrollmentId);
      return { tokens, user: session.user };
    });
    return { ...result.tokens, user: this.toSafeUser(result.user) };
  }

  async logout(refreshToken: string): Promise<{ ok: true }> {
    if (refreshToken) {
      await this.prisma.session.updateMany({
        where: { refreshTokenHash: sha256(refreshToken), revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    return { ok: true };
  }

  @RlsBypass('AUTH_SESSION')
  async changePassword(userId: string, currentPassword: string, newPassword: string, enrollmentId?: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw AppException.unauthorized('INVALID_SESSION');
    if (!(await bcrypt.compare(currentPassword, user.passwordHash))) {
      throw AppException.unauthorized('INVALID_CREDENTIALS', 'Current password is incorrect');
    }
    if (currentPassword === newPassword) {
      throw AppException.unprocessable('PASSWORD_UNCHANGED', 'Choose a password different from the current one');
    }
    const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.user.update({
        where: { id: userId },
        data: { passwordHash, mustChangePassword: false },
      });
      await tx.session.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return next;
    });
    const tokens = await this.issueTokens(updated, undefined, this.prisma, verifiedEnrollment(
      updated, { mfaEnrollmentId: enrollmentId ?? null },
    ));
    await this.prisma.auditLog.create({
      data: {
        actorUserId: userId,
        action: 'PASSWORD_CHANGED',
        entityType: 'User',
        entityId: userId,
      },
    }).catch(() => undefined);
    return { ...tokens, user: this.toSafeUser(updated) };
  }

  /**
   * Redeems a password-set invite. Every failure (malformed, unknown, wrong secret, expired, used)
   * gives the same answer, so a caller learns nothing about which accounts or tokens exist. The
   * claim is a conditional update, so concurrent redemptions cannot both succeed. It signs nobody
   * in: the resident then signs in through the normal login.
   */
  @RlsBypass('PASSWORD_SET')
  async setPasswordWithToken(token: string, newPassword: string): Promise<{ ok: true }> {
    const invalid = () => AppException.badRequest('INVALID_PASSWORD_TOKEN', 'This link is invalid or has expired');
    const parsed = parsePasswordSetToken(token);
    if (!parsed) throw invalid();
    const invite = await this.prisma.passwordSetToken.findUnique({ where: { id: parsed.id } });
    const digestMatches = constantTimeEqual(invite?.tokenHash ?? NO_TOKEN_DIGEST, sha256(parsed.secret));
    const now = new Date();
    if (!invite || !digestMatches || invite.usedAt || invite.expiresAt <= now) throw invalid();

    const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.passwordSetToken.updateMany({
        where: { id: invite.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (claimed.count !== 1) throw invalid();
      // Only an account still waiting for its first password can be set this way.
      const updated = await tx.user.updateMany({
        where: { id: invite.userId, passwordUnset: true },
        data: { passwordHash, passwordUnset: false, mustChangePassword: false },
      });
      if (updated.count !== 1) throw invalid();
      await tx.session.updateMany({ where: { userId: invite.userId, revokedAt: null }, data: { revokedAt: now } });
      await tx.auditLog.create({
        data: { actorUserId: invite.userId, action: 'PASSWORD_SET_FROM_INVITE', entityType: 'User', entityId: invite.userId },
      });
    });
    return { ok: true };
  }

  @RlsBypass('AUTH_SESSION')
  async me(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        memberships: {
          include: { society: { select: { id: true, name: true, slug: true, timezone: true } } },
          orderBy: { createdAt: 'asc' },
        },
        flatMemberships: {
          where: { endedAt: null },
          include: {
            flat: { include: { building: { select: { id: true, name: true, societyId: true } } } },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!user) throw AppException.unauthorized('INVALID_SESSION');
    return {
      user: this.toSafeUser(user),
      memberships: user.memberships.map((membership) => ({
        society: membership.society,
        role: membership.role,
        status: membership.status,
      })),
      flats: user.flatMemberships.map((link) => ({
        id: link.flat.id,
        flatNumber: link.flat.flatNumber,
        building: link.flat.building,
        relationship: link.relationship,
      })),
    };
  }

  async createUserWithTemporaryPassword(
    input: {
      name: string;
      email: string;
      phone?: string;
      mustChangePassword?: boolean;
    },
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<{ user: UserRecord; temporaryPassword: string }> {
    const email = input.email.toLowerCase().trim();
    const existing = await db.user.findUnique({ where: { email } });
    if (existing) {
      throw AppException.conflict('EMAIL_IN_USE', 'A user with this email already exists');
    }
    const temporaryPassword = generateTemporaryPassword();
    const user = await db.user.create({
      data: {
        name: input.name.trim(),
        email,
        phone: input.phone?.trim() || null,
        passwordHash: await bcrypt.hash(temporaryPassword, BCRYPT_ROUNDS),
        mustChangePassword: input.mustChangePassword ?? true,
      },
    });
    return { user, temporaryPassword };
  }

  async findOrCreateUserWithTemporaryPassword(
    input: { name: string; email: string; phone?: string },
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<{ user: UserRecord; temporaryPassword: string | null }> {
    const email = input.email.toLowerCase().trim();
    const existing = await db.user.findUnique({ where: { email } });
    if (existing) return { user: existing, temporaryPassword: null };
    const created = await this.createUserWithTemporaryPassword(input, db);
    return created;
  }

  private async lockOidcIdentity(tx: Prisma.TransactionClient, id: string, userId: string): Promise<boolean> {
    const issuer = getEnv().oidc?.issuer;
    if (!issuer) return false;
    const identities = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "OidcIdentity"
      WHERE "id" = ${id}::uuid AND "userId" = ${userId}::uuid AND "issuer" = ${issuer}
      FOR SHARE`;
    return identities.length === 1;
  }

  private async auditOidc(
    db: Prisma.TransactionClient | PrismaService,
    userId: string,
    identityId: string,
    action: string,
  ): Promise<void> {
    await db.auditLog.create({
      data: { actorUserId: userId, entityType: 'OidcIdentity', entityId: identityId, action },
    });
  }

  private async activeMemberships(
    userId: string,
    isPlatformAdmin: boolean,
    db: Prisma.TransactionClient | PrismaService,
  ): Promise<{ role: MembershipRole }[]> {
    if (isPlatformAdmin) return [];
    const active = await db.societyMembership.findMany({
      where: { userId, status: 'ACTIVE' },
      select: { role: true },
    });
    if (active.length === 0) {
      throw AppException.forbidden('ACCOUNT_DISABLED', 'This account has no active society membership');
    }
    return active;
  }

  private async issueTokens(
    user: UserRecord,
    userAgent?: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
    enrollmentId: string | null = null,
  ): Promise<TokenPair> {
    const env = getEnv();
    const refreshToken = randomToken(48);
    const session = await db.session.create({
      data: {
        userId: user.id,
        refreshTokenHash: sha256(refreshToken),
        mfaEnrollmentId: enrollmentId,
        userAgent: userAgent?.slice(0, 300),
        expiresAt: new Date(Date.now() + REFRESH_TTL_DAYS * 24 * 3600 * 1000),
      },
      select: { id: true },
    });
    // sid binds the access token to its session, so revoking the session (logout, rotation,
    // password change) also ends the access token before it expires.
    const accessToken = jwt.sign(
      {
        sub: user.id,
        sid: session.id,
        email: user.email,
        name: user.name,
        isPlatformAdmin: user.isPlatformAdmin,
        typ: 'access',
      },
      env.jwtAccessSecret,
      {
        algorithm: 'HS256',
        expiresIn: ACCESS_TTL_SECONDS,
        issuer: env.jwtIssuer,
        audience: env.jwtAudience,
        jwtid: randomUUID(),
      },
    );
    return { accessToken, refreshToken, expiresIn: ACCESS_TTL_SECONDS };
  }

  async issueSessionTokens(
    user: UserRecord,
    userAgent?: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<TokenPair> {
    return this.issueTokens(user, userAgent, db);
  }

  toSafeUser(user: UserRecord): SafeUser {
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      isPlatformAdmin: user.isPlatformAdmin,
      mustChangePassword: user.mustChangePassword,
    };
  }
}
