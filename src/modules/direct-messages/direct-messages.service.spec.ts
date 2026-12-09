import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { ConnectionStatus, MessageStatus, UserStatus } from "@prisma/client";
import { PrismaService } from "@app/core/prisma/prisma.service";
import { ModerationService } from "@app/modules/moderation/moderation.service";
import { NotificationsService } from "@app/modules/notifications/notifications.service";
import { PresenceService } from "@app/realtime/presence/presence.service";
import { DirectMessagesService } from "./direct-messages.service";

describe("DirectMessagesService", () => {
  const now = new Date("2026-09-11T10:00:00.000Z");

  const profile = (userId: string, username: string) => ({
    userId,
    username,
    displayName: username,
    avatarUrl: null,
    bio: null,
    ageGroup: null,
    region: null,
    primaryLanguage: null,
    languages: [],
  });

  const conversation = {
    id: "conversation-id",
    type: "direct",
    createdAt: now,
    updatedAt: now,
    members: [
      {
        conversationId: "conversation-id",
        userId: "user-a",
        createdAt: now,
        user: {
          id: "user-a",
          publicUserId: "HT-A8N4P7ZK",
          profile: profile("user-a", "alice"),
        },
      },
      {
        conversationId: "conversation-id",
        userId: "user-b",
        createdAt: now,
        user: {
          id: "user-b",
          publicUserId: "HT-7K4M9Q2X",
          profile: profile("user-b", "bob"),
        },
      },
    ],
  };

  const message = {
    id: "message-id",
    conversationId: "conversation-id",
    senderId: "user-a",
    body: "Hello there",
    status: MessageStatus.active,
    createdAt: now,
    updatedAt: now,
    sender: {
      id: "user-a",
      publicUserId: "HT-A8N4P7ZK",
      profile: {
        username: "alice",
        displayName: "alice",
        avatarUrl: null,
      },
    },
  };

  const createService = () => {
    const prisma = {
      conversationMember: {
        findMany: jest.fn(),
      },
      conversation: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      chatReactionCredit: { groupBy: jest.fn().mockResolvedValue([]), findMany: jest.fn().mockResolvedValue([]) },
      directMessage: {
        findMany: jest.fn(),
        create: jest.fn(),
      },
      user: {
        findUnique: jest.fn(),
      },
      block: {
        findFirst: jest.fn(),
      },
      connection: {
        findUnique: jest.fn(),
      },
      userSettings: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
      },
    } as unknown as PrismaService;
    const moderation = {
      moderateChatText: jest.fn(async (body: string) => body),
    } as unknown as ModerationService;
    const notifications = {
      newDirectMessage: jest.fn().mockResolvedValue({ id: "notification-1" }),
      unreadDirectMessageCounts: jest.fn().mockResolvedValue(new Map()),
    } as unknown as NotificationsService;
    const presence = {
      isUserOnline: jest.fn(),
      offlineForSeconds: jest.fn().mockResolvedValue(null),
    };

    return {
      service: new DirectMessagesService(
        prisma,
        moderation,
        notifications,
        presence as unknown as PresenceService,
      ),
      prisma,
      moderation,
      notifications,
      presence,
    };
  };

  it.each([false, true])("reports the other participant's presence as %s", async (online) => {
    const { prisma, presence, service } = createService();
    jest.mocked(prisma.conversation.findUnique).mockResolvedValue(conversation as never);
    jest.mocked(prisma.user.findUnique).mockResolvedValue({ status: UserStatus.active } as never);
    jest.mocked(prisma.block.findFirst).mockResolvedValue(null);
    jest.mocked(prisma.connection.findUnique).mockResolvedValue({ status: ConnectionStatus.accepted } as never);
    presence.isUserOnline.mockResolvedValue(online);

    await expect(service.getRecipientPresence("user-a", conversation.id)).resolves.toEqual({
      online,
      offlineForSeconds: null,
    });
    expect(presence.isUserOnline).toHaveBeenCalledWith("user-b");
    expect(presence.offlineForSeconds.mock.calls).toEqual(online ? [] : [["user-b"]]);
  });

  it("returns the shared offline duration for a visible offline recipient", async () => {
    const { prisma, presence, service } = createService();
    jest.mocked(prisma.conversation.findUnique).mockResolvedValue(conversation as never);
    allowDirectMessage(prisma);
    presence.isUserOnline.mockResolvedValue(false);
    presence.offlineForSeconds.mockResolvedValue(7200);

    await expect(service.getRecipientPresence("user-a", conversation.id)).resolves.toEqual({
      online: false,
      offlineForSeconds: 7200,
    });
  });

  it("does not expose presence in a blocked conversation", async () => {
    const { prisma, presence, service } = createService();
    jest.mocked(prisma.conversation.findUnique).mockResolvedValue(conversation as never);
    jest.mocked(prisma.user.findUnique).mockResolvedValue({ status: UserStatus.active } as never);
    jest.mocked(prisma.block.findFirst).mockResolvedValue({ id: "block" } as never);

    await expect(service.getRecipientPresence("user-a", conversation.id)).rejects.toThrow("BLOCKED");
    expect(presence.isUserOnline).not.toHaveBeenCalled();
  });

  it("shows a connection as offline when they hide their online status", async () => {
    const { prisma, presence, service } = createService();
    jest.mocked(prisma.conversation.findUnique).mockResolvedValue(conversation as never);
    jest.mocked(prisma.user.findUnique).mockResolvedValue({ status: UserStatus.active } as never);
    jest.mocked(prisma.block.findFirst).mockResolvedValue(null);
    jest.mocked(prisma.connection.findUnique).mockResolvedValue({ status: ConnectionStatus.accepted } as never);
    jest.mocked(prisma.userSettings.findUnique).mockResolvedValue({ hideHomeOnline: true } as never);
    await expect(service.getRecipientPresence("user-a", conversation.id)).resolves.toEqual({
      online: false,
      offlineForSeconds: null,
    });
    expect(presence.isUserOnline).not.toHaveBeenCalled();
    expect(presence.offlineForSeconds).not.toHaveBeenCalled();
  });

  const allowDirectMessage = (prisma: PrismaService) => {
    jest.mocked(prisma.user.findUnique).mockResolvedValue({
      id: "user-a",
      status: UserStatus.active,
    } as never);
    jest.mocked(prisma.block.findFirst).mockResolvedValue(null);
    jest.mocked(prisma.connection.findUnique).mockResolvedValue({
      id: "connection-id",
      status: ConnectionStatus.accepted,
    } as never);
  };

  it("lists conversations with their latest active message only for accepted, unblocked connections", async () => {
    const { service, prisma } = createService();
    jest.mocked(prisma.conversationMember.findMany).mockResolvedValue([
      {
        conversationId: "conversation-id",
        userId: "user-a",
        createdAt: now,
        conversation: {
          ...conversation,
          messages: [message],
        },
      },
    ] as never);

    await expect(service.listConversations("user-a")).resolves.toEqual([
      expect.objectContaining({
        id: "conversation-id",
        members: expect.arrayContaining([
          expect.objectContaining({
            userId: "user-b",
            profile: expect.objectContaining({ publicUserId: "HT-7K4M9Q2X" }),
          }),
        ]),
        latestMessage: expect.objectContaining({
          id: "message-id",
          body: "Hello there",
          sender: expect.objectContaining({
            profile: expect.objectContaining({ publicUserId: "HT-A8N4P7ZK" }),
          }),
        }),
      }),
    ]);
    expect(prisma.conversationMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: "user-a",
          conversation: {
            type: "direct",
            members: {
              some: {
                userId: { not: "user-a" },
                user: {
                  OR: [
                    {
                      connectionsSent: {
                        some: {
                          receiverId: "user-a",
                          status: ConnectionStatus.accepted,
                        },
                      },
                    },
                    {
                      connectionsGot: {
                        some: {
                          requesterId: "user-a",
                          status: ConnectionStatus.accepted,
                        },
                      },
                    },
                  ],
                  blocksMade: { none: { blockedUserId: "user-a" } },
                  blocksReceived: { none: { blockerId: "user-a" } },
                },
              },
            },
          },
        },
      }),
    );
  });

  it.each([
    { liveOnline: true, hidden: false, expected: true },
    { liveOnline: false, hidden: false, expected: false },
    { liveOnline: true, hidden: true, expected: false },
  ])(
    "reports list presence as $expected when online is $liveOnline and hidden is $hidden",
    async ({ liveOnline, hidden, expected }) => {
      const { prisma, presence, service } = createService();
      const peer = conversation.members[1];
      jest.mocked(prisma.conversationMember.findMany).mockResolvedValue([
        {
          conversation: {
            ...conversation,
            members: [
              conversation.members[0],
              {
                ...peer,
                user: {
                  ...peer.user,
                  status: UserStatus.active,
                  settings: { hideHomeOnline: hidden },
                },
              },
            ],
            messages: [],
          },
        },
      ] as never);
      presence.isUserOnline.mockResolvedValue(liveOnline);

      const [listed] = await service.listConversations("user-a");

      expect(listed.recipientOnline).toBe(expected);
      expect(listed.members[1]).not.toHaveProperty("settings");
      expect(presence.isUserOnline.mock.calls).toEqual(hidden ? [] : [["user-b"]]);
    },
  );

  it("rejects message reads for users outside the conversation", async () => {
    const { service, prisma } = createService();
    jest
      .mocked(prisma.conversation.findUnique)
      .mockResolvedValue(conversation as never);

    await expect(
      service.createMessage("user-a", "conversation-id", "Hello"),
    ).rejects.toThrow(ForbiddenException);
  });

  it("returns the unified identity card on message senders", async () => {
    const { service, prisma } = createService();
    jest
      .mocked(prisma.conversation.findUnique)
      .mockResolvedValue(conversation as never);
    allowDirectMessage(prisma);
    jest.mocked(prisma.directMessage.create).mockResolvedValue({
      ...message,
      sender: {
        id: "user-a",
        profile: {
          username: "alice",
          displayName: "alice",
          avatarUrl: null,
          profilePictureType: "toli",
          toliAvatarKey: "vector_01",
          toli: { id: "toli-id", name: "Vector" },
        },
      },
    } as never);
    jest
      .mocked(prisma.conversation.update)
      .mockResolvedValue({ id: "conversation-id" } as never);

    await expect(
      service.createMessage("user-a", "conversation-id", "Hello there"),
    ).resolves.toEqual(
      expect.objectContaining({
        message: expect.objectContaining({
          sender: expect.objectContaining({
            profile: expect.objectContaining({
              displayName: "alice",
              profilePicture: expect.objectContaining({
                type: "toli",
                toliAvatarKey: "vector_01",
              }),
              toli: { id: "toli-id", name: "Vector" },
            }),
          }),
        }),
      }),
    );
  });

  it("hides missing conversations as not found", async () => {
    const { service, prisma } = createService();
    jest.mocked(prisma.conversation.findUnique).mockResolvedValue(null);

    await expect(
      service.getMessages("user-a", "missing-conversation-id"),
    ).rejects.toThrow(NotFoundException);
  });

  it("allows muted users to read direct-message history", async () => {
    const { service, prisma } = createService();
    jest
      .mocked(prisma.conversation.findUnique)
      .mockResolvedValue(conversation as never);
    jest.mocked(prisma.user.findUnique).mockResolvedValue({
      id: "user-a",
      status: UserStatus.muted,
    } as never);
    jest.mocked(prisma.block.findFirst).mockResolvedValue(null);
    jest.mocked(prisma.connection.findUnique).mockResolvedValue({
      id: "connection-id",
      status: ConnectionStatus.accepted,
    } as never);
    jest.mocked(prisma.directMessage.findMany).mockResolvedValue([
      message,
    ] as never);

    await expect(
      service.getMessages("user-a", "conversation-id"),
    ).resolves.toEqual(
      expect.objectContaining({
        messages: [
          expect.objectContaining({
            id: "message-id",
            body: "Hello there",
          }),
        ],
      }),
    );
  });

  it("creates a normalized message for accepted direct connections", async () => {
    const { service, prisma } = createService();
    jest
      .mocked(prisma.conversation.findUnique)
      .mockResolvedValue(conversation as never);
    allowDirectMessage(prisma);
    jest.mocked(prisma.directMessage.create).mockResolvedValue(message as never);
    jest
      .mocked(prisma.conversation.update)
      .mockResolvedValue({ id: "conversation-id" } as never);

    await expect(
      service.createMessage("user-a", "conversation-id", "  Hello   there  "),
    ).resolves.toEqual({
      message: expect.objectContaining({
        id: "message-id",
        body: "Hello there",
      }),
      recipientUserIds: ["user-b"],
    });
    expect(prisma.directMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          body: "Hello there",
          conversationId: "conversation-id",
          senderId: "user-a",
        }),
      }),
    );
  });

  it("uses only masked text for direct message storage and notifications", async () => {
    const { service, prisma, moderation, notifications } = createService();
    jest
      .mocked(prisma.conversation.findUnique)
      .mockResolvedValue(conversation as never);
    allowDirectMessage(prisma);
    jest.mocked(prisma.directMessage.create).mockResolvedValue(message as never);
    jest
      .mocked(prisma.conversation.update)
      .mockResolvedValue({ id: "conversation-id" } as never);

    jest.mocked(moderation.moderateChatText).mockResolvedValueOnce("Hello *");
    await service.createMessage("user-a", "conversation-id", "Hello there");
    expect(prisma.directMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ body: "Hello *" }) }),
    );

    expect(notifications.newDirectMessage).toHaveBeenCalledWith(
      "user-b",
      expect.objectContaining({
        senderId: "user-a",
        conversationId: "conversation-id",
        messageId: "message-id",
        preview: "Hello *",
      }),
    );
  });

  it("requires an accepted connection before creating messages", async () => {
    const { service, prisma } = createService();
    jest
      .mocked(prisma.conversation.findUnique)
      .mockResolvedValue(conversation as never);
    jest.mocked(prisma.user.findUnique).mockResolvedValue({
      id: "user-a",
      status: UserStatus.active,
    } as never);
    jest.mocked(prisma.block.findFirst).mockResolvedValue(null);
    jest.mocked(prisma.connection.findUnique).mockResolvedValue({
      id: "connection-id",
      status: ConnectionStatus.pending,
    } as never);

    await expect(
      service.createMessage("user-a", "conversation-id", "Hello"),
    ).rejects.toThrow(ForbiddenException);
  });

  it("prevents muted users from creating direct messages", async () => {
    const { service, prisma } = createService();
    jest
      .mocked(prisma.conversation.findUnique)
      .mockResolvedValue(conversation as never);
    jest.mocked(prisma.user.findUnique).mockResolvedValue({
      id: "user-a",
      status: UserStatus.muted,
    } as never);
    jest.mocked(prisma.block.findFirst).mockResolvedValue(null);
    jest.mocked(prisma.connection.findUnique).mockResolvedValue({
      id: "connection-id",
      status: ConnectionStatus.accepted,
    } as never);

    await expect(
      service.createMessage("user-a", "conversation-id", "Hello"),
    ).rejects.toThrow(ForbiddenException);
  });

  it("rejects empty direct-message bodies", () => {
    const { service } = createService();

    expect(() => service.normalizeBody("   ")).toThrow(BadRequestException);
  });

  it("accepts 150 characters and rejects longer direct messages before collapsing whitespace", () => {
    const { service } = createService();
    const limit = "x".repeat(150);
    expect(service.normalizeBody(limit)).toBe(limit);
    expect(() => service.normalizeBody(limit + "x")).toThrow("MESSAGE_TOO_LONG");
    expect(() => service.normalizeBody("x" + " ".repeat(149) + "x")).toThrow("MESSAGE_TOO_LONG");
  });
});
