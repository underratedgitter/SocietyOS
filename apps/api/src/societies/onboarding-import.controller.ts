import { Body, Controller, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard, JwtUser } from '../auth/jwt-auth.guard';
import { RequireRoles } from '../auth/require-roles.decorator';
import { SocietyScopeGuard } from '../auth/society-scope.guard';
import { ImportCsvDto } from './onboarding-import.dto';
import { OnboardingImportService } from './onboarding-import.service';

@ApiTags('society')
@ApiBearerAuth()
@Controller('societies/:societyId/import')
@UseGuards(JwtAuthGuard, SocietyScopeGuard)
@RequireRoles('SOCIETY_ADMIN')
export class OnboardingImportController {
  constructor(private readonly onboarding: OnboardingImportService) {}

  @Post('preview')
  @HttpCode(200)
  preview(@CurrentUser() user: JwtUser, @Param('societyId') societyId: string, @Body() dto: ImportCsvDto) {
    return this.onboarding.preview(user.sub, societyId, dto.csv);
  }

  @Post('commit')
  @HttpCode(200)
  commit(@CurrentUser() user: JwtUser, @Param('societyId') societyId: string, @Body() dto: ImportCsvDto) {
    return this.onboarding.commit(user.sub, societyId, dto.csv);
  }
}
