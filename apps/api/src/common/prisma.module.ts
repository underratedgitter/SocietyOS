import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { AuditService } from './audit.service';
import { RateLimitService } from './rate-limit.service';
import { AuthzService } from './authz.service';
import { MaintenanceService } from './maintenance.service';
import { RlsContextMiddleware } from './rls-context';

@Global()
@Module({
  providers: [
    PrismaService,
    AuditService,
    RateLimitService,
    AuthzService,
    MaintenanceService,
    RlsContextMiddleware,
  ],
  exports: [
    PrismaService,
    AuditService,
    RateLimitService,
    AuthzService,
    MaintenanceService,
    RlsContextMiddleware,
  ],
})
export class PrismaModule {}
