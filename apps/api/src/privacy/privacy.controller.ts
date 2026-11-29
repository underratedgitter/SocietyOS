import { Body, Controller, Delete, Get, Header, HttpCode, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { Equals, IsEmail, IsOptional, IsString, Length, Matches } from 'class-validator';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard, JwtUser } from '../auth/jwt-auth.guard';
import { BIOMETRIC_NOTICE_VERSION } from './privacy-policy';
import { PrivacyService } from './privacy.service';

class CorrectProfileDto {
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsOptional()
  @IsString()
  @Length(2, 100)
  name?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\+?[0-9][0-9 -]{5,18}[0-9]$/)
  phone?: string | null;

  @IsOptional()
  @IsEmail()
  @Length(3, 254)
  email?: string;

  @IsOptional()
  @IsString()
  @Length(1, 128)
  currentPassword?: string;
}

class GrantBiometricConsentDto {
  @Equals(BIOMETRIC_NOTICE_VERSION)
  noticeVersion!: string;
}

@Controller('privacy')
@UseGuards(JwtAuthGuard)
export class PrivacyController {
  constructor(private readonly privacy: PrivacyService) {}

  @Post('me/export')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('Content-Disposition', 'attachment; filename="societyos-personal-data.json"')
  exportOwn(@CurrentUser() actor: JwtUser) {
    return this.privacy.export(actor.sub);
  }

  @Post('societies/:societyId/residents/:userId/export')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('Content-Disposition', 'attachment; filename="societyos-personal-data.json"')
  exportResident(@CurrentUser() actor: JwtUser,
    @Param('societyId', ParseUUIDPipe) societyId: string, @Param('userId', ParseUUIDPipe) userId: string) {
    return this.privacy.export(actor.sub, userId, societyId);
  }

  @Patch('me/profile')
  @Header('Cache-Control', 'no-store')
  correctProfile(@CurrentUser() actor: JwtUser, @Body() dto: CorrectProfileDto) {
    return this.privacy.correctProfile(actor.sub, dto);
  }

  @Get('me/erasure')
  @Header('Cache-Control', 'no-store')
  erasureStatus(@CurrentUser() actor: JwtUser) {
    return this.privacy.getErasureStatus(actor.sub);
  }

  @Post('me/erasure')
  @Header('Cache-Control', 'no-store')
  requestErasure(@CurrentUser() actor: JwtUser) {
    return this.privacy.requestErasure(actor.sub);
  }

  @Post('societies/:societyId/erasures/:requestId/approve')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  approveSociety(@CurrentUser() actor: JwtUser, @Param('societyId', ParseUUIDPipe) societyId: string,
    @Param('requestId', ParseUUIDPipe) id: string) {
    return this.privacy.reviewErasure(actor.sub, id, false, societyId);
  }

  @Post('societies/:societyId/erasures/:requestId/execute')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  executeSociety(@CurrentUser() actor: JwtUser, @Param('societyId', ParseUUIDPipe) societyId: string,
    @Param('requestId', ParseUUIDPipe) id: string) {
    return this.privacy.reviewErasure(actor.sub, id, true, societyId);
  }

  @Post('platform/erasures/:requestId/approve')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  approvePlatform(@CurrentUser() actor: JwtUser, @Param('requestId', ParseUUIDPipe) id: string) {
    return this.privacy.reviewErasure(actor.sub, id, false);
  }

  @Post('platform/erasures/:requestId/execute')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  executePlatform(@CurrentUser() actor: JwtUser, @Param('requestId', ParseUUIDPipe) id: string) {
    return this.privacy.reviewErasure(actor.sub, id, true);
  }

  @Get('me/societies/:societyId/biometrics')
  @Header('Cache-Control', 'no-store')
  biometricConsent(@CurrentUser() actor: JwtUser, @Param('societyId', ParseUUIDPipe) societyId: string) {
    return this.privacy.getBiometricConsent(actor.sub, societyId);
  }

  @Post('me/societies/:societyId/biometrics')
  @Header('Cache-Control', 'no-store')
  grantBiometrics(@CurrentUser() actor: JwtUser, @Param('societyId', ParseUUIDPipe) societyId: string,
    @Body() _dto: GrantBiometricConsentDto) {
    return this.privacy.recordBiometricConsent(actor.sub, societyId, true);
  }

  @Delete('me/societies/:societyId/biometrics')
  @Header('Cache-Control', 'no-store')
  withdrawBiometrics(@CurrentUser() actor: JwtUser, @Param('societyId', ParseUUIDPipe) societyId: string) {
    return this.privacy.recordBiometricConsent(actor.sub, societyId, false);
  }
}
