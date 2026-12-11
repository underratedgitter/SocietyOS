import { Module } from '@nestjs/common';
import { SocietiesController } from './societies.controller';
import { SocietiesService } from './societies.service';
import { CommunityController } from './community.controller';
import { CommunityService } from './community.service';
import { PollsExpensesController } from './polls-expenses.controller';
import { OnboardingImportController } from './onboarding-import.controller';
import { OnboardingImportService } from './onboarding-import.service';
import { PollsService } from './polls.service';
import { ExpensesService } from './expenses.service';
import { IdempotencyService } from '../visitors/idempotency.service';
import { AuthModule } from '../auth/auth.module';
import { DevicesModule } from '../devices/devices.module';

@Module({
  imports: [AuthModule, DevicesModule],
  controllers: [SocietiesController, CommunityController, PollsExpensesController, OnboardingImportController],
  providers: [SocietiesService, CommunityService, PollsService, ExpensesService, IdempotencyService, OnboardingImportService],
  exports: [SocietiesService, CommunityService],
})
export class SocietiesModule {}
