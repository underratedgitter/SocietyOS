import { Body, Controller, Delete, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Req, Res, UseGuards } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { IsString, MaxLength, MinLength } from 'class-validator';
import { createHash } from 'node:crypto';
import type { Response } from 'express';
import { AppException } from '../common/app.exception';
import { constantTimeEqual, parseCookies } from '../common/crypto.util';
import { PrismaService } from '../common/prisma.service';
import { RateLimitService } from '../common/rate-limit.service';
import { runWithRlsBypass } from '../common/rls-context';
import { getEnv } from '../config';
import { AuthService } from './auth.service';
import { setAuthCookies } from './cookie.helper';
import { CurrentUser } from './current-user.decorator';
import { AuthedRequest, JwtAuthGuard, JwtUser } from './jwt-auth.guard';
import { mfaPasswordBinding } from './mfa-challenge';
import { OidcIdentityClaims, OidcProvider } from './oidc-provider';
import { OIDC_TTL_SECONDS, OidcTransactions, LinkAuthorization } from './oidc-transactions';

class LinkOidcDto {
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password!: string;
}

function cookie() {
  const secure = getEnv().cookieSecure || getEnv().oidc?.redirectUrl.startsWith('https:') === true;
  return {
    name: secure ? '__Host-societyos-oidc' : 'societyos-oidc',
    options: { httpOnly: true, secure, sameSite: 'lax' as const, path: '/' },
  };
}

const LINK_SELECT = { id: true, issuer: true, email: true, createdAt: true } as const;

@Controller('auth/oidc')
export class OidcController {
  constructor(
    private readonly provider: OidcProvider,
    private readonly transactions: OidcTransactions,
    private readonly auth: AuthService,
    private readonly guard: JwtAuthGuard,
    private readonly prisma: PrismaService,
    private readonly rateLimit: RateLimitService,
  ) {}

  @Get('config')
  @Header('Cache-Control', 'no-store')
  config() {
    const config = getEnv().oidc;
    return config ? { enabled: true, displayName: config.displayName } : { enabled: false };
  }

  @Post('start')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  start(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    return this.begin(req, res);
  }

  @Get('identities')
  @UseGuards(JwtAuthGuard)
  @Header('Cache-Control', 'no-store')
  identities(@CurrentUser() user: JwtUser) {
    return this.prisma.oidcIdentity.findMany({
      where: { userId: user.sub }, select: LINK_SELECT, orderBy: { createdAt: 'desc' },
    });
  }

  @Post('link')
  @UseGuards(JwtAuthGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async link(
    @Body() dto: LinkOidcDto,
    @CurrentUser() user: JwtUser,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.requireConfig();
    this.assertOrigin(req);
    const accountKey = `auth:oidc:link:account:${user.sub}`;
    await this.limit(accountKey, 5);
    const record = await this.prisma.user.findUnique({ where: { id: user.sub }, select: { passwordHash: true } });
    if (!record || !req.authSessionId || !await bcrypt.compare(dto.password, record.passwordHash)) {
      throw AppException.unauthorized('INVALID_CREDENTIALS', 'Invalid password.');
    }
    const result = await this.begin(req, res, {
      userId: user.sub, sessionId: req.authSessionId, passwordBinding: mfaPasswordBinding(record.passwordHash),
    });
    await this.rateLimit.decrement(accountKey);
    return result;
  }

  @Delete('identities/:id')
  @UseGuards(JwtAuthGuard)
  @Header('Cache-Control', 'no-store')
  async unlink(
    @Param('id', new ParseUUIDPipe()) id: string, @CurrentUser() user: JwtUser, @Req() req: AuthedRequest,
  ) {
    this.assertOrigin(req);
    await runWithRlsBypass('AUTH_OIDC_AUDIT', () => this.prisma.$transaction(async (tx) => {
      const result = await tx.oidcIdentity.deleteMany({ where: { id, userId: user.sub } });
      if (result.count !== 1) throw AppException.notFound('OIDC_IDENTITY_NOT_FOUND', 'Linked identity not found.');
      await tx.auditLog.create({
        data: { actorUserId: user.sub, action: 'OIDC_IDENTITY_UNLINKED', entityType: 'OidcIdentity', entityId: id },
      });
    }));
    return { ok: true };
  }

  @Post('callback')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async callback(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    const config = this.requireConfig();
    const { name, options } = cookie();
    let link: LinkAuthorization | undefined;
    try {
      await this.limit(`auth:oidc:callback:ip:${req.ip || 'unknown'}`, 20);
      this.assertOrigin(req);
      const browserKey = parseCookies(req.headers.cookie)[name];
      const body: unknown = req.body;
      const { code, state, issuer, error } = body && typeof body === 'object'
        ? body as Record<string, unknown> : {};
      const transaction = await this.transactions.consume(browserKey, state);
      link = transaction.link;
      res.clearCookie(name, options);
      if (
        error !== undefined || (issuer !== undefined && issuer !== config.issuer) ||
        typeof code !== 'string' || !/^[!-~]{1,4096}$/.test(code)
      ) {
        throw AppException.unauthorized('OIDC_INVALID_CALLBACK', 'The provider sign-in did not complete. Start again.');
      }
      if (link) {
        await this.guard.authenticate(req);
        if (req.user?.sub !== link.userId || req.authSessionId !== link.sessionId) {
          throw AppException.forbidden('OIDC_LINK_SESSION_CHANGED', 'Your session changed. Start linking again.');
        }
      }
      const claims = await this.provider.exchange(config, code, transaction.verifier, transaction.nonce);
      if (link) {
        await this.saveLink(claims, link);
        return { linked: true };
      }
      const result = await this.auth.loginWithOidc(claims, req.headers['user-agent']);
      if ('mfaRequired' in result) return result;
      setAuthCookies(res, result);
      return { user: result.user, expiresIn: result.expiresIn };
    } catch (error) {
      await runWithRlsBypass('AUTH_OIDC_AUDIT', () => this.prisma.auditLog.create({
        data: {
          actorUserId: link?.userId,
          action: link ? 'OIDC_LINK_FAILED' : 'OIDC_SIGN_IN_FAILED',
          entityType: 'OidcIdentity',
          meta: { reason: error instanceof AppException ? error.code : 'OIDC_INTERNAL_ERROR' },
        },
      }));
      throw error;
    }
  }

  private async begin(req: AuthedRequest, res: Response, link?: LinkAuthorization) {
    const config = this.requireConfig();
    this.assertOrigin(req);
    await this.limit(`auth:oidc:start:ip:${req.ip || 'unknown'}`, 20);
    const { browserKey, state, nonce, verifier } = await this.transactions.start(link);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const url = await this.provider.authorizationUrl(config, state, nonce, challenge);
    const { name, options } = cookie();
    res.cookie(name, browserKey, { ...options, maxAge: OIDC_TTL_SECONDS * 1000 });
    return { url };
  }

  private async saveLink(claims: OidcIdentityClaims, link: LinkAuthorization): Promise<void> {
    try {
      await runWithRlsBypass('AUTH_OIDC_AUDIT', () => this.prisma.$transaction(async (tx) => {
        const [user] = await tx.$queryRaw<{ passwordHash: string }[]>`
          SELECT u."passwordHash" FROM "Session" s JOIN "User" u ON u."id" = s."userId"
          WHERE s."id" = ${link.sessionId}::uuid AND u."id" = ${link.userId}::uuid
            AND s."revokedAt" IS NULL AND s."expiresAt" > NOW() AND NOT u."mustChangePassword"
          FOR SHARE OF u, s`;
        if (!user || !constantTimeEqual(mfaPasswordBinding(user.passwordHash), link.passwordBinding)) {
          throw AppException.forbidden('OIDC_LINK_SESSION_CHANGED', 'Your session changed. Start linking again.');
        }
        const identity = await tx.oidcIdentity.create({ data: { ...claims, userId: link.userId } });
        await tx.auditLog.create({
          data: {
            actorUserId: link.userId, action: 'OIDC_IDENTITY_LINKED', entityType: 'OidcIdentity', entityId: identity.id,
          },
        });
      }));
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw AppException.conflict('OIDC_ALREADY_LINKED', 'This provider account is already linked.');
      }
      throw error;
    }
  }

  private requireConfig() {
    const { oidc } = getEnv();
    if (!oidc) throw AppException.notFound('OIDC_DISABLED', 'Single sign-on is disabled.');
    return oidc;
  }

  private assertOrigin(req: AuthedRequest) {
    if (req.headers.origin !== new URL(getEnv().webUrl).origin) {
      throw AppException.forbidden('CSRF_ORIGIN_REJECTED', 'Request origin is not allowed.');
    }
  }

  private async limit(key: string, count: number) {
    const result = await this.rateLimit.hit(key, count, 15 * 60, { failClosed: true });
    if (!result.allowed) throw AppException.tooMany();
  }
}
