import { Body, Controller, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsISO8601, IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';
import { AuthedRequest, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RequireRoles } from '../auth/require-roles.decorator';
import { SocietyScopeGuard } from '../auth/society-scope.guard';
import { AppException } from '../common/app.exception';
import { PrismaService } from '../common/prisma.service';
import { getEnv } from '../config';

/** Guard workstation clocks may run slightly ahead of the server. */
const FUTURE_SKEW_TOLERANCE_MS = 120_000;

export class BackfillAccessEventDto {
  @IsUUID()
  accessPointId!: string;

  @IsUUID('4')
  requestId!: string;

  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/)
  occurredAt!: string;

  @Transform(({ value }: { value: unknown }) => typeof value === 'string' ? value.trim() : value)
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  logReference!: string;
}

function clampToServerTime(submittedAt: Date, serverNow: Date): Date {
  return submittedAt.getTime() > serverNow.getTime() ? serverNow : submittedAt;
}

@ApiTags('access')
@ApiBearerAuth()
@Controller('societies/:societyId/access-events')
@UseGuards(JwtAuthGuard, SocietyScopeGuard)
export class AccessBackfillController {
  constructor(private readonly prisma: PrismaService) {}

  @Post('backfill')
  @RequireRoles('SOCIETY_ADMIN', 'GUARD')
  async backfill(@Req() req: AuthedRequest, @Body() dto: BackfillAccessEventDto) {
    const actorUserId = req.user!.sub;
    const { societyId, role: actorRole } = req.membership!;
    const accessPointId = dto.accessPointId.toLowerCase();
    const requestId = dto.requestId.toLowerCase();
    const submittedAt = new Date(dto.occurredAt);
    const { logReference } = dto;
    const replay = async () => {
      const event = await this.prisma.accessEvent.findFirst({
        where: { societyId, requestId, backfilledAt: { not: null } },
      });
      if (event && (
        event.backfilledByUserId !== actorUserId || event.accessPointId !== accessPointId
        || event.requestedAt.getTime() !== clampToServerTime(submittedAt, event.backfilledAt ?? event.requestedAt).getTime()
        || !event.meta || typeof event.meta !== 'object' || Array.isArray(event.meta) || event.meta.logReference !== logReference
      )) {
        throw AppException.conflict('BACKFILL_REQUEST_ID_REUSED', 'This request ID was used for a different entry');
      }
      return event;
    };
    const previous = await replay();
    if (previous) return previous;

    const backfilledAt = new Date();
    const windowHours = getEnv().accessBackfillWindowHours;
    const age = backfilledAt.getTime() - submittedAt.getTime();
    if (!Number.isFinite(age) || age < -FUTURE_SKEW_TOLERANCE_MS || age > windowHours * 3_600_000) {
      throw AppException.badRequest('BACKFILL_TIME_OUT_OF_RANGE', `Entry time must be within the last ${windowHours} hours`);
    }
    const requestedAt = clampToServerTime(submittedAt, backfilledAt);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const accessPoint = await tx.accessPoint.findFirst({
          where: { id: accessPointId, societyId },
          select: { id: true },
        });
        if (!accessPoint) throw AppException.notFound('ACCESS_POINT_NOT_FOUND', 'Access point not found in this society');

        const event = await tx.accessEvent.create({
          data: {
            societyId, accessPointId, requestId, requestedAt, backfilledAt,
            decision: 'AUTHORIZED', reasonCode: 'OUTAGE_BACKFILL', source: 'OUTAGE_BACKFILL',
            backfilledByUserId: actorUserId, meta: { logReference },
          },
        });
        await tx.auditLog.create({
          data: {
            societyId, actorUserId, actorRole, action: 'ACCESS_EVENT_BACKFILLED',
            entityType: 'AccessEvent', entityId: event.id,
            meta: { accessPointId, occurredAt: requestedAt.toISOString(), logReference },
          },
        });
        return event;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const previous = await replay();
        if (previous) return previous;
      }
      throw error;
    }
  }
}
