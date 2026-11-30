import { Module } from '@nestjs/common';
import { AccessController } from './access.controller';
import { AccessBackfillController } from './access-backfill.controller';
import { AccessEngineService } from './access-engine.service';
import { AuthModule } from '../auth/auth.module';
import { DevicesModule } from '../devices/devices.module';
import { VisitorsModule } from '../visitors/visitors.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { GuardGateOpenController } from './guard-gate-open.http';
import { GuardGateOpenService } from './guard-gate-open.service';

@Module({
  imports: [AuthModule, DevicesModule, VisitorsModule, NotificationsModule],
  controllers: [AccessController, AccessBackfillController, GuardGateOpenController],
  providers: [AccessEngineService, GuardGateOpenService],
})
export class AccessModule {}
