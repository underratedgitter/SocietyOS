import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { SocietiesController } from './societies.controller';
import { SocietiesService } from './societies.service';
import { CommunityController } from './community.controller';
import { CommunityService } from './community.service';
import { PollsExpensesController } from './polls-expenses.controller';
import { PollsService } from './polls.service';
import { ExpensesService } from './expenses.service';
import { IdempotencyService } from '../visitors/idempotency.service';
import { AuthModule } from '../auth/auth.module';
import { ResidentApprovalsService } from './resident-approvals.service';

@Module({
  imports: [AuthModule, NotificationsModule],
  controllers: [SocietiesController, CommunityController, PollsExpensesController],
  providers: [SocietiesService, CommunityService, PollsService, ExpensesService, IdempotencyService, ResidentApprovalsService],
  exports: [SocietiesService, CommunityService],
})
export class SocietiesModule {}
