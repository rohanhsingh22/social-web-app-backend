import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "@app/core/prisma/prisma.service";
import { ChannelsService } from "@app/modules/channels/channels.service";
import { FanoutService } from "@app/realtime/fanout/fanout.service";
import { GiftsService } from "./gifts.service";
import { SendGiftDto } from "./gifts.dto";

const senderId = "00000000-0000-4000-8000-000000000001";
const recipientId = "00000000-0000-4000-8000-000000000002";
const sourceId = "00000000-0000-4000-8000-000000000003";
const request: SendGiftDto = {
  recipientPublicId: "HT-ABCDEFGH",
  requestId: "00000000-0000-4000-8000-000000000004",
  giftKey: "thanks",
  source: "profile",
};

function setup() {
  const gift = {
    id: "gift-id",
    senderId,
    recipientId,
    giftKey: request.giftKey,
    source: request.source,
    sourceId: null,
    createdAt: new Date(),
  };
  const db = {
    user: {
      findUnique: jest.fn(async ({ where }: { where: { id?: string } }) =>
        where.id === senderId
          ? { status: "active" }
          : { id: recipientId, status: "active" },
      ),
    },
    block: { findFirst: jest.fn().mockResolvedValue(null) },
    connection: {
      findUnique: jest.fn().mockResolvedValue({ status: "accepted" }),
    },
    conversation: {
      findUnique: jest
        .fn()
        .mockResolvedValue({
          type: "direct",
          members: [{ userId: senderId }, { userId: recipientId }],
        }),
      update: jest.fn(),
    },
    directMessage: { create: jest.fn() },
    homeMessage: {
      findUnique: jest.fn().mockResolvedValue({
        senderId: recipientId,
        home: { memberships: [{ userId: senderId }, { userId: recipientId }] },
      }),
    },
    socialGift: {
      findUnique: jest.fn().mockResolvedValue(null),
      groupBy: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue(gift),
      aggregate: jest
        .fn()
        .mockResolvedValue({
          _count: { _all: 1 },
          _sum: { appreciationPoints: 2 },
        }),
    },
    eventCoinWallet: {
      findUnique: jest.fn().mockResolvedValue({ balance: 3 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      upsert: jest.fn().mockResolvedValue({ balance: 8 }),
    },
    eventCoinTransaction: { create: jest.fn() },
    notification: { create: jest.fn() },
    coinActivityClaim: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(),
    },
    $queryRaw: jest.fn().mockResolvedValue([{ days: 2 }]),
  };
  const transaction = jest.fn(
    (operation: (tx: typeof db) => Promise<unknown>) => operation(db),
  );
  const channels = {
    getVisibleGiftMessage: jest
      .fn()
      .mockResolvedValue({ senderId: recipientId }),
  };
  const fanout = { publishUserEvent: jest.fn() };
  const service = new GiftsService(
    { ...db, $transaction: transaction } as unknown as PrismaService,
    channels as unknown as ChannelsService,
    fanout as unknown as FanoutService,
  );
  return { db, service, gift, fanout, channels, transaction };
}

describe("GiftsService", () => {
  it.each(["profile", "channel", "home", "dm"] as const)(
    "writes the debit, gift and private notification for %s",
    async (source) => {
      const { db, service, channels } = setup();
      await expect(
        service.send(senderId, {
          ...request,
          source,
          ...(source !== "profile" && { sourceId }),
        }),
      ).resolves.toEqual({ giftId: "gift-id", balance: 3, alreadySent: false });
      expect(db.eventCoinWallet.updateMany).toHaveBeenCalledWith({
        where: { userId: senderId, balance: { gte: 2 } },
        data: { balance: { decrement: 2 } },
      });
      expect(db.eventCoinTransaction.create).toHaveBeenCalledWith({
        data: {
          userId: senderId,
          amount: -2,
          reason: "social_gift",
          metadata: { giftId: "gift-id" },
        },
      });
      expect(db.notification.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          recipientId,
          type: "gift_received",
          metadata: expect.objectContaining({ giftId: "gift-id" }),
        }),
      });
      expect(db.eventCoinWallet.upsert).not.toHaveBeenCalled();
      if (source === "channel") {
        expect(channels.getVisibleGiftMessage).toHaveBeenCalledWith(
          db,
          sourceId,
          senderId,
        );
      }
      if (source === "dm") {
        expect(db.directMessage.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            conversationId: sourceId,
            giftKey: "thanks",
          }),
        });
      } else {
        expect(db.directMessage.create).not.toHaveBeenCalled();
      }
    },
  );

  it("replays a matching request and rejects a changed payload without debiting", async () => {
    const { db, service, gift, fanout } = setup();
    db.socialGift.findUnique.mockResolvedValue(gift);
    await expect(service.send(senderId, request)).resolves.toMatchObject({
      alreadySent: true,
    });
    await expect(
      service.send(senderId, { ...request, giftKey: "star" }),
    ).rejects.toThrow(ConflictException);
    expect(db.eventCoinWallet.updateMany).not.toHaveBeenCalled();
    expect(fanout.publishUserEvent).not.toHaveBeenCalled();
  });

  it("rejects insufficient balances and daily cap violations before writing a gift", async () => {
    const { db, service } = setup();
    db.eventCoinWallet.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.send(senderId, request)).rejects.toThrow(
      "INSUFFICIENT_EVENT_COINS",
    );
    db.socialGift.groupBy.mockResolvedValue([
      { recipientId, _count: { _all: 2 } },
    ]);
    await expect(service.send(senderId, request)).rejects.toThrow(
      HttpException,
    );
    expect(db.socialGift.create).not.toHaveBeenCalled();
    expect(db.notification.create).not.toHaveBeenCalled();
  });

  it("rejects blocked pairs and a source message written by another person", async () => {
    const { db, service, channels } = setup();
    db.block.findFirst.mockResolvedValueOnce({ id: "block" });
    await expect(service.send(senderId, request)).rejects.toThrow(
      ForbiddenException,
    );
    channels.getVisibleGiftMessage.mockResolvedValueOnce({ senderId });
    await expect(
      service.send(senderId, { ...request, source: "channel", sourceId }),
    ).rejects.toThrow(ForbiddenException);
    expect(db.eventCoinWallet.updateMany).not.toHaveBeenCalled();
  });

  it("honors private profile totals and lets the owner see them", async () => {
    const { service } = setup();
    await expect(
      service.profile(senderId, request.recipientPublicId),
    ).resolves.toMatchObject({ totals: null });
    await expect(
      service.profile(recipientId, request.recipientPublicId),
    ).resolves.toMatchObject({
      totals: { count: 1, points: 2 },
    });
  });

  it("grants a qualified weekly claim once", async () => {
    const { db, service } = setup();
    db.$queryRaw.mockResolvedValueOnce([{ days: 1 }]);
    await expect(service.claimWeekly(senderId)).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.claimWeekly(senderId)).resolves.toEqual({
      balance: 8,
      alreadyClaimed: false,
    });
    db.coinActivityClaim.findUnique.mockResolvedValue({ userId: senderId });
    await expect(service.claimWeekly(senderId)).resolves.toMatchObject({
      alreadyClaimed: true,
    });
    expect(db.eventCoinTransaction.create).toHaveBeenCalledTimes(1);
    expect(db.eventCoinWallet.upsert).toHaveBeenCalledTimes(1);
  });

  it("retries conflicts from a new serializable transaction", async () => {
    const { service, transaction, db } = setup();
    transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("conflict", {
        code: "P2034",
        clientVersion: "test",
      }),
    );
    await expect(service.send(senderId, request)).resolves.toMatchObject({
      alreadySent: false,
    });
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(db.eventCoinWallet.updateMany).toHaveBeenCalledTimes(1);
  });
});
