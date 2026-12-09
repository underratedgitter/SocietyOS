import { Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsEmail, IsJWT, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { Request, Response } from 'express';
import { AuthService, SafeUser, TokenPair } from './auth.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { CurrentUser } from './current-user.decorator';
import { AuthedRequest, JwtUser } from './jwt-auth.guard';
import { RateLimitService } from '../common/rate-limit.service';
import { AppException } from '../common/app.exception';
import { getEnv } from '../config';
import { ACCESS_COOKIE, REFRESH_COOKIE } from './auth.constants';
import { setAuthCookies } from './cookie.helper';
import { readMfaChallenge } from './mfa-challenge';
import { publicIpRateLimit } from '../registration/registration.service';

export class LoginDto {
  @IsEmail()
  @MaxLength(254)
  email!: string;

  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password!: string;
}

export class VerifyMfaDto {
  @IsJWT()
  @MaxLength(1024)
  challenge!: string;

  @IsString()
  @Matches(/^(?:[0-9]{6}|[A-Za-z0-9_-]{22})$/)
  code!: string;
}

export class RefreshDto {
  @IsOptional()
  @IsString()
  @MaxLength(512)
  refreshToken?: string;
}

export class LogoutDto {
  @IsOptional()
  @IsString()
  @MaxLength(512)
  refreshToken?: string;
}

export class ChangePasswordDto {
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  currentPassword!: string;

  @IsString()
  @MinLength(12)
  @MaxLength(128)
  newPassword!: string;
}

export class SetPasswordDto {
  @IsString()
  @MaxLength(200)
  token!: string;

  @IsString()
  @MinLength(12)
  @MaxLength(128)
  newPassword!: string;
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly rateLimit: RateLimitService,
  ) {}

  @Post('login')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async login(
    @Body() dto: LoginDto,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const ip = req.ip || 'unknown';
    const email = dto.email.toLowerCase().trim();
    const isLoopback =
      ip === '127.0.0.1' ||
      ip === '::1' ||
      ip === '::ffff:127.0.0.1' ||
      ip === 'localhost' ||
      ip === 'unknown';
    // In production every request may arrive as loopback/'unknown' behind a same-host
    // proxy, so relaxing the limit there would disable brute-force protection.
    const relaxed = isLoopback && !getEnv().isProduction;
    const ipLimitCount = relaxed ? 1000 : 20;

    // Five tries per address and account lock that address out, not the account, so an attacker
    // cannot lock the real user out. Attempts spread over many addresses are bounded by the
    // account-wide ceiling, which only counts attempts the per-address limits let through.
    const pairKey = `auth:login:account-ip:${email}:${ip}`;
    const accountKey = `auth:login:account:${email}`;
    const [ipLimit, pairLimit] = await Promise.all([
      this.rateLimit.hit(`auth:login:ip:${ip}`, ipLimitCount, 15 * 60, { failClosed: true }),
      this.rateLimit.hit(pairKey, 5, 15 * 60, { failClosed: true }),
    ]);
    if (!ipLimit.allowed || !pairLimit.allowed) {
      throw AppException.tooMany('Too many sign-in attempts. Try again later.');
    }
    const accountLimit = await this.rateLimit.hit(accountKey, 20, 15 * 60, { failClosed: true });
    if (!accountLimit.allowed) throw AppException.tooMany('Too many sign-in attempts. Try again later.');
    const result = await this.auth.login(email, dto.password, req.headers['user-agent']);
    if (this.rateLimit) {
      await Promise.all([
        typeof this.rateLimit.reset === 'function'
          ? Promise.all([this.rateLimit.reset(accountKey), this.rateLimit.reset(pairKey)])
          : Promise.resolve(),
        typeof this.rateLimit.decrement === 'function'
          ? this.rateLimit.decrement(`auth:login:ip:${ip}`)
          : Promise.resolve(),
      ]);
    }
    if ('mfaRequired' in result) return result;
    return this.sessionResponse(req, res, result);
  }

  /** Public: the invite token is the credential. */
  @Post('set-password')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async setPassword(@Body() dto: SetPasswordDto, @Req() req: AuthedRequest) {
    const ip = req.ip || 'unknown';
    const limit = await this.rateLimit.hit(`auth:set-password:ip:${ip}`, publicIpRateLimit(ip, 10, 500), 15 * 60, { failClosed: true });
    if (!limit.allowed) throw AppException.tooMany();
    return this.auth.setPasswordWithToken(dto.token, dto.newPassword);
  }

  @Post('mfa/verify')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async verifyMfa(
    @Body() dto: VerifyMfaDto,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const ip = req.ip || 'unknown';
    const ipKey = `auth:mfa:ip:${ip}`;
    const ipLimit = await this.rateLimit.hit(ipKey, 20, 15 * 60, { failClosed: true });
    if (!ipLimit.allowed) throw AppException.tooMany();
    const claims = readMfaChallenge(dto.challenge);
    const accountKey = `auth:mfa:account:${claims.userId}`;
    const accountLimit = await this.rateLimit.hit(accountKey, 5, 15 * 60, { failClosed: true });
    if (!accountLimit.allowed) throw AppException.tooMany();
    // The 15-minute window alone allows ~480 guesses a day to someone holding the password.
    // A daily cap bounds that to 20 regardless of challenge or source IP.
    const dailyKey = `auth:mfa:account-day:${claims.userId}`;
    const dailyLimit = await this.rateLimit.hit(dailyKey, 20, 24 * 60 * 60, { failClosed: true });
    if (!dailyLimit.allowed) throw AppException.tooMany();
    const result = await this.auth.verifyMfa(claims, dto.code, req.headers['user-agent']);
    await Promise.all([ipKey, accountKey, dailyKey].map((key) => this.rateLimit.decrement(key)));
    return {
      ...this.sessionResponse(req, res, result),
      ...(result.recoveryCodes ? { recoveryCodes: result.recoveryCodes } : {}),
    };
  }

  @Post('mfa/reset/:userId')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  resetMfa(@CurrentUser() actor: JwtUser, @Param('userId', new ParseUUIDPipe()) userId: string) {
    return this.auth.resetMfa(actor, userId);
  }

  @Post('refresh')
  @HttpCode(200)
  async refresh(
    @Body() dto: RefreshDto,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const ip = req.ip || 'unknown';
    const isLoopback =
      ip === '127.0.0.1' ||
      ip === '::1' ||
      ip === '::ffff:127.0.0.1' ||
      ip === 'localhost' ||
      ip === 'unknown';
    const relaxed = isLoopback && !getEnv().isProduction;
    const limit = await this.rateLimit.hit(`auth:refresh:ip:${ip}`, relaxed ? 1000 : 60, 15 * 60, { failClosed: true });
    if (!limit.allowed) throw AppException.tooMany();
    const token = dto.refreshToken || this.cookie(req, REFRESH_COOKIE);
    if (!token) throw AppException.unauthorized('INVALID_SESSION', 'Session is invalid or expired');
    const result = await this.auth.refresh(token, req.headers['user-agent']);
    return this.sessionResponse(req, res, result);
  }

  @Post('logout')
  @HttpCode(200)
  async logout(
    @Body() dto: LogoutDto,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const token = dto.refreshToken || this.cookie(req, REFRESH_COOKIE) || '';
    await this.auth.logout(token);
    this.clearAuthCookies(res);
    return { ok: true };
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  me(@CurrentUser() user: JwtUser) {
    return this.auth.me(user!.sub);
  }

  @Post('change-password')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  async changePassword(
    @CurrentUser() user: JwtUser,
    @Body() dto: ChangePasswordDto,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    // Bounds current-password guessing by anyone holding a stolen session.
    const limit = await this.rateLimit.hit(`auth:change-password:user:${user.sub}`, 5, 15 * 60, { failClosed: true });
    if (!limit.allowed) throw AppException.tooMany('Too many password change attempts. Try again later.');
    const result = await this.auth.changePassword(
      user.sub, dto.currentPassword, dto.newPassword, req.authMfaEnrollmentId,
    );
    return this.sessionResponse(req, res, result);
  }

  private sessionResponse(req: Request, res: Response, result: TokenPair & { user: SafeUser }) {
    setAuthCookies(res, result);
    const isMobileClient =
      req.headers['x-client-type'] === 'mobile' ||
      req.headers['x-auth-mode'] === 'bearer';
    return {
      user: result.user,
      expiresIn: result.expiresIn,
      ...(isMobileClient ? { accessToken: result.accessToken, refreshToken: result.refreshToken } : {}),
    };
  }

  private cookie(req: Request, name: string): string | undefined {
    const header = req.headers.cookie;
    if (!header) return undefined;
    for (const part of header.split(';')) {
      const index = part.indexOf('=');
      if (index < 0) continue;
      if (part.slice(0, index).trim() !== name) continue;
      try {
        return decodeURIComponent(part.slice(index + 1).trim());
      } catch {
        return part.slice(index + 1).trim();
      }
    }
    return undefined;
  }

  private clearAuthCookies(res: Response): void {
    const env = getEnv();
    const base = {
      httpOnly: true,
      secure: env.cookieSecure,
      sameSite: 'strict' as const,
      path: '/',
    };
    res.clearCookie(ACCESS_COOKIE, base);
    res.clearCookie(REFRESH_COOKIE, base);
  }
}
