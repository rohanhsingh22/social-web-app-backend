import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { NotificationType, Prisma } from '@prisma/client';
import { Queue } from 'bullmq';
import {
  NOTIFICATIONS_QUEUE,
  NOTIFICATION_CREATE_JOB,
} from '@app/common/queues';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { notificationAllowed } from '@app/common/notification-preferences';
import { FanoutService } from '@app/realtime/fanout/fanout.service';

const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 50;
const DM_PREVIEW_MAX_LENGTH = 80;
export const NOTIFICATION_AUTHOR_KEYS = ['requesterId', 'userId', 'senderId'];

export type CreateNotificationInput = {
  recipientId: string;
  type: NotificationType;
  title: string;
  body?: string;
  metadata?: Prisma.InputJsonValue;
  expiresAt?: Date;
};

export type NotificationJobData = {
  recipientId: string;
  type: NotificationType;
  title: string;
  body?: string;
  metadata?: Prisma.InputJsonValue;
};

// Single notification system for Launch 1. Only the four approved types are
// creatable through the typed helpers below; feature modules must not write
// to the notifications table directly.
@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    @InjectQueue(NOTIFICATIONS_QUEUE)
    private readonly queue?: Queue<NotificationJobData>,
    @Optional()
    private readonly fanout?: FanoutService,
  ) {}

  async create(input: CreateNotificationInput, db: Prisma.TransactionClient = this.prisma) {
    return db.notification.create({
      data: {
        recipientId: input.recipientId,
        type: input.type,
        title: input.title,
        body: input.body,
        metadata: input.metadata ?? undefined,
        expiresAt: input.expiresAt,
      },
    });
  }

  async createForDelivery(input: CreateNotificationInput) {
    const metadata = input.metadata;
    const userIds = new Set([input.recipientId]);
    if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
      for (const key of NOTIFICATION_AUTHOR_KEYS) {
        const value = (metadata as Prisma.InputJsonObject)[key];
        if (typeof value === 'string') userIds.add(value);
      }
    }

    const notification = await this.prisma.$transaction(async (tx) => {
      const users = await tx.$queryRaw<{ id: string; notifications?: Prisma.JsonValue }[]>`
        SELECT u."id", s."notifications" FROM "users" u
        LEFT JOIN "user_settings" s ON s."user_id" = u."id"
        WHERE u."id" IN (${Prisma.join([...userIds].map((id) => Prisma.sql`${id}::uuid`))})
        ORDER BY u."id" FOR KEY SHARE OF u
      `;
      if (users.length !== userIds.size) return null;
      const prefs = users.find(({ id }) => id === input.recipientId)?.notifications;
      const category = input.type === 'new_dm' ? 'directMessages'
        : input.type === 'channel_mention' ? 'channelMentions'
        : input.type === 'legal_notice' ? null : 'connectionRequests';
      const details = metadata && typeof metadata === 'object' && !Array.isArray(metadata)
        ? metadata as Prisma.InputJsonObject : undefined;
      const channelId = typeof details?.channelId === 'string' ? details.channelId : undefined;
      if (category && !notificationAllowed(prefs, category, channelId)) return null;
      return this.create(input, tx);
    });
    if (notification) void this.fanout?.publishUserEvent([input.recipientId], 'notification:new', { notification });
    return notification;
  }

  async connectionRequest(
    recipientId: string,
    details: { requesterId: string; requesterName: string; connectionId: string },
  ) {
    return this.createFailOpen({
      recipientId,
      type: NotificationType.connection_request,
      title: 'New connection request',
      body: `${details.requesterName} wants to connect`,
      metadata: {
        requesterId: details.requesterId,
        connectionId: details.connectionId,
      },
    });
  }

  async connectionAccepted(
    recipientId: string,
    details: { userId: string; userName: string; conversationId?: string },
  ) {
    return this.createFailOpen({
      recipientId,
      type: NotificationType.connection_accepted,
      title: 'Connection accepted',
      body: `${details.userName} accepted your request`,
      metadata: {
        userId: details.userId,
        conversationId: details.conversationId ?? null,
      },
    });
  }

  async newDirectMessage(
    recipientId: string,
    details: {
      senderId: string;
      senderName: string;
      conversationId: string;
      messageId: string;
      preview: string;
    },
  ) {
    const preview =
      details.preview.length > DM_PREVIEW_MAX_LENGTH
        ? `${details.preview.slice(0, DM_PREVIEW_MAX_LENGTH)}…`
        : details.preview;

    return this.createFailOpen({
      recipientId,
      type: NotificationType.new_dm,
      title: 'New direct message',
      body: `${details.senderName}: ${preview}`,
      metadata: {
        senderId: details.senderId,
        conversationId: details.conversationId,
        messageId: details.messageId,
      },
    });
  }

  async legalNotice(
    recipientId: string,
    details: { title: string; body: string; adminId?: string },
  ) {
    if (!details.title.trim() || !details.body.trim()) {
      throw new BadRequestException('NOTICE_CONTENT_REQUIRED');
    }

    return this.create({
      recipientId,
      type: NotificationType.legal_notice,
      title: details.title.trim(),
      body: details.body.trim(),
      metadata: { adminId: details.adminId ?? null },
    });
  }

  async channelMention(
    recipientId: string,
    details: { senderId: string; channelId: string; channelSlug: string; messageId: string },
  ) {
    return this.createFailOpen({
      recipientId,
      type: NotificationType.channel_mention,
      title: 'You were mentioned',
      body: 'Someone mentioned your HiRotoli ID in a channel.',
      metadata: details,
    });
  }

  async list(userId: string, cursor?: string, limitValue?: string) {
    const totalStart = Date.now();
    const limit = this.parseLimit(limitValue);
    const cursorDate = cursor ? this.parseCursor(cursor) : undefined;

    const [notifications, unreadCount] = await Promise.all([
      this.prisma.notification.findMany({
        where: {
          recipientId: userId,
          ...(cursorDate ? { createdAt: { lt: cursorDate } } : {}),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      }),
      this.prisma.notification.count({
        where: { recipientId: userId, readAt: null },
      }),
    ]);
    this.logger.debug(
      `notifications.list user=${userId} total=${(Date.now() - totalStart).toFixed(1)}ms count=${notifications.length} unread=${unreadCount}`,
    );

    const hasMore = notifications.length > limit;
    const page = hasMore ? notifications.slice(0, limit) : notifications;

    return {
      notifications: page,
      pageInfo: {
        hasMore,
        nextCursor: hasMore
          ? page[page.length - 1]?.createdAt.toISOString() ?? null
          : null,
      },
      unreadCount,
    };
  }

  async unreadCount(userId: string) {
    // Dedicated cheap query for badges/polling: avoids transferring full
    // pages when only the count is needed.
    const count = await this.prisma.notification.count({
      where: { recipientId: userId, readAt: null },
    });

    return { unreadCount: count };
  }

  async unreadDirectMessageCounts(userId: string) {
    const notifications = await this.prisma.notification.findMany({
      where: { recipientId: userId, type: NotificationType.new_dm, readAt: null },
      select: { metadata: true },
    });
    const counts = new Map<string, number>();
    for (const { metadata } of notifications) {
      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
        continue;
      }
      const { conversationId } = metadata;
      if (typeof conversationId === 'string') {
        counts.set(conversationId, (counts.get(conversationId) ?? 0) + 1);
      }
    }
    return counts;
  }

  async markRead(userId: string, id: string) {
    const marked = await this.prisma.notification.updateMany({
      where: { id, recipientId: userId, readAt: null },
      data: { readAt: new Date() },
    });

    if (marked.count === 0) {
      const exists = await this.prisma.notification.findFirst({
        where: { id, recipientId: userId },
        select: { id: true },
      });

      if (!exists) {
        throw new NotFoundException('NOTIFICATION_NOT_FOUND');
      }
    }

    return { ok: true };
  }

  async markAllRead(userId: string, conversationId?: string) {
    const marked = await this.prisma.notification.updateMany({
      where: {
        recipientId: userId,
        readAt: null,
        ...(conversationId
          ? {
              metadata: {
                path: ['conversationId'],
                equals: conversationId,
              },
            }
          : {}),
      },
      data: { readAt: new Date() },
    });

    return { ok: true, marked: marked.count };
  }

  // Stable dedupe key per domain event so double submits and queue
  // redeliveries collapse to one job instead of duplicate rows. Completed
  // jobs age out after an hour, so genuinely repeated events (e.g. a
  // re-request long after a cancel) still notify.
  private dedupeKey(input: CreateNotificationInput): string | undefined {
    const meta = (
      typeof input.metadata === 'object' && input.metadata !== null
        ? input.metadata
        : {}
    ) as Record<string, unknown>;
    const target = [
      meta.connectionId,
      meta.messageId,
      meta.conversationId,
      meta.senderId,
      meta.requesterId,
      meta.userId,
    ].find((value): value is string => typeof value === 'string' && value.length > 0);

    if (!target) {
      return undefined;
    }

    return `notif:${input.type}:${input.recipientId}:${target}`;
  }

  // Feature-flow helpers never break the triggering request: delivery is
  // asynchronous (worker) with a synchronous fallback, and any failure is
  // logged, not thrown. The domain write already succeeded by the time
  // these run.
  private async createFailOpen(input: CreateNotificationInput) {
    if (this.queue) {
      try {
        const jobId = this.dedupeKey(input);
        await this.queue.add(
          NOTIFICATION_CREATE_JOB,
          {
            recipientId: input.recipientId,
            type: input.type,
            title: input.title,
            body: input.body,
            metadata: input.metadata,
          } satisfies NotificationJobData,
          {
            ...(jobId ? { jobId } : {}),
            attempts: 5,
            backoff: { type: 'exponential', delay: 2000 },
            removeOnComplete: { age: 3600, count: 100 },
            removeOnFail: { age: 3600, count: 1000 },
          },
        );
        return null;
      } catch (error) {
        this.logger.warn(
          `Notification queue unavailable, creating directly: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        );
      }
    }

    try {
      return await this.createForDelivery(input);
    } catch (error) {
      this.logger.warn(
        `Notification ${input.type} to ${input.recipientId} dropped: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
      return null;
    }
  }

  private parseLimit(value?: string) {
    const limit = Number(value ?? DEFAULT_LIST_LIMIT);

    if (!Number.isInteger(limit) || limit < 1) {
      throw new BadRequestException('INVALID_LIMIT');
    }

    return Math.min(limit, MAX_LIST_LIMIT);
  }

  private parseCursor(cursor: string) {
    const date = new Date(cursor);

    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('INVALID_CURSOR');
    }

    return date;
  }
}
