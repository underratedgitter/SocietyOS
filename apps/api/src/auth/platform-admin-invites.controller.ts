import { Body, Controller, Header, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { Request } from 'express';
import { AppException } from '../common/app.exception';
import { RateLimitService } from '../common/rate-limit.service';
import { AuthedRequest, JwtAuthGuard } from './jwt-auth.guard';
import { PlatformAdminInvitesService } from './platform-admin-invites.service';

export class IssuePlatformAdminInviteDto {
  @IsEmail()
  @MaxLength(254)
  email!: string;

  @Transform(({ value }: { value: unknown }) => typeof value === 'string' ? value.trim() : value)
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name!: string;

  @IsString()
  @Matches(/^[0-9]{6}$/)
  code!: string;
}

export class AcceptPlatformAdminInviteDto {
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  token!: string;

  @IsString()
  @MinLength(12)
  @MaxLength(72)
  password!: string;
}

@ApiTags('auth')
@Controller('auth/platform-admin-invites')
export class PlatformAdminInvitesController {
  constructor(
    private readonly platformAdminInvites: PlatformAdminInvitesService,
    private readonly rateLimit: RateLimitService,
  ) {}

  @Post()
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @Header('Cache-Control', 'no-store')
  async issuePlatformAdminInvite(@Req() req: AuthedRequest, @Body() dto: IssuePlatformAdminInviteDto) {
    if (!req.user?.isPlatformAdmin || !req.authMfaEnrollmentId) {
      throw AppException.forbidden('PLATFORM_ADMIN_REQUIRED', 'Only platform administrators can issue invitations');
    }
    const key = `auth:platform-invite:issue:${req.user.sub}`;
    const limit = await this.rateLimit.hit(key, 5, 15 * 60, { failClosed: true });
    if (!limit.allowed) throw AppException.tooMany();
    const invite = await this.platformAdminInvites.issue(req.user.sub, req.authMfaEnrollmentId, dto);
    await this.rateLimit.decrement(key);
    return invite;
  }

  @Post('accept')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async acceptPlatformAdminInvite(@Req() req: Request, @Body() dto: AcceptPlatformAdminInviteDto) {
    const limit = await this.rateLimit.hit(`auth:platform-invite:accept:${req.ip || 'unknown'}`, 20, 15 * 60, { failClosed: true });
    if (!limit.allowed) throw AppException.tooMany();
    return this.platformAdminInvites.accept(dto.token, dto.password);
  }
}
