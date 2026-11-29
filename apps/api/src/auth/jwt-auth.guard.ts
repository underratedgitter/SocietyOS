import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import * as jwt from 'jsonwebtoken';
import { PrismaService } from '../common/prisma.service';
import { AppException } from '../common/app.exception';
import { parseCookies } from '../common/crypto.util';
import { runWithRlsBypass, setRequestUserId } from '../common/rls-context';
import { getEnv } from '../config';
import { ACCESS_COOKIE } from './auth.constants';
import { DeviceProtocol } from '@prisma/client';
import { requiresMfa, verifiedEnrollment } from './mfa-policy';

export interface JwtUser {
  sub: string;
  email: string;
  name: string;
  isPlatformAdmin: boolean;
  mustChangePassword: boolean;
}

export interface AuthedRequest extends Request {
  user?: JwtUser;
  authSource?: 'bearer' | 'cookie';
  authMfaEnrollmentId?: string;
  authSessionId?: string;
  membership?: { societyId: string; role: string };
  flat?: { id: string; societyId: string };
  device?: { id: string; deviceUid: string; societyId: string; name: string; protocol: DeviceProtocol };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PASSWORD_CHANGE_ALLOWED_PATHS = [
  '/api/v1/auth/me',
  '/api/v1/auth/logout',
  '/api/v1/auth/change-password',
  '/auth/me',
  '/auth/logout',
  '/auth/change-password',
];

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  canActivate(context: ExecutionContext): Promise<boolean> {
    return this.authenticate(context.switchToHttp().getRequest<AuthedRequest>());
  }

  async authenticate(req: AuthedRequest): Promise<boolean> {
    const header = req.headers.authorization;
    let token: string | undefined;
    let source: 'bearer' | 'cookie' = 'bearer';

    if (header?.startsWith('Bearer ')) {
      token = header.slice(7);
    } else {
      token = parseCookies(req.headers.cookie)[ACCESS_COOKIE];
      source = 'cookie';
    }
    if (!token) throw AppException.unauthorized('UNAUTHENTICATED', 'Authentication required');

    if (source === 'cookie' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      if (origin && !getEnv().corsOrigins.includes(origin.replace(/\/$/, ''))) {
        throw AppException.forbidden('CSRF_ORIGIN_REJECTED', 'Request origin is not allowed');
      }
    }

    const env = getEnv();
    let payload: jwt.JwtPayload;
    try {
      payload = jwt.verify(token, env.jwtAccessSecret, {
        algorithms: ['HS256'],
        issuer: env.jwtIssuer,
        audience: env.jwtAudience,
      }) as jwt.JwtPayload;
    } catch {
      throw AppException.unauthorized('UNAUTHENTICATED', 'Authentication required');
    }
    if (
      !payload.sub ||
      payload.typ !== 'access' ||
      typeof payload.sid !== 'string' ||
      !UUID_RE.test(payload.sid)
    ) {
      throw AppException.unauthorized('UNAUTHENTICATED', 'Authentication required');
    }

    // Reload server-side state so revoked sessions (logout, rotation, password change),
    // disabled accounts, role changes and forced password changes take effect without
    // waiting for token expiry.
    const session = await runWithRlsBypass('AUTH_SESSION_VALIDATION', () =>
      this.prisma.session.findUnique({
        where: { id: payload.sid },
        select: {
          userId: true,
          mfaEnrollmentId: true,
          revokedAt: true,
          expiresAt: true,
          user: {
            select: {
              id: true,
              email: true,
              name: true,
              isPlatformAdmin: true,
              mustChangePassword: true,
              mfaEnrollmentId: true,
              memberships: { where: { status: 'ACTIVE' }, select: { role: true } },
            },
          },
        },
      }),
    );
    if (
      !session ||
      session.userId !== payload.sub ||
      session.revokedAt ||
      session.expiresAt <= new Date()
    ) {
      throw AppException.unauthorized('UNAUTHENTICATED', 'Authentication required');
    }
    const { user } = session;
    setRequestUserId(user.id);
    if (!user.isPlatformAdmin && user.memberships.length === 0) {
      throw AppException.forbidden('ACCOUNT_DISABLED', 'This account has no active society membership');
    }

    const enrollmentId = verifiedEnrollment(user, session);
    if (!enrollmentId && (session.mfaEnrollmentId || requiresMfa(user, user.memberships))) {
      throw AppException.unauthorized('MFA_REQUIRED', 'Sign in again to verify your administrator account');
    }
    req.authMfaEnrollmentId = enrollmentId ?? undefined;
    req.user = {
      sub: user.id,
      email: user.email,
      name: user.name,
      isPlatformAdmin: user.isPlatformAdmin,
      mustChangePassword: user.mustChangePassword,
    };
    req.authSource = source;
    req.authSessionId = payload.sid;

    if (user.mustChangePassword && !this.isPasswordChangeAllowed(req.path)) {
      throw AppException.forbidden(
        'PASSWORD_CHANGE_REQUIRED',
        'Change your temporary password before continuing',
      );
    }
    return true;
  }

  private isPasswordChangeAllowed(path: string): boolean {
    return PASSWORD_CHANGE_ALLOWED_PATHS.some((allowed) => path === allowed);
  }
}
