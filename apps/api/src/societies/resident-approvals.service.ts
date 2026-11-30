import { Injectable } from '@nestjs/common';
import { AppException } from '../common/app.exception';
import { AuthzService } from '../common/authz.service';
import { PrismaService } from '../common/prisma.service';
import { getEnv } from '../config';
import { NotificationsService } from '../notifications/notifications.service';

@Injectable()
export class ResidentApprovalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly notifications: NotificationsService,
  ) {}

  async list(actorUserId: string, societyId: string) {
    await this.authz.society(actorUserId, societyId, ['SOCIETY_ADMIN']);
    const requests = await this.prisma.societyMembership.findMany({
      where: { societyId, role: 'RESIDENT', status: 'PENDING_APPROVAL' },
      select: {
        user: { select: { id: true, name: true, email: true, phone: true } },
        requestedFlat: { select: { id: true, flatNumber: true, building: { select: { name: true } } } },
        requestedRelationship: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'asc' },
    });
    return requests.map(({ user, requestedFlat, requestedRelationship, createdAt }) => ({
      userId: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      createdAt,
      requestedFlat: requestedFlat && {
        id: requestedFlat.id,
        flatNumber: requestedFlat.flatNumber,
        building: requestedFlat.building.name,
        relationship: requestedRelationship,
      },
    }));
  }

  async decide(actorUserId: string, societyId: string, userId: string, reason?: string) {
    await this.authz.society(actorUserId, societyId, ['SOCIETY_ADMIN']);
    const status = reason === undefined ? 'ACTIVE' : 'DISABLED';
    const action = status === 'ACTIVE' ? 'RESIDENT_APPROVED' : 'RESIDENT_REJECTED';
    return this.prisma.$transaction(async (tx) => {
      const request = await tx.societyMembership.findFirst({
        where: { societyId, userId, role: 'RESIDENT' },
        select: {
          id: true,
          requestedFlatId: true,
          requestedRelationship: true,
          user: { select: { email: true, phone: true } },
          society: { select: { name: true } },
        },
      });
      if (!request) throw AppException.notFound('RESIDENT_REQUEST_NOT_FOUND', 'Resident registration not found');
      const changed = await tx.societyMembership.updateMany({
        where: { id: request.id, status: 'PENDING_APPROVAL' },
        data: { status, requestedFlatId: null, requestedRelationship: null },
      });
      if (changed.count !== 1) {
        throw AppException.conflict('RESIDENT_REQUEST_ALREADY_REVIEWED', 'This resident registration is no longer pending');
      }

      const flatId = request.requestedFlatId;
      const relationship = request.requestedRelationship;
      if (status === 'ACTIVE' && flatId && relationship) {
        if (!await tx.flat.findFirst({ where: { id: flatId, building: { societyId } }, select: { id: true } })) {
          throw AppException.conflict('RESIDENT_REQUEST_FLAT_UNAVAILABLE', 'The requested flat no longer belongs to this society');
        }
        await tx.residentFlatMembership.upsert({
          where: { flatId_userId: { flatId, userId } },
          create: { flatId, userId, relationship },
          update: { endedAt: null, relationship },
        });
      }

      await tx.auditLog.create({
        data: {
          societyId, actorUserId, actorRole: 'SOCIETY_ADMIN', action,
          entityType: 'User', entityId: userId,
          meta: { requestedFlatId: flatId, requestedRelationship: relationship, ...(reason === undefined ? {} : { reason }) },
        },
      });
      const channel = request.user.phone ? 'SMS' : getEnv().notificationWebhookUrl ? 'EMAIL' : null;
      if (channel) {
        const body = reason === undefined
          ? `Your registration for ${request.society.name} was approved. You can now sign in to SocietyOS.`
          : `Your registration for ${request.society.name} was rejected. Reason: ${reason}`;
        await this.notifications.enqueue({
          societyId, userId, channel, template: action, payload: { email: request.user.email, body },
        }, tx);
      }
      return { userId, status };
    });
  }
}
