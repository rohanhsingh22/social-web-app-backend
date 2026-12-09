import { chatReactionSummaries, setRewardedReaction } from "@app/common/chat-reaction-reward";
import { validateVoiceMessage, VOICE_MESSAGE_BODY } from "@app/common/voice-message";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import {
  ConnectionStatus,
  MessageStatus,
  Prisma,
  UserStatus,
} from "@prisma/client";
import { PrismaService } from "@app/core/prisma/prisma.service";
import { ModerationService } from "@app/modules/moderation/moderation.service";
import { profileCardSelect, toProfileCard } from "@app/common/profile-card";
import {
  formatPerfMs,
  perfElapsedMs,
  perfNow,
} from "@app/common/perf";
import {
  applyAvatarVisibility,
  fetchAvatarVisibility,
} from "@app/common/avatar-visibility";
import { NotificationsService } from "@app/modules/notifications/notifications.service";
import { validateChatMessageBody } from "@app/common/chat-message";
import { PresenceService } from "@app/realtime/presence/presence.service";

const DEFAULT_MESSAGE_LIMIT = 50;
const MAX_MESSAGE_LIMIT = 100;

type ConversationWithMembers = Prisma.ConversationGetPayload<{
  include: {
    members: {
      include: {
        user: {
          select: {
            id: true;
            publicUserId: true;
            profile: {
              select: ReturnType<DirectMessagesService["publicProfileSelect"]>;
            };
          };
        };
      };
    };
  };
}>;

type DirectMessageWithSender = Prisma.DirectMessageGetPayload<{
  include: {
    sender: {
      select: {
        id: true;
        publicUserId: true;
        profile: {
          select: ReturnType<DirectMessagesService["senderProfileSelect"]>;
        };
      };
    };
  };
}>;

@Injectable()
export class DirectMessagesService {
  private readonly logger = new Logger(DirectMessagesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly moderation: ModerationService,
    private readonly notifications: NotificationsService,
    private readonly presence: PresenceService,
  ) {}

  async listConversations(userId: string) {
    const totalStart = perfNow();
    const memberships = await this.prisma.conversationMember.findMany({
      where: {
        userId,
        conversation: {
          type: "direct",
          members: {
            some: {
              userId: { not: userId },
              user: {
                OR: [
                  {
                    connectionsSent: {
                      some: {
                        receiverId: userId,
                        status: ConnectionStatus.accepted,
                      },
                    },
                  },
                  {
                    connectionsGot: {
                      some: {
                        requesterId: userId,
                        status: ConnectionStatus.accepted,
                      },
                    },
                  },
                ],
                blocksMade: { none: { blockedUserId: userId } },
                blocksReceived: { none: { blockerId: userId } },
              },
            },
          },
        },
      },
      orderBy: { conversation: { updatedAt: "desc" } },
      include: {
        conversation: {
          include: {
            members: {
              include: {
                user: {
                  select: {
                    id: true,
                    publicUserId: true,
                    status: true,
                    settings: { select: { hideHomeOnline: true } },
                    profile: { select: this.publicProfileSelect() },
                  },
                },
              },
            },
            messages: {
              where: { status: MessageStatus.active },
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              take: 1,
              omit: { voiceAudio: true },
              include: {
                sender: {
                  select: {
                    id: true,
                    publicUserId: true,
                    profile: { select: this.senderProfileSelect() },
                  },
                },
              },
            },
          },
        },
      },
    });
    const directMemberships = memberships.filter(
      ({ conversation }) => conversation.members.length === 2,
    );

    this.logger.debug(
      `dm.listConversations user=${userId} count=${directMemberships.length} total=${formatPerfMs(perfElapsedMs(totalStart))}`,
    );

    const recipientIds = new Set(
      directMemberships.flatMap(({ conversation }) =>
        conversation.members
          .filter(
            (member) =>
              member.userId !== userId &&
              member.user.status === UserStatus.active &&
              !member.user.settings?.hideHomeOnline,
          )
          .map((member) => member.userId),
      ),
    );
    const [avatars, recipientPresence, unreadCounts] = await Promise.all([
      this.avatarVisibility(
        userId,
        directMemberships.flatMap((membership) => [
          ...membership.conversation.members.map((member) => member.userId),
          ...membership.conversation.messages.map((message) => message.sender.id),
        ]),
      ),
      Promise.all(
        Array.from(
          recipientIds,
          async (id) =>
            [id, await this.presence.isUserOnline(id).catch(() => false)] as const,
        ),
      ),
      this.notifications.unreadDirectMessageCounts(userId),
    ]);
    const onlineByUserId = new Map(recipientPresence);

    return directMemberships.map(({ conversation }) => ({
      ...this.mapConversation(conversation, userId, avatars),
      unreadCount: unreadCounts.get(conversation.id) ?? 0,
      recipientOnline: conversation.members.some(
        (member) =>
          member.userId !== userId && onlineByUserId.get(member.userId) === true,
      ),
      latestMessage: conversation.messages[0]
        ? this.mapMessage(conversation.messages[0], avatars)
        : null,
    }));
  }

  async getRecipientPresence(userId: string, conversationId: string) {
    const conversation = await this.getConversationForUser(userId, conversationId);
    const recipientId = await this.assertDirectConversationAccess(
      conversation,
      userId,
    );
    const settings = await this.prisma.userSettings.findUnique({
      where: { userId: recipientId },
      select: { hideHomeOnline: true },
    });
    if (settings?.hideHomeOnline) {
      return { online: false, offlineForSeconds: null };
    }

    const online = await this.presence.isUserOnline(recipientId);
    return {
      online,
      offlineForSeconds: online
        ? null
        : await this.presence.offlineForSeconds(recipientId),
    };
  }

  async getMessages(
    userId: string,
    conversationId: string,
    cursor?: string,
    limitValue?: string,
  ) {
    const totalStart = perfNow();
    const convStart = perfNow();
    const conversation = await this.getConversationForUser(
      userId,
      conversationId,
    );
    const convMs = perfElapsedMs(convStart);

    const limit = this.parseLimit(limitValue);
    // Access checks (user/block/connection) and the message page are
    // independent once the conversation members are known: run them
    // concurrently to save one sequential DB round trip. If the access
    // check rejects, the messages result is discarded and the error
    // propagates, so authorization is not weakened.
    const messagesStart = perfNow();
    const [messages] = await Promise.all([
      this.prisma.directMessage.findMany({
        where: {
          conversationId,
          status: MessageStatus.active,
          ...(cursor
            ? {
                createdAt: {
                  lt: this.parseCursor(cursor),
                },
              }
            : {}),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
        include: {
          sender: {
            select: {
              id: true,
              publicUserId: true,
              profile: { select: this.senderProfileSelect() },
            },
          },
        },
      }),
      this.assertDirectConversationAccess(conversation, userId),
    ]);
    const messagesMs = perfElapsedMs(messagesStart);

    const hasMore = messages.length > limit;
    const page = hasMore ? messages.slice(0, limit) : messages;
    const nextCursor = hasMore
      ? page[page.length - 1]?.createdAt.toISOString()
      : null;
    const mapStart = perfNow();

    this.logger.debug(
      `dm.getMessages conv=${conversationId} total=${formatPerfMs(perfElapsedMs(totalStart))} convLoad=${formatPerfMs(convMs)} checks+messages=${formatPerfMs(messagesMs)} count=${page.length}`,
    );

    const avatars = await this.avatarVisibility(userId, [
      ...conversation.members.map((member) => member.userId),
      ...page.map((message) => message.sender.id),
    ]);

    const reactions = await chatReactionSummaries(this.prisma, "dm", page.map(({ id }) => id), userId);
    const mapped = {
      conversation: this.mapConversation(conversation, userId, avatars),
      messages: page.reverse().map((message) => ({
        ...this.mapMessage(message, avatars),
        ...(reactions.has(message.id) && { reaction: reactions.get(message.id) }),
      })),
      pageInfo: {
        hasMore,
        nextCursor,
      },
    };
    this.logger.debug(
      `dm.getMessages conv=${conversationId} map=${formatPerfMs(perfElapsedMs(mapStart))}`,
    );

    return mapped;
  }

  async createMessage(userId: string, conversationId: string, body?: string, voiceInput?: unknown) {
    const voiceAudio = voiceInput === undefined ? undefined : validateVoiceMessage(body, voiceInput);
    const bodyText = voiceAudio ? VOICE_MESSAGE_BODY : this.normalizeBody(body ?? "");
    const conversation = await this.getConversationForUser(
      userId,
      conversationId,
    );
    await this.assertDirectConversationAccess(conversation, userId, {
      requireSenderCanMessage: true,
    });
    const moderatedBody = voiceAudio ? bodyText : await this.moderation.moderateChatText(bodyText);

    const message = await this.prisma.directMessage.create({
      data: {
        conversationId,
        senderId: userId,
        body: moderatedBody,
        ...(voiceAudio && { voiceAudio }),
      },
      include: {
        sender: {
          select: {
            id: true,
            publicUserId: true,
            profile: { select: this.senderProfileSelect() },
          },
        },
      },
    });

    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: { updatedAt: new Date() },
      select: { id: true },
    });

    const senderName = message.sender.profile?.displayName ?? 'Someone';

    for (const recipientUserId of conversation.members
      .map((member) => member.userId)
      .filter((memberUserId) => memberUserId !== userId)) {
      await this.notifications.newDirectMessage(recipientUserId, {
        senderId: userId,
        senderName,
        conversationId,
        messageId: message.id,
        preview: moderatedBody,
      });
    }

    // Broadcast payload: the sender's own setting applies to every
    // viewer (including the sender).
    const avatars = await fetchAvatarVisibility(this.prisma, [userId]);

    return {
      message: this.mapMessage(message, avatars),
      recipientUserIds: conversation.members
        .map((member) => member.userId)
        .filter((memberUserId) => memberUserId !== userId),
    };
  }

  async setReaction(userId: string, conversationId: string, messageId: string, reacted: boolean) {
    return this.prisma.$transaction(async (db) => {
      const conversation = await this.getConversationForUser(userId, conversationId, db);
      await this.assertDirectConversationAccess(conversation, userId, { requireSenderCanMessage: true }, db);
      const message = await db.directMessage.findFirst({
        where: { id: messageId, conversationId, status: MessageStatus.active, giftKey: null },
        select: { senderId: true },
      });
      if (!message) throw new NotFoundException("MESSAGE_NOT_FOUND");
      await setRewardedReaction(db, "dm", messageId, userId, message.senderId, reacted);
      const summary = await chatReactionSummaries(db, "dm", [messageId], userId);
      return {
        reaction: summary.get(messageId) ?? { count: 0, reacted: false },
        memberIds: conversation.members.map(({ userId: memberId }) => memberId),
      };
    });
  }

  async getConversationForUser(userId: string, conversationId: string, db: Prisma.TransactionClient = this.prisma) {
    const conversation = await db.conversation.findUnique({
      where: { id: conversationId },
      include: {
        members: {
          include: {
            user: {
              select: {
                id: true,
                publicUserId: true,
                profile: { select: this.publicProfileSelect() },
              },
            },
          },
        },
      },
    });

    if (!conversation) {
      throw new NotFoundException("CONVERSATION_NOT_FOUND");
    }

    if (!conversation.members.some((member) => member.userId === userId)) {
      throw new ForbiddenException("CONVERSATION_ACCESS_DENIED");
    }

    return conversation;
  }

  normalizeBody(body: string) {
    return validateChatMessageBody(body).replace(/\s+/g, " ");
  }

  private async assertDirectConversationAccess(
    conversation: ConversationWithMembers,
    userId: string,
    options: { requireSenderCanMessage?: boolean } = {},
    db: Prisma.TransactionClient = this.prisma,
  ) {
    if (conversation.type !== "direct" || conversation.members.length !== 2) {
      throw new ForbiddenException("DIRECT_CONVERSATION_REQUIRED");
    }

    const sender = conversation.members.find(
      (member) => member.userId === userId,
    );
    const recipient = conversation.members.find(
      (member) => member.userId !== userId,
    );

    if (!sender || !recipient) {
      throw new ForbiddenException("CONVERSATION_ACCESS_DENIED");
    }

    const checksStart = Date.now();
    const [senderUser, block, connection] = await Promise.all([
      db.user.findUnique({
        where: { id: userId },
        select: { id: true, status: true },
      }),
      db.block.findFirst({
        where: {
          OR: [
            { blockerId: userId, blockedUserId: recipient.userId },
            { blockerId: recipient.userId, blockedUserId: userId },
          ],
        },
        select: { id: true },
      }),
      db.connection.findUnique({
        where: {
          userLowId_userHighId: this.normalizedPair(userId, recipient.userId),
        },
        select: { id: true, status: true },
      }),
    ]);
    this.logger.debug(
      `dm.accessChecks user=${userId} ${(Date.now() - checksStart).toFixed(1)}ms`,
    );

    if (!senderUser || senderUser.status === UserStatus.banned) {
      throw new ForbiddenException("USER_BANNED");
    }

    if (
      options.requireSenderCanMessage &&
      senderUser.status === UserStatus.muted
    ) {
      throw new ForbiddenException("USER_MUTED");
    }

    if (block) {
      throw new ForbiddenException("BLOCKED");
    }

    if (connection?.status !== ConnectionStatus.accepted) {
      throw new ForbiddenException("CONNECTION_REQUIRED");
    }
    if (options.requireSenderCanMessage) {
      const settings = await db.userSettings.findUnique({
        where: { userId: recipient.userId }, select: { directMessages: true },
      });
      if (settings?.directMessages === "nobody") {
        throw new ForbiddenException("DIRECT_MESSAGES_DISABLED");
      }
    }

    return recipient.userId;
  }

  private parseLimit(value?: string) {
    const limit = Number(value ?? DEFAULT_MESSAGE_LIMIT);

    if (!Number.isInteger(limit) || limit < 1) {
      throw new BadRequestException("INVALID_LIMIT");
    }

    return Math.min(limit, MAX_MESSAGE_LIMIT);
  }

  private parseCursor(cursor: string) {
    const date = new Date(cursor);

    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException("INVALID_CURSOR");
    }

    return date;
  }

  private normalizedPair(firstUserId: string, secondUserId: string) {
    const [userLowId, userHighId] = [firstUserId, secondUserId].sort();
    return { userLowId, userHighId };
  }

  private mapConversation(
    conversation: ConversationWithMembers,
    viewerId: string,
    avatarVisibility?: Map<string, boolean>,
  ) {
    return {
      id: conversation.id,
      type: conversation.type,
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
      members: conversation.members.map((member) => ({
        userId: member.userId,
        isSelf: member.userId === viewerId,
        profile: member.user.profile
          ? {
              ...applyAvatarVisibility(
                member.user.profile,
                avatarVisibility?.get(member.userId) ?? true,
              ),
              publicUserId: member.user.publicUserId,
            }
          : member.user.profile,
      })),
    };
  }

  private mapMessage(
    message: Omit<DirectMessageWithSender, "voiceAudio"> & { voiceAudio?: string | null },
    avatarVisibility?: Map<string, boolean>,
  ) {
    return {
      id: message.id,
      conversationId: message.conversationId,
      senderId: message.senderId,
      body: message.body,
      ...(message.giftKey && { giftKey: message.giftKey }),
      ...(message.voiceAudio && message.status === MessageStatus.active && { voiceAudio: message.voiceAudio }),
      status: message.status,
      createdAt: message.createdAt,
      sender: {
        id: message.sender.id,
        profile: message.sender.profile
          ? {
              ...toProfileCard(
                message.sender.profile,
                avatarVisibility?.get(message.sender.id) ?? true,
              ),
              publicUserId: message.sender.publicUserId,
            }
          : null,
      },
    };
  }

  // The viewer always sees their own avatar; everyone else follows
  // settings.profileVisibility.avatar.
  private async avatarVisibility(viewerId: string, userIds: string[]) {
    const visibility = await fetchAvatarVisibility(this.prisma, userIds);
    visibility.set(viewerId, true);
    return visibility;
  }

  private publicProfileSelect() {
    // DM surfaces only need the identity card (name/photo/Toli): bio,
    // ageGroup, region and languages are never rendered here.
    return {
      userId: true,
      ...profileCardSelect,
    } satisfies Prisma.ProfileSelect;
  }

  private senderProfileSelect() {
    return {
      ...profileCardSelect,
    } satisfies Prisma.ProfileSelect;
  }
}
