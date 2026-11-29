import { PrivacyModule } from './privacy/privacy.module';
import 'reflect-metadata';
import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from './common/prisma.module';
import { RlsContextMiddleware } from './common/rls-context';
import { AuthModule } from './auth/auth.module';
import { SocietiesModule } from './societies/societies.module';
import { VisitorsModule } from './visitors/visitors.module';
import { DevicesModule } from './devices/devices.module';
import { AccessModule } from './access/access.module';
import { NotificationsModule } from './notifications/notifications.module';
import { RegistrationModule } from './registration/registration.module';
import { RelativesModule } from './relatives/relatives.module';
import { PaymentsModule } from './payments/payments.module';
import { HealthController } from './health.controller';

@Module({
  imports: [
    PrivacyModule,
    ConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    AuthModule,
    SocietiesModule,
    VisitorsModule,
    DevicesModule,
    AccessModule,
    NotificationsModule,
    RegistrationModule,
    RelativesModule,
    PaymentsModule,
  ],
  controllers: [HealthController],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RlsContextMiddleware).forRoutes('*path');
  }
}
