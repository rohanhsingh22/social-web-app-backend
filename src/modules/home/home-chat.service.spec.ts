import { PrismaService } from "@app/core/prisma/prisma.service";
import { ChannelsService } from "@app/modules/channels/channels.service";
import { ModerationService } from "@app/modules/moderation/moderation.service";
import { RateLimitService } from "@app/common/rate-limit.service";
import { FanoutService } from "@app/realtime/fanout/fanout.service";
import { HomeChatService } from "./home-chat.service";

const clientId = "8fb864ee-f32c-40db-ba11-59878444c4f7";
const storedMessage = {
  id: "35c61135-0048-4c3a-ba05-79bd37c55cf8",
  body: "Hello",
  createdAt: new Date("2026-12-05T15:00:00.000Z"),
  sender: {
    id: "member",
    publicUserId: "HT-7K4M9Q2X",
    profile: {
      displayName: "Member",
      avatarUrl: "https://example.com/avatar.png",
      profilePictureType: "toli",
      toliAvatarKey: "toli-avatar",
    },
  },
};

function setup() {
  const db = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: "home" }]),
    homeMembership: {
      findUnique: jest.fn().mockResolvedValue({ user: { status: "active" } }),
      findMany: jest
        .fn()
        .mockResolvedValue([{ userId: "member" }, { userId: "peer" }]),
    },
    chatReactionCredit: { groupBy: jest.fn().mockResolvedValue([]), findMany: jest.fn().mockResolvedValue([]) },
    homeMessage: {
      findMany: jest.fn().mockResolvedValue([storedMessage]),
      upsert: jest.fn().mockResolvedValue(storedMessage),
    },
  };
  const prisma = {
    ...db,
    $transaction: (callback: (tx: typeof db) => unknown) => callback(db),
  };
  const channels = { getChatRestrictions: jest.fn().mockResolvedValue([]) };
  const moderation = { moderateChatText: jest.fn(async (body: string) => body) };
  const rateLimit = { assertAllowed: jest.fn() };
  const fanout = { publishUserEvent: jest.fn() };
  const service = new HomeChatService(
    prisma as unknown as PrismaService,
    channels as unknown as ChannelsService,
    moderation as unknown as ModerationService,
    rateLimit as unknown as RateLimitService,
    fanout as unknown as FanoutService,
  );
  return { service, db, channels, moderation, rateLimit, fanout };
}

describe("HomeChatService", () => {
  it("blocks outsiders from reading or sending", async () => {
    const { service, db } = setup();
    db.homeMembership.findUnique.mockResolvedValue(null);

    await expect(service.list("outsider", "home")).rejects.toThrow(
      "NOT_HOME_MEMBER",
    );
    await expect(
      service.send("outsider", "home", { clientId, body: "Hello" }),
    ).rejects.toThrow("NOT_HOME_MEMBER");
    expect(db.homeMessage.findMany).not.toHaveBeenCalled();
    expect(db.homeMessage.upsert).not.toHaveBeenCalled();
  });

  it("scopes chat history and respects blocks and unblock cutoffs", async () => {
    const { service, db, channels } = setup();
    const cutoff = new Date("2026-12-05T14:00:00.000Z");
    channels.getChatRestrictions.mockResolvedValue([
      { otherUserId: "blocked", unblockedAt: null, version: "1" },
      { otherUserId: "unblocked", unblockedAt: cutoff, version: "2" },
    ]);

    const result = await service.list("member", "home");
    expect(result.messages[0]).toMatchObject({
      body: "Hello",
      sender: {
        displayName: "Member",
        profilePicture: {
          type: "toli",
          avatarUrl: null,
          toliAvatarKey: "toli-avatar",
        },
      },
    });
    expect(db.homeMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          homeId: "home",
          home: { memberships: { some: { userId: "member" } } },
          AND: [
            { NOT: { senderId: "blocked" } },
            { NOT: { senderId: "unblocked", createdAt: { lte: cutoff } } },
          ],
        }),
      }),
    );
  });

  it("shows a hidden avatar only to its owner", async () => {
    const { service, db } = setup();
    db.homeMessage.findMany.mockResolvedValue([
      {
        ...storedMessage,
        sender: {
          ...storedMessage.sender,
          settings: { profileVisibility: { avatar: false } },
        },
      },
    ]);

    const peerView = await service.list("peer", "home");
    expect(peerView.messages[0]?.sender.profilePicture).toEqual({
      type: "provider",
      avatarUrl: null,
      toliAvatarKey: null,
    });

    const ownView = await service.list("member", "home");
    expect(ownView.messages[0]?.sender.profilePicture).toMatchObject({
      type: "toli",
      toliAvatarKey: "toli-avatar",
    });
  });

  it("checks membership again after acquiring the Home lock", async () => {
    const { service, db, fanout } = setup();
    db.homeMembership.findUnique
      .mockResolvedValueOnce({ user: { status: "active" } })
      .mockResolvedValueOnce(null);

    await expect(
      service.send("member", "home", { clientId, body: "Hello" }),
    ).rejects.toThrow("NOT_HOME_MEMBER");
    expect(db.$queryRaw).toHaveBeenCalled();
    expect(db.homeMessage.upsert).not.toHaveBeenCalled();
    expect(fanout.publishUserEvent).not.toHaveBeenCalled();
  });

  it("saves retry-safe messages and signals only members without message content", async () => {
    const { service, db, rateLimit, moderation, fanout } = setup();
    moderation.moderateChatText.mockResolvedValueOnce("*");
    db.homeMessage.upsert.mockResolvedValueOnce({ ...storedMessage, body: "*" });
    await expect(
      service.send("member", "home", { clientId, body: " Hello " }),
    ).resolves.toMatchObject({ id: storedMessage.id, body: "*" });

    expect(rateLimit.assertAllowed).toHaveBeenCalledWith(
      "ratelimit:home:chat:member",
      30,
      60,
    );
    expect(moderation.moderateChatText).toHaveBeenCalledWith("Hello");
    expect(db.homeMessage.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          homeId_senderId_clientId: {
            homeId: "home",
            senderId: "member",
            clientId,
          },
        },
        update: { clientId },
        create: expect.objectContaining({ body: "*" }),
      }),
    );
    expect(fanout.publishUserEvent).toHaveBeenCalledWith(
      ["member", "peer"],
      "home:chat:changed",
      { homeId: "home" },
    );
  });
});
