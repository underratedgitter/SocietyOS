import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createHmac } from 'crypto';
import { Notification, Prisma } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { runWithRlsBypass } from '../common/rls-context';
import { getEnv } from '../config';
import { SmsDispatcherService } from './sms-dispatcher.service';
import { EmailDispatcherService } from './email-dispatcher.service';
import { WhatsappDispatcherService } from './whatsapp-dispatcher.service';
import { PushDispatcherService } from './push-dispatcher.service';
import { NotificationPayload } from './notification-payload';

const MAX_ATTEMPTS = 5;
/** Rows claimed per drain across all channels (oldest first). */
const DRAIN_BATCH = 40;
/** Deliveries in flight per channel; one slow provider can occupy only its own lane. */
const CHANNEL_CONCURRENCY = 4;
/** Backstop on a single channel send, matching the providers' own 8 s request timeout. */
const SEND_TIMEOUT_MS = 8000;
const CHANNELS: readonly NotificationChannelType[] = ['PUSH', 'SMS', 'EMAIL', 'WHATSAPP'];

export type NotificationChannelType = 'PUSH' | 'SMS' | 'EMAIL' | 'WHATSAPP';


/**
 * Link to the visitor's pass page. The QR token goes in the URL fragment, which browsers never
 * send to a server, so it stays out of access logs; the page renders the QR client-side.
 */
export function passQrUrl(passId: string, qrToken: string): string {
  return `${getEnv().webUrl}/p/${encodeURIComponent(passId)}#qr=${encodeURIComponent(qrToken)}`;
}
function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

@Injectable()
export class NotificationsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationsService.name);
  private timer: NodeJS.Timeout | null = null;
  /** Channels with a drain lane in progress; a stuck channel never blocks the others. */
  private readonly busyChannels = new Set<NotificationChannelType>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly smsDispatcher: SmsDispatcherService,
    private readonly whatsappDispatcher: WhatsappDispatcherService,
    private readonly pushDispatcher: PushDispatcherService,
    private readonly emailDispatcher: EmailDispatcherService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.drain(), 5000);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async enqueue(input: {
    societyId?: string;
    userId?: string;
    channel: NotificationChannelType;
    template: string;
    payload: Prisma.InputJsonObject;
  }, tx: Prisma.TransactionClient = this.prisma): Promise<void> {
    await tx.notification.create({
      data: {
        societyId: input.societyId,
        userId: input.userId,
        channel: input.channel,
        template: input.template,
        payload: input.payload,
        nextAttemptAt: new Date(),
      },
    });
  }

  /**
   * High-level automation: Notify visitor and host upon pass creation.
   */
  async notifyPassCreated(params: {
    societyId: string;
    flatId: string;
    flatNumber?: string;
    visitorName: string;
    visitorPhone?: string | null;
    hostUserId: string;
    pin?: string;
    qrToken?: string;
    validFrom: Date;
    validUntil: Date;
    passId: string;
  }): Promise<void> {
    const validWindow = `${params.validFrom.toLocaleDateString()} ${params.validFrom.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} - ${params.validUntil.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    const commonPayload = {
      passId: params.passId,
      flatId: params.flatId,
      flatNumber: params.flatNumber,
      visitorName: params.visitorName,
      validWindow,
    };
    // Credentials go only to the visitor's own phone, never into push payloads (a third-party
    // relay); the host already has them in the create response.
    const visitorCredentials = {
      pin: params.pin,
      // The /p page renders the QR from the link fragment; without a token it has nothing to show.
      ...(params.qrToken ? { passUrl: passQrUrl(params.passId, params.qrToken) } : {}),
    };

    // 1. Notify visitor via SMS if phone is present
    if (params.visitorPhone) {
      await this.enqueue({
        societyId: params.societyId,
        channel: 'SMS',
        template: 'VISITOR_PASS_ISSUED',
        payload: {
          ...commonPayload,
          ...visitorCredentials,
          phone: params.visitorPhone,
        },
      });

      // 2. Notify visitor via WhatsApp
      await this.enqueue({
        societyId: params.societyId,
        channel: 'WHATSAPP',
        template: 'VISITOR_PASS_ISSUED',
        payload: {
          ...commonPayload,
          ...visitorCredentials,
          phone: params.visitorPhone,
        },
      });
    }

    // 3. Notify host resident via Mobile Push
    await this.enqueue({
      societyId: params.societyId,
      userId: params.hostUserId,
      channel: 'PUSH',
      template: 'VISITOR_PASS_ISSUED',
      payload: commonPayload,
    });
  }

  /**
   * High-level automation: Notify visitor and host when pass is approved.
   */
  async notifyPassApproved(params: {
    societyId: string;
    flatNumber?: string;
    visitorName: string;
    visitorPhone?: string | null;
    hostUserId?: string | null;
    pin?: string;
    qrToken?: string;
    validFrom: Date;
    validUntil: Date;
    passId: string;
  }): Promise<void> {
    const validWindow = `${params.validFrom.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} - ${params.validUntil.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    const commonPayload = {
      passId: params.passId,
      flatNumber: params.flatNumber,
      visitorName: params.visitorName,
      validWindow,
    };

    if (params.visitorPhone) {
      // Credentials only to the visitor's phone; the approver gets them in the API response.
      const visitorPayload = {
        ...commonPayload,
        pin: params.pin,
        phone: params.visitorPhone,
        ...(params.qrToken ? { passUrl: passQrUrl(params.passId, params.qrToken) } : {}),
      };
      await this.enqueue({
        societyId: params.societyId,
        channel: 'SMS',
        template: 'VISITOR_PASS_APPROVED',
        payload: visitorPayload,
      });
      await this.enqueue({
        societyId: params.societyId,
        channel: 'WHATSAPP',
        template: 'VISITOR_PASS_APPROVED',
        payload: visitorPayload,
      });
    }

    if (params.hostUserId) {
      await this.enqueue({
        societyId: params.societyId,
        userId: params.hostUserId,
        channel: 'PUSH',
        template: 'VISITOR_PASS_APPROVED',
        payload: commonPayload,
      });
    }
  }

  /**
   * High-level automation: Notify visitor and host when pass is revoked.
   */
  async notifyPassRevoked(params: {
    societyId: string;
    flatNumber?: string;
    visitorName: string;
    visitorPhone?: string | null;
    hostUserId?: string | null;
    passId: string;
  }): Promise<void> {
    const commonPayload = {
      passId: params.passId,
      flatNumber: params.flatNumber,
      visitorName: params.visitorName,
    };

    if (params.visitorPhone) {
      await this.enqueue({
        societyId: params.societyId,
        channel: 'SMS',
        template: 'VISITOR_PASS_REVOKED',
        payload: { ...commonPayload, phone: params.visitorPhone },
      });
    }

    if (params.hostUserId) {
      await this.enqueue({
        societyId: params.societyId,
        userId: params.hostUserId,
        channel: 'PUSH',
        template: 'VISITOR_PASS_REVOKED',
        payload: commonPayload,
      });
    }
  }

  /**
   * High-level automation: Gate arrival alerts (Push + SMS + WhatsApp).
   */
  async notifyGateArrival(params: {
    societyId: string;
    hostUserId: string;
    visitorName: string;
    accessPointName?: string;
    flatNumber?: string;
  }): Promise<void> {
    const payload = {
      visitorName: params.visitorName,
      accessPointName: params.accessPointName,
      flatNumber: params.flatNumber,
      at: new Date().toISOString(),
    };

    // 1. Mobile Push
    await this.enqueue({
      societyId: params.societyId,
      userId: params.hostUserId,
      channel: 'PUSH',
      template: 'VISITOR_ARRIVED',
      payload,
    });

    // 2. Fetch host resident's phone number to send SMS / WhatsApp arrival alert
    const hostUser = await this.prisma.user.findUnique({
      where: { id: params.hostUserId },
      select: { phone: true },
    });

    if (hostUser?.phone) {
      await this.enqueue({
        societyId: params.societyId,
        userId: params.hostUserId,
        channel: 'SMS',
        template: 'VISITOR_ARRIVED',
        payload: { ...payload, phone: hostUser.phone },
      });

      await this.enqueue({
        societyId: params.societyId,
        userId: params.hostUserId,
        channel: 'WHATSAPP',
        template: 'VISITOR_ARRIVED',
        payload: { ...payload, phone: hostUser.phone },
      });
    }
  }

  /** The outbox dispatcher delivers for every society, so it runs as an RLS bypass. */
  drain(): Promise<void> {
    return runWithRlsBypass('NOTIFICATION_OUTBOX_DRAIN', () => this.drainAllSocieties());
  }

  private async drainAllSocieties(): Promise<void> {
    const lanes = CHANNELS.filter((channel) => !this.busyChannels.has(channel));
    if (lanes.length === 0) return;
    lanes.forEach((channel) => this.busyChannels.add(channel));
    try {
      const now = new Date();
      const pending = await this.prisma.notification.findMany({
        where: {
          channel: { in: lanes },
          status: 'PENDING',
          attempts: { lt: MAX_ATTEMPTS },
          OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
        },
        orderBy: { createdAt: 'asc' },
        take: DRAIN_BATCH,
      });

      await Promise.all(
        lanes.map(async (channel) => {
          try {
            await this.drainLane(pending.filter((notification) => notification.channel === channel));
          } finally {
            this.busyChannels.delete(channel);
          }
        }),
      );
    } catch (error) {
      this.logger.warn(`Outbox drain failed: ${String(error)}`);
    } finally {
      lanes.forEach((channel) => this.busyChannels.delete(channel));
    }
  }

  /** Delivers one channel's rows in creation order with at most CHANNEL_CONCURRENCY in flight. */
  private async drainLane(lane: Notification[]): Promise<void> {
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < lane.length) {
        const notification = lane[next++];
        try {
          await this.deliverClaimed(notification);
        } catch (error) {
          this.logger.warn(`Outbox bookkeeping failed for ${notification.id}: ${String(error)}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CHANNEL_CONCURRENCY, lane.length) }, worker));
  }

  private async deliverClaimed(notification: Notification): Promise<void> {
    const claimed = await this.prisma.notification.updateMany({
      where: {
        id: notification.id,
        status: 'PENDING',
        attempts: notification.attempts,
      },
      data: {
        attempts: { increment: 1 },
        nextAttemptAt: new Date(Date.now() + 60_000),
      },
    });
    if (claimed.count !== 1) return;

    try {
      await this.deliver(
        notification.channel as NotificationChannelType,
        notification.template,
        notification.payload as NotificationPayload,
        notification.userId,
      );
      const sanitizedPayload = this.stripCredentials(notification.payload);
      await this.prisma.notification.update({
        where: { id: notification.id },
        data: {
          status: 'SENT',
          sentAt: new Date(),
          lastError: null,
          nextAttemptAt: null,
          payload: sanitizedPayload as Prisma.InputJsonValue,
        },
      });
    } catch (error) {
      const attempts = notification.attempts + 1;
      const isFailed = attempts >= MAX_ATTEMPTS;
      const sanitizedPayload = isFailed ? this.stripCredentials(notification.payload) : undefined;
      await this.prisma.notification.update({
        where: { id: notification.id },
        data: {
          status: isFailed ? 'FAILED' : 'PENDING',
          lastError: String(error).slice(0, 500),
          nextAttemptAt: isFailed ? null : new Date(Date.now() + 60_000 * attempts),
          ...(sanitizedPayload !== undefined ? { payload: sanitizedPayload as Prisma.InputJsonValue } : {}),
        },
      });
      this.logger.warn(`Notification ${notification.id} delivery failed (attempt ${attempts}): ${String(error)}`);
    }
  }

  /** Removes plaintext credentials (PIN, and the pass and password-set links that carry a token). */
  private stripCredentials(payload: unknown): unknown {
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const copy = { ...(payload as Record<string, unknown>) };
      delete copy.pin;
      delete copy.passUrl;
      delete copy.setPasswordUrl;
      return copy;
    }
    return payload;
  }

  private async deliver(
    channel: NotificationChannelType,
    template: string,
    payload: NotificationPayload,
    userId?: string | null,
  ): Promise<void> {
    const targetUser = userId || (payload.targetUserId as string | undefined);

    // 1. Channel Dispatching, bounded so a hung provider frees its slot and the row retries
    await withTimeout(this.dispatch(channel, template, payload, targetUser), SEND_TIMEOUT_MS, `${channel} send`);

    // 2. Webhook Dispatching (if configured)
    const env = getEnv();
    if (env.notificationWebhookUrl) {
      await this.fireWebhook(env.notificationWebhookUrl, env.notificationWebhookSecret, {
        channel,
        template,
        payload,
        userId,
      });
    }
  }

  private async dispatch(
    channel: NotificationChannelType,
    template: string,
    payload: NotificationPayload,
    targetUser: string | null | undefined,
  ): Promise<void> {
    switch (channel) {
      case 'SMS': {
        const phone = payload.phone || (targetUser ? await this.getUserPhone(targetUser) : null);
        if (phone) {
          await this.smsDispatcher.sendSms(phone, template, payload);
        } else {
          throw new Error('NO_RECIPIENT: SMS requires a recipient phone');
        }
        break;
      }
      case 'WHATSAPP': {
        const phone = payload.phone || (targetUser ? await this.getUserPhone(targetUser) : null);
        if (phone) {
          await this.whatsappDispatcher.sendWhatsapp(phone, template, payload);
        } else {
          throw new Error('NO_RECIPIENT: WhatsApp requires a recipient phone');
        }
        break;
      }
      case 'PUSH': {
        if (targetUser) {
          const res = await this.pushDispatcher.sendToUser(targetUser, template, payload);
          if (res.sentCount === 0 && res.failedCount > 0) {
            throw new Error(`Push notification delivery failed for user ${targetUser} (${res.failedCount} devices failed)`);
          }
        } else if (payload.token) {
          const res = await this.pushDispatcher.sendExpoPushBatch([
            {
              to: payload.token,
              ...this.pushDispatcher.formatPushPayload(template, payload),
              data: payload,
            },
          ]);
          if (res.sent === 0 && res.failed > 0) {
            throw new Error(`Push notification delivery failed for token ${payload.token}`);
          }
        }
        break;
      }
      case 'EMAIL': {
        const email = payload.email || (targetUser ? await this.getUserEmail(targetUser) : null);
        if (!email) throw new Error('NO_RECIPIENT: Email requires a recipient address');
        await this.emailDispatcher.sendEmail(email, template, payload);
        break;
      }
    }
  }

  private async getUserEmail(userId: string): Promise<string | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true },
    });
    return user?.email ?? null;
  }

  private async getUserPhone(userId: string): Promise<string | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { phone: true },
    });
    return user?.phone ?? null;
  }

  private async fireWebhook(
    url: string,
    secret: string | undefined,
    data: NotificationPayload,
  ): Promise<void> {
    const body = JSON.stringify(data);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (secret) {
      headers['x-societyos-signature'] = createHmac('sha256', secret).update(body).digest('hex');
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Notification webhook returned HTTP ${response.status}`);
    } finally {
      clearTimeout(timeout);
    }
  }
}
