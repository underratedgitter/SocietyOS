import {
  ArgumentsHost, BadRequestException, Body, CanActivate, Catch, Controller, ExecutionContext,
  HttpCode, HttpException, HttpStatus, Injectable, Logger, Post, Req, UseFilters, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';
import { AuthedRequest, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AppException } from '../common/app.exception';
import { AuditService } from '../common/audit.service';
import { AuthzService } from '../common/authz.service';
import { Response } from 'express';
import { HttpExceptionFilter, resolveRequestId } from '../common/http-exception.filter';
import { PrismaService } from '../common/prisma.service';
import { RateLimitService } from '../common/rate-limit.service';
import { isRlsUuid, runWithRlsBypass } from '../common/rls-context';
import { GUARD_GATE_OPEN_ACTION, GuardGateOpenService } from './guard-gate-open.service';

class GuardGateOpenDto {
  @IsUUID()
  accessPointId!: string;

  @IsUUID()
  accessEventId!: string;
}

@Injectable()
export class GuardGateOpenGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtAuthGuard,
    private readonly rateLimit: RateLimitService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthedRequest>();
    try {
      await this.jwt.authenticate(request);
    } catch (error) {
      await this.checkLimit(request);
      throw error;
    }
    await this.checkLimit(request);
    return true;
  }

  private async checkLimit(request: AuthedRequest): Promise<void> {
    const actor = request.user ? `user:${request.user.sub}` : `ip:${request.ip ?? 'unknown'}`;
    const limit = await this.rateLimit.hit(`guard-gate-open:${actor}`, 20, 60);
    if (!limit.allowed) throw AppException.tooMany('Too many gate open attempts. Try again shortly.');
  }
}

@Catch()
export class GuardGateOpenFilter extends HttpExceptionFilter {
  private readonly attemptLogger = new Logger(GuardGateOpenFilter.name);

  constructor(
    private readonly audit: AuditService,
    private readonly prisma: PrismaService,
  ) {
    super();
  }

  async catch(exception: unknown, host: ArgumentsHost): Promise<void> {
    const request = host.switchToHttp().getRequest<AuthedRequest>();
    const body: unknown = request.body;
    const submitted = body && typeof body === 'object' ? body : {};
    const accessEventId = 'accessEventId' in submitted && isRlsUuid(submitted.accessEventId) ? submitted.accessEventId : undefined;
    const accessPointId = 'accessPointId' in submitted && isRlsUuid(submitted.accessPointId) ? submitted.accessPointId : undefined;
    const outcome = exception instanceof AppException ? exception.code
      : exception instanceof BadRequestException ? 'VALIDATION_FAILED' : 'INTERNAL_ERROR';
    // Attempts that never reached an authorization decision belong to no tenant: log them rather
    // than letting an anonymous caller or a flood fill a society's audit trail.
    const status = exception instanceof HttpException ? exception.getStatus() : undefined;
    if (status === HttpStatus.UNAUTHORIZED || status === HttpStatus.TOO_MANY_REQUESTS) {
      this.attemptLogger.warn(`Guard gate open refused (${outcome}) for ${request.user ? `user ${request.user.sub}` : `ip ${request.ip ?? 'unknown'}`}`);
      return super.catch(exception, host);
    }
    // A failed authorization has no membership. Attribute it to the access point's society only
    // when the caller is an active member there (for example a resident probing the endpoint);
    // a foreign access point id must not write rows into another tenant's audit trail.
    const societyId = request.membership?.societyId
      ?? (request.user && accessPointId ? await this.societyOfMember(request.user.sub, accessPointId) : undefined);
    if (!request.membership && request.user && accessPointId && !societyId) {
      this.attemptLogger.warn(`Guard gate open refused (${outcome}) for user ${request.user.sub}: access point is outside their societies`);
      return super.catch(exception, host);
    }
    const record = () => this.audit.record({
      societyId,
      actorUserId: request.user?.sub,
      actorRole: request.membership?.role,
      action: GUARD_GATE_OPEN_ACTION,
      entityType: 'AccessEvent',
      entityId: accessEventId,
      meta: { accessPointId, outcome },
    });
    if (request.membership) await record();
    else await runWithRlsBypass('GUARD_GATE_OPEN_AUDIT', record);
    // The shared filter masks every 5xx. These two are expected outcomes whose message tells the
    // guard to open the gate manually, so they are returned as written.
    if (exception instanceof AppException && exception.getStatus() >= HttpStatus.INTERNAL_SERVER_ERROR) {
      const response = host.switchToHttp().getResponse<Response>();
      const requestId = resolveRequestId(request, response);
      this.attemptLogger.warn(`Guard gate open failed (${exception.code}) (${requestId})`);
      if (!response.headersSent) response.status(exception.getStatus()).json({ code: exception.code, message: exception.message, requestId });
      return;
    }
    super.catch(exception, host);
  }

  private async societyOfMember(userId: string, accessPointId: string): Promise<string | undefined> {
    const accessPoint = await runWithRlsBypass('TENANT_RESOLVE', () => this.prisma.accessPoint.findUnique({
      where: { id: accessPointId },
      select: { societyId: true, society: { select: { memberships: { where: { userId, status: 'ACTIVE' }, select: { id: true } } } } },
    }));
    return accessPoint?.society.memberships.length ? accessPoint.societyId : undefined;
  }
}

@ApiTags('access')
@Controller('access')
export class GuardGateOpenController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly gateOpen: GuardGateOpenService,
  ) {}

  @Post('open-gate')
  @UseGuards(GuardGateOpenGuard)
  @UseFilters(GuardGateOpenFilter)
  @HttpCode(200)
  @ApiBearerAuth()
  async open(@Req() request: AuthedRequest, @Body() dto: GuardGateOpenDto) {
    const actorUserId = request.user!.sub;
    const accessPoint = await runWithRlsBypass('TENANT_RESOLVE', () => this.prisma.accessPoint.findUnique({
      where: { id: dto.accessPointId }, select: { societyId: true },
    }));
    if (!accessPoint) throw AppException.forbidden('WRONG_ACCESS_POINT', 'Access point not found');
    request.membership = await this.authz.society(actorUserId, accessPoint.societyId, ['GUARD']);
    return this.gateOpen.open(accessPoint.societyId, actorUserId, dto.accessPointId, dto.accessEventId);
  }
}
