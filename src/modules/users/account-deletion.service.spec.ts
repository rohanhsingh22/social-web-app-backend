import { validate } from "class-validator";
import { PrismaService } from "@app/core/prisma/prisma.service";
import { AuthService } from "@app/modules/auth/auth.service";
import { ChannelsService } from "@app/modules/channels/channels.service";
import { HomeService } from "@app/modules/home/home.service";
import { HomeVoiceService } from "@app/modules/home/voice/home-voice.service";
import { FanoutService } from "@app/realtime/fanout/fanout.service";
import { AccountDeletionService } from "./account-deletion.service";
import { DeleteAccountDto } from "./delete-account.dto";

function setup() {
  const now = Date.now();
  const transaction = {
    $queryRaw: jest
      .fn()
      .mockResolvedValue([{ signedInAt: new Date(now - 5_000) }]),
    $executeRaw: jest.fn(),
    session: {
      findMany: jest
        .fn()
        .mockResolvedValue([
          {
            id: "current",
            createdAt: new Date(now),
            revokedAt: null,
            expiresAt: new Date(now + 60_000),
          },
          { id: "other" },
        ]),
    },
    channelMessage: {
      findMany: jest.fn().mockResolvedValue([{ channelId: "chat" }]),
      deleteMany: jest.fn(),
    },
    directMessage: { deleteMany: jest.fn() },
    notification: { deleteMany: jest.fn() },
    report: { deleteMany: jest.fn() },
    adminInvitation: { deleteMany: jest.fn() },
    homeMembership: {
      findUnique: jest.fn().mockResolvedValue(null),
      findMany: jest.fn(),
    },
    home: { delete: jest.fn() },
    user: { delete: jest.fn() },
  };
  const prisma = {
    $transaction: jest.fn((callback: (tx: typeof transaction) => unknown) =>
      callback(transaction),
    ),
  };
  const auth = {
    verifyDeletionSession: jest.fn().mockResolvedValue("current"),
    invalidateSessionCache: jest.fn(),
  };
  const channels = { invalidateChannelMessageCache: jest.fn() };
  const homes = { lockHomeInTx: jest.fn() };
  const voice = {
    closeVoiceHome: jest.fn().mockResolvedValue(undefined),
    removeVoiceParticipant: jest.fn(),
  };
  const fanout = { publishUserEvent: jest.fn() };
  const service = new AccountDeletionService(
    prisma as unknown as PrismaService,
    auth as unknown as AuthService,
    channels as unknown as ChannelsService,
    homes as unknown as HomeService,
    voice as unknown as HomeVoiceService,
    fanout as unknown as FanoutService,
  );
  return { service, prisma, transaction, auth, channels, homes, voice, fanout };
}

describe("AccountDeletionService", () => {
  it("requires the explicit deletion confirmation", async () => {
    expect(await validate(new DeleteAccountDto())).toHaveLength(1);
    expect(
      await validate(
        Object.assign(new DeleteAccountDto(), { confirmation: "DELETE" }),
      ),
    ).toHaveLength(0);
  });

  it("rejects stale sign-ins before removing any data", async () => {
    const { service, transaction, auth, fanout } = setup();
    transaction.$queryRaw.mockResolvedValue([{ signedInAt: new Date(0) }]);

    await expect(
      service.deleteAccount("user", "Bearer token", "cookie"),
    ).rejects.toThrow("ACCOUNT_DELETION_REAUTH_REQUIRED");
    expect(transaction.user.delete).not.toHaveBeenCalled();
    expect(auth.invalidateSessionCache).not.toHaveBeenCalled();
    expect(fanout.publishUserEvent).not.toHaveBeenCalled();
  });

  it("removes authored data and invalidates all sessions and affected chat caches after commit", async () => {
    const { service, transaction, auth, channels, fanout } = setup();
    await service.deleteAccount("user", "Bearer token", "cookie");

    expect(auth.verifyDeletionSession).toHaveBeenCalledWith(
      "user",
      "Bearer token",
      "cookie",
    );
    expect(transaction.channelMessage.deleteMany).toHaveBeenCalledWith({
      where: { senderId: "user" },
    });
    expect(transaction.directMessage.deleteMany).toHaveBeenCalledWith({
      where: { senderId: "user" },
    });
    expect(transaction.report.deleteMany).toHaveBeenCalledWith({
      where: { reporterId: "user" },
    });
    expect(transaction.user.delete).toHaveBeenCalledWith({
      where: { id: "user" },
    });
    expect(auth.invalidateSessionCache.mock.calls).toEqual([
      ["current"],
      ["other"],
    ]);
    expect(channels.invalidateChannelMessageCache).toHaveBeenCalledWith("chat");
    expect(fanout.publishUserEvent).toHaveBeenCalledWith(
      ["user"],
      "account:deleted",
      { sessionIds: ["current", "other"] },
    );
    expect(transaction.user.delete.mock.invocationCallOrder[0]).toBeLessThan(
      auth.invalidateSessionCache.mock.invocationCallOrder[0],
    );
  });

  it("closes a Home and its voice room when deletion leaves only one member", async () => {
    const { service, transaction, homes, voice, fanout } = setup();
    transaction.homeMembership.findUnique.mockResolvedValue({
      homeId: "home",
      role: "PARTICIPANT",
    });
    transaction.homeMembership.findMany.mockResolvedValue([
      { userId: "owner" },
    ]);
    await service.deleteAccount("user", "Bearer token", "cookie");

    expect(homes.lockHomeInTx).toHaveBeenCalledWith(transaction, "home");
    expect(transaction.home.delete).toHaveBeenCalledWith({
      where: { id: "home" },
    });
    expect(voice.closeVoiceHome).toHaveBeenCalledWith("home");
    expect(fanout.publishUserEvent).toHaveBeenCalledWith(
      ["owner"],
      "home:destroyed",
      { homeId: "home", userId: "user" },
    );
  });
});
