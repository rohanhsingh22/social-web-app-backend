import { chatReactionSummaries, setRewardedReaction } from "@app/common/chat-reaction-reward";
import { validateVoiceMessage, VOICE_MESSAGE_BODY } from "@app/common/voice-message";
import { createHash } from "node:crypto";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma, UserStatus } from "@prisma/client";
import { isUUID } from "class-validator";
import { isAvatarVisible } from "@app/common/avatar-visibility";
import { validateChatMessageBody } from "@app/common/chat-message";
import { profileCardSelect, toProfileCard } from "@app/common/profile-card";
import { RateLimitService } from "@app/common/rate-limit.service";
import { PrismaService } from "@app/core/prisma/prisma.service";
import { ChannelsService } from "@app/modules/channels/channels.service";
import { ModerationService } from "@app/modules/moderation/moderation.service";
import { FanoutService } from "@app/realtime/fanout/fanout.service";
import { SendHomeMessageDto } from "./dto/send-home-message.dto";

const PAGE_SIZE = 40;
const messageSelect = {
  id: true,
  body: true,
  voiceAudio: true,
  createdAt: true,
  sender: {
    select: {
      id: true,
      publicUserId: true,
      profile: { select: profileCardSelect },
      settings: { select: { profileVisibility: true } },
    },
  },
} satisfies Prisma.HomeMessageSelect;

type ChatMessage = Prisma.HomeMessageGetPayload<{
  select: typeof messageSelect;
}>;

function toMessage(
  { id, body, voiceAudio, createdAt, sender }: ChatMessage,
  viewerId: string,
) {
  const avatarVisible =
    sender.id === viewerId ||
    isAvatarVisible(sender.settings?.profileVisibility);
  const { profilePicture } = toProfileCard(sender.profile, avatarVisible);
  return {
    id,
    body,
    ...(voiceAudio && { voiceAudio }),
    createdAt,
    sender: {
      id: sender.id,
      publicUserId: sender.publicUserId,
      displayName: sender.profile?.displayName ?? "Member",
      profilePicture,
    },
  };
}

@Injectable()
export class HomeChatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly channels: ChannelsService,
    private readonly moderation: ModerationService,
    private readonly rateLimit: RateLimitService,
    private readonly fanout: FanoutService,
  ) {}

  async list(userId: string, homeId: string, cursor?: string) {
    const before = cursor ? this.parseCursor(cursor) : undefined;
    await this.assertMember(this.prisma, userId, homeId);
    const restrictions = await this.channels.getChatRestrictions(userId);
    const messages = await this.prisma.homeMessage.findMany({
      where: {
        homeId,
        // Check membership on the actual history query as well as on entry.
        home: { memberships: { some: { userId } } },
        AND: [
          ...(before
            ? [
                {
                  OR: [
                    { createdAt: { lt: before.createdAt } },
                    { createdAt: before.createdAt, id: { lt: before.id } },
                  ],
                },
              ]
            : []),
          ...restrictions.map(({ otherUserId, unblockedAt }) => ({
            NOT: {
              senderId: otherUserId,
              ...(unblockedAt && { createdAt: { lte: unblockedAt } }),
            },
          })),
        ],
      },
      select: messageSelect,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: PAGE_SIZE + 1,
    });
    await this.assertMember(this.prisma, userId, homeId);
    const page = messages.slice(0, PAGE_SIZE);
    const oldest = page.at(-1);
    const reactions = await chatReactionSummaries(this.prisma, "home", page.map(({ id }) => id), userId);
    return {
      messages: page.reverse().map((message) => ({
        ...toMessage(message, userId),
        ...(reactions.has(message.id) && { reaction: reactions.get(message.id) }),
      })),
      nextCursor:
        messages.length > PAGE_SIZE && oldest
          ? `${oldest.createdAt.toISOString()}|${oldest.id}`
          : null,
      visibilityKey: createHash("sha256")
        .update(restrictions.map(({ version }) => version).join(","))
        .digest("hex"),
    };
  }

  async setReaction(userId: string, homeId: string, messageId: string, reacted: boolean) {
    await this.assertMember(this.prisma, userId, homeId, true);
    await this.rateLimit.assertAllowed(`ratelimit:home:reaction:${userId}`, 60, 60);
    const { members, reaction } = await this.prisma.$transaction(async (tx) => {
      const home = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "homes" WHERE "id" = ${homeId}::uuid FOR SHARE
      `;
      if (!home.length) throw new ForbiddenException("NOT_HOME_MEMBER");
      await this.assertMember(tx, userId, homeId, true);

      const restrictions = await this.channels.getChatRestrictions(userId, tx);
      const message = await tx.homeMessage.findFirst({
        where: {
          id: messageId,
          homeId,
          AND: restrictions.map(({ otherUserId, unblockedAt }) => ({
            NOT: { senderId: otherUserId, ...(unblockedAt && { createdAt: { lte: unblockedAt } }) },
          })),
        },
        select: { senderId: true },
      });
      if (!message) throw new NotFoundException("MESSAGE_NOT_FOUND");
      await setRewardedReaction(tx, "home", messageId, userId, message.senderId, reacted);
      const [members, summary] = await Promise.all([
        tx.homeMembership.findMany({ where: { homeId }, select: { userId: true } }),
        chatReactionSummaries(tx, "home", [messageId], userId),
      ]);
      return { members, reaction: summary.get(messageId) ?? { count: 0, reacted: false } };
    });
    void this.fanout.publishUserEvent(members.map((member) => member.userId), "home:chat:changed", { homeId });
    return { reaction };
  }

  async send(userId: string, homeId: string, input: SendHomeMessageDto) {
    const voiceAudio = input.voiceAudio === undefined
      ? undefined
      : validateVoiceMessage(input.body, input.voiceAudio);
    const text = voiceAudio ? VOICE_MESSAGE_BODY : validateChatMessageBody(input.body);
    await this.assertMember(this.prisma, userId, homeId, true);
    await this.rateLimit.assertAllowed(`ratelimit:home:chat:${userId}`, 30, 60);
    const body = voiceAudio ? text : await this.moderation.moderateChatText(text);

    const { message, members } = await this.prisma.$transaction(async (tx) => {
      // Home mutations lock this row before changing memberships.
      const home = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "homes" WHERE "id" = ${homeId}::uuid FOR SHARE
      `;
      if (!home.length) throw new ForbiddenException("NOT_HOME_MEMBER");
      await this.assertMember(tx, userId, homeId, true);
      const message = await tx.homeMessage.upsert({
        where: {
          homeId_senderId_clientId: {
            homeId,
            senderId: userId,
            clientId: input.clientId,
          },
        },
        create: { homeId, senderId: userId, clientId: input.clientId, body, ...(voiceAudio && { voiceAudio }) },
        update: { clientId: input.clientId },
        select: messageSelect,
      });
      const members = await tx.homeMembership.findMany({
        where: { homeId },
        select: { userId: true },
      });
      return { message, members };
    });
    // The event contains no content. Even a stale socket must fetch history
    // again through the current server-side membership and block checks.
    void this.fanout.publishUserEvent(
      members.map((member) => member.userId),
      "home:chat:changed",
      { homeId },
    );
    return toMessage(message, userId);
  }

  private async assertMember(
    db: Prisma.TransactionClient,
    userId: string,
    homeId: string,
    sending = false,
  ) {
    const membership = await db.homeMembership.findUnique({
      where: { homeId_userId: { homeId, userId } },
      select: { user: { select: { status: true } } },
    });
    if (
      !membership ||
      membership.user.status === UserStatus.deleted ||
      membership.user.status === UserStatus.banned
    ) {
      throw new ForbiddenException("NOT_HOME_MEMBER");
    }
    if (sending && membership.user.status === UserStatus.muted) {
      throw new ForbiddenException("USER_MUTED");
    }
  }

  private parseCursor(cursor: string) {
    const [date, id, extra] = cursor.split("|");
    const createdAt = new Date(date ?? "");
    if (
      !id ||
      extra !== undefined ||
      !isUUID(id) ||
      Number.isNaN(createdAt.getTime())
    ) {
      throw new BadRequestException("INVALID_CURSOR");
    }
    return { id, createdAt };
  }
}
