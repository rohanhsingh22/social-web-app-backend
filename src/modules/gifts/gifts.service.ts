import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  ConnectionStatus,
  MessageStatus,
  Prisma,
  UserStatus,
} from "@prisma/client";
import { PrismaService } from "@app/core/prisma/prisma.service";
import { ChannelsService } from "@app/modules/channels/channels.service";
import { FanoutService } from "@app/realtime/fanout/fanout.service";
import {
  DAILY_GIFT_LIMIT,
  DAILY_RECIPIENT_LIMIT,
  GIFT_CATALOG,
  WEEKLY_ACTIVITY,
} from "./gift-catalog";
import { SendGiftDto } from "./gifts.dto";

function utcDay(now: Date) {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
}

function weekStart(now: Date) {
  const start = utcDay(now);
  start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  return start;
}

@Injectable()
export class GiftsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly channels: ChannelsService,
    private readonly fanout: FanoutService,
  ) {}

  async dashboard(userId: string) {
    const periodStart = weekStart(new Date());
    const [balance, activity, settings, totals] = await Promise.all([
      this.balance(this.prisma, userId),
      this.weeklyProgress(this.prisma, userId, periodStart),
      this.prisma.userSettings.findUnique({
        where: { userId },
        select: { showGiftTotals: true },
      }),
      this.totals(this.prisma, userId),
    ]);
    return {
      balance,
      catalog: GIFT_CATALOG,
      activity,
      showGiftTotals: settings?.showGiftTotals ?? false,
      totals,
    };
  }

  async profile(viewerId: string, publicId: string) {
    return this.serializable(async (db) => {
      const user = await db.user.findUnique({
        where: { publicUserId: publicId.toUpperCase() },
        select: {
          id: true,
          status: true,
          settings: { select: { showGiftTotals: true } },
        },
      });
      if (
        !user ||
        user.status === UserStatus.deleted ||
        user.status === UserStatus.banned ||
        (await this.isBlocked(db, viewerId, user.id))
      ) {
        throw new NotFoundException("PROFILE_NOT_FOUND");
      }
      return {
        canSend:
          viewerId !== user.id &&
          (await this.areConnected(db, viewerId, user.id)),
        totals:
          viewerId === user.id || user.settings?.showGiftTotals
            ? await this.totals(db, user.id)
            : null,
      };
    });
  }

  async setPrivacy(userId: string, showGiftTotals: boolean) {
    await this.prisma.userSettings.upsert({
      where: { userId },
      update: { showGiftTotals },
      create: { userId, showGiftTotals },
    });
    return { showGiftTotals };
  }

  async claimWeekly(userId: string) {
    const periodStart = weekStart(new Date());
    return this.serializable(async (db) => {
      await this.assertActive(db, userId);
      const progress = await this.weeklyProgress(db, userId, periodStart);
      if (progress.claimed) {
        return {
          balance: await this.balance(db, userId),
          alreadyClaimed: true,
        };
      }
      if (progress.days < WEEKLY_ACTIVITY.requiredDays) {
        throw new BadRequestException("WEEKLY_ACTIVITY_INCOMPLETE");
      }
      await db.coinActivityClaim.create({
        data: { userId, activityKey: WEEKLY_ACTIVITY.key, periodStart },
      });
      await db.eventCoinTransaction.create({
        data: {
          userId,
          amount: WEEKLY_ACTIVITY.reward,
          reason: "weekly_chat_reward",
          metadata: {
            activityKey: WEEKLY_ACTIVITY.key,
            periodStart: periodStart.toISOString(),
          },
        },
      });
      const wallet = await db.eventCoinWallet.upsert({
        where: { userId },
        update: { balance: { increment: WEEKLY_ACTIVITY.reward } },
        create: { userId, balance: WEEKLY_ACTIVITY.reward },
      });
      return { balance: wallet.balance, alreadyClaimed: false };
    });
  }

  async send(senderId: string, input: SendGiftDto) {
    const definition = GIFT_CATALOG.find(({ key }) => key === input.giftKey);
    if (!definition) throw new BadRequestException("INVALID_GIFT");
    if ((input.source === "profile") === Boolean(input.sourceId)) {
      throw new BadRequestException("INVALID_GIFT_SOURCE");
    }
    const publicId = input.recipientPublicId.toUpperCase();
    const today = utcDay(new Date());
    const result = await this.serializable(async (db) => {
      await this.assertActive(db, senderId);
      const recipient = await db.user.findUnique({
        where: { publicUserId: publicId },
        select: {
          id: true,
          status: true,
          settings: { select: { directMessages: true } },
        },
      });
      if (
        !recipient ||
        recipient.status === UserStatus.banned ||
        recipient.status === UserStatus.deleted
      ) {
        throw new NotFoundException("GIFT_RECIPIENT_NOT_FOUND");
      }
      if (senderId === recipient.id)
        throw new BadRequestException("SELF_GIFT_NOT_ALLOWED");

      const previous = await db.socialGift.findUnique({
        where: { senderId_requestId: { senderId, requestId: input.requestId } },
      });
      if (previous) {
        if (
          previous.recipientId !== recipient.id ||
          previous.giftKey !== definition.key ||
          previous.source !== input.source ||
          previous.sourceId !== (input.sourceId ?? null)
        ) {
          throw new ConflictException("GIFT_REQUEST_ID_REUSED");
        }
        return {
          gift: previous,
          balance: await this.balance(db, senderId),
          created: false,
        };
      }

      if (await this.isBlocked(db, senderId, recipient.id)) {
        throw new ForbiddenException("GIFT_ACCESS_DENIED");
      }
      await this.assertSource(db, senderId, recipient.id, input);
      if (
        input.source === "dm" &&
        recipient.settings?.directMessages === "nobody"
      ) {
        throw new ForbiddenException("GIFT_ACCESS_DENIED");
      }
      const count = await db.socialGift.groupBy({
        by: ["recipientId"],
        where: { senderId, createdAt: { gte: today } },
        _count: { _all: true },
      });
      const sentToday = count.reduce((sum, row) => sum + row._count._all, 0);
      const sentToRecipient =
        count.find((row) => row.recipientId === recipient.id)?._count._all ?? 0;
      if (
        sentToday >= DAILY_GIFT_LIMIT ||
        sentToRecipient >= DAILY_RECIPIENT_LIMIT
      ) {
        throw new HttpException(
          "GIFT_DAILY_LIMIT",
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      const debit = await db.eventCoinWallet.updateMany({
        where: { userId: senderId, balance: { gte: definition.cost } },
        data: { balance: { decrement: definition.cost } },
      });
      if (!debit.count)
        throw new BadRequestException("INSUFFICIENT_EVENT_COINS");

      const gift = await db.socialGift.create({
        data: {
          senderId,
          recipientId: recipient.id,
          requestId: input.requestId,
          giftKey: definition.key,
          coinCost: definition.cost,
          appreciationPoints: definition.points,
          source: input.source,
          sourceId: input.sourceId,
        },
      });
      await db.eventCoinTransaction.create({
        data: {
          userId: senderId,
          amount: -definition.cost,
          reason: "social_gift",
          metadata: { giftId: gift.id },
        },
      });
      const conversationId = input.source === "dm" ? input.sourceId : undefined;
      if (conversationId) {
        await db.directMessage.create({
          data: {
            senderId,
            conversationId,
            body: `Sent a ${definition.label} gift`,
            giftKey: definition.key,
          },
        });
        await db.conversation.update({
          where: { id: conversationId },
          data: { updatedAt: gift.createdAt },
        });
      }
      const notification = await db.notification.create({
        data: {
          recipientId: recipient.id,
          type: "gift_received",
          title: "You received a gift",
          body: `${definition.icon} ${definition.label} · +${definition.points} appreciation`,
          metadata: {
            giftId: gift.id,
            ...(conversationId && { conversationId }),
          },
        },
      });
      return { gift, balance: await this.balance(db, senderId), created: true, notification };
    });

    if (result.created) {
      void this.fanout.publishUserEvent(
        [result.gift.recipientId],
        "notification:new",
        { notification: result.notification },
      );
      if (input.source === "dm") {
        void this.fanout.publishUserEvent(
          [senderId, result.gift.recipientId],
          "dm:gifts:changed",
          {
            conversationId: input.sourceId,
          },
        );
      }
    }
    return {
      giftId: result.gift.id,
      balance: result.balance,
      alreadySent: !result.created,
    };
  }

  private async assertSource(
    db: Prisma.TransactionClient,
    senderId: string,
    recipientId: string,
    input: SendGiftDto,
  ) {
    const sourceId = input.sourceId;
    if (input.source === "channel" && sourceId) {
      const message = await this.channels.getVisibleGiftMessage(
        db,
        sourceId,
        senderId,
      );
      if (message.senderId === recipientId) return;
    } else if (input.source === "home" && sourceId) {
      const message = await db.homeMessage.findUnique({
        where: { id: sourceId },
        select: {
          senderId: true,
          home: { select: { memberships: { select: { userId: true } } } },
        },
      });
      const members = message?.home.memberships.map(({ userId }) => userId);
      if (
        message?.senderId === recipientId &&
        members?.includes(senderId) &&
        members.includes(recipientId)
      )
        return;
    } else if (await this.areConnected(db, senderId, recipientId)) {
      if (input.source === "profile") return;
      if (input.source === "dm" && sourceId) {
        const conversation = await db.conversation.findUnique({
          where: { id: sourceId },
          select: { type: true, members: { select: { userId: true } } },
        });
        const members = conversation?.members.map(({ userId }) => userId);
        if (
          conversation?.type === "direct" &&
          members?.length === 2 &&
          members.includes(senderId) &&
          members.includes(recipientId)
        )
          return;
      }
    }
    throw new ForbiddenException("GIFT_ACCESS_DENIED");
  }

  private async weeklyProgress(
    db: Prisma.TransactionClient,
    userId: string,
    periodStart: Date,
  ) {
    const periodEnd = new Date(periodStart);
    periodEnd.setUTCDate(periodEnd.getUTCDate() + 7);
    const [claim, rows] = await Promise.all([
      db.coinActivityClaim.findUnique({
        where: {
          userId_activityKey_periodStart: {
            userId,
            activityKey: WEEKLY_ACTIVITY.key,
            periodStart,
          },
        },
      }),
      db.$queryRaw<Array<{ days: number }>>`
        SELECT COUNT(DISTINCT day)::int AS days FROM (
          SELECT ("created_at" AT TIME ZONE 'UTC')::date AS day FROM "channel_messages"
          WHERE "sender_id" = ${userId}::uuid AND "status" = ${MessageStatus.active}::"MessageStatus"
            AND "created_at" >= ${periodStart} AND "created_at" < ${periodEnd}
          UNION
          SELECT ("created_at" AT TIME ZONE 'UTC')::date AS day FROM "home_messages"
          WHERE "sender_id" = ${userId}::uuid
            AND "created_at" >= ${periodStart} AND "created_at" < ${periodEnd}
        ) AS activity
      `,
    ]);
    return {
      ...WEEKLY_ACTIVITY,
      periodStart,
      periodEnd,
      days: Math.min(rows[0]?.days ?? 0, WEEKLY_ACTIVITY.requiredDays),
      claimed: Boolean(claim),
    };
  }

  private async totals(db: Prisma.TransactionClient, recipientId: string) {
    const totals = await db.socialGift.aggregate({
      where: { recipientId },
      _count: { _all: true },
      _sum: { appreciationPoints: true },
    });
    return {
      count: totals._count._all,
      points: totals._sum.appreciationPoints ?? 0,
    };
  }

  private async balance(db: Prisma.TransactionClient, userId: string) {
    const wallet = await db.eventCoinWallet.findUnique({
      where: { userId },
      select: { balance: true },
    });
    return wallet?.balance ?? 0;
  }

  private async assertActive(db: Prisma.TransactionClient, userId: string) {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { status: true },
    });
    if (user?.status !== UserStatus.active)
      throw new ForbiddenException("GIFT_ACCOUNT_RESTRICTED");
  }

  private async isBlocked(
    db: Prisma.TransactionClient,
    first: string,
    second: string,
  ) {
    return Boolean(
      await db.block.findFirst({
        where: {
          OR: [
            { blockerId: first, blockedUserId: second },
            { blockerId: second, blockedUserId: first },
          ],
        },
        select: { id: true },
      }),
    );
  }

  private async areConnected(
    db: Prisma.TransactionClient,
    first: string,
    second: string,
  ) {
    const [userLowId, userHighId] = [first, second].sort();
    const connection = await db.connection.findUnique({
      where: { userLowId_userHighId: { userLowId, userHighId } },
      select: { status: true },
    });
    return connection?.status === ConnectionStatus.accepted;
  }

  private async serializable<T>(
    operation: (db: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    // Retrying from a fresh snapshot makes uniqueness races replay-safe and
    // keeps concurrent gifts from slipping past daily limits.
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return await this.prisma.$transaction(operation, {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        });
      } catch (error) {
        if (
          !(error instanceof Prisma.PrismaClientKnownRequestError) ||
          (error.code !== "P2034" && error.code !== "P2002")
        )
          throw error;
      }
    }
    throw new ServiceUnavailableException("GIFT_RETRY");
  }
}
