import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { SocietyScopeGuard } from './society-scope.guard';
import { FlatScopeGuard } from './flat-scope.guard';
import { OidcController } from './oidc.controller';
import { OidcProvider } from './oidc-provider';
import { OidcTransactions } from './oidc-transactions';
import { PlatformAdminInvitesService } from './platform-admin-invites.service';
import { PlatformAdminInvitesController } from './platform-admin-invites.controller';

@Module({
  controllers: [AuthController, OidcController, PlatformAdminInvitesController],
  providers: [AuthService, JwtAuthGuard, SocietyScopeGuard, FlatScopeGuard, OidcProvider, OidcTransactions, PlatformAdminInvitesService],
  exports: [AuthService, JwtAuthGuard, SocietyScopeGuard, FlatScopeGuard],
})
export class AuthModule {}
