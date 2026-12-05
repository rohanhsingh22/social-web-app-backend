import { ForbiddenException, Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "@app/core/prisma/prisma.service";
import { AuthService } from "@app/modules/auth/auth.service";
import { ChannelsService } from "@app/modules/channels/channels.service";
import { HomeService } from "@app/modules/home/home.service";
import { HomeVoiceService } from "@app/modules/home/voice/home-voice.service";
import { NOTIFICATION_AUTHOR_KEYS } from "@app/modules/notifications/notifications.service";
import { FanoutService } from "@app/realtime/fanout/fanout.service";

const RECENT_SIGN_IN_MS = 10 * 60 * 1000;

@Injectable()
export class AccountDeletionService {
  private readonly logger = new Logger(AccountDeletionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly channels: ChannelsService,
    private readonly homes: HomeService,
    private readonly voice: HomeVoiceService,
    private readonly fanout: FanoutService,
  ) {}

  async deleteAccount(
    userId: string,
    authorization?: string,
    refreshToken?: string,
  ) {
    const sessionId = await this.auth.verifyDeletionSession(
      userId,
      authorization,
      refreshToken,
    );
    const result = await this.prisma.$transaction(
      async (tx) => {
        // Block concurrent inserts with foreign keys to this user during cleanup.
        const [account] = await tx.$queryRaw<{ signedInAt: Date | null }[]>`
        SELECT "last_login_at" AS "signedInAt" FROM "users"
        WHERE "id" = ${userId}::uuid FOR UPDATE
      `;
        const now = new Date();
        const signedInAt = account?.signedInAt;
        if (
          !signedInAt ||
          now.getTime() - signedInAt.getTime() > RECENT_SIGN_IN_MS
        ) {
          throw new ForbiddenException("ACCOUNT_DELETION_REAUTH_REQUIRED");
        }
        const sessions = await tx.session.findMany({
          where: { userId },
          select: {
            id: true,
            createdAt: true,
            expiresAt: true,
            revokedAt: true,
          },
        });
        if (
          !sessions.some(
            (session) =>
              session.id === sessionId &&
              !session.revokedAt &&
              session.createdAt >= signedInAt &&
              session.expiresAt > now,
          )
        ) {
          throw new ForbiddenException("ACCOUNT_DELETION_REAUTH_REQUIRED");
        }

        const channels = await tx.channelMessage.findMany({
          where: { senderId: userId },
          distinct: ["channelId"],
          select: { channelId: true },
        });
        const membership = await tx.homeMembership.findUnique({
          where: { userId },
          select: { homeId: true, role: true },
        });
        let affectedHome:
          | { id: string; closed: boolean; remaining: string[] }
          | undefined;
        if (membership) {
          await this.homes.lockHomeInTx(tx, membership.homeId);
          const peers = await tx.homeMembership.findMany({
            where: { homeId: membership.homeId, userId: { not: userId } },
            select: { userId: true },
          });
          affectedHome = {
            id: membership.homeId,
            closed: membership.role === "OWNER" || peers.length < 2,
            remaining: peers.map((peer) => peer.userId),
          };
          if (affectedHome.closed) {
            await tx.home.delete({ where: { id: affectedHome.id } });
          }
        }

        // These required references restrict user deletion. Optional report
        // targets and reviewers are detached by their foreign keys.
        await tx.report.deleteMany({ where: { reporterId: userId } });
        await tx.adminInvitation.deleteMany({ where: { invitedBy: userId } });
        await tx.notification.deleteMany({
          where: {
            OR: NOTIFICATION_AUTHOR_KEYS.map((key) => ({
              metadata: { path: [key], equals: userId },
            })),
          },
        });
        await tx.$executeRaw`
        UPDATE "notifications" SET "metadata" = "metadata" - 'adminId'
        WHERE "metadata" ->> 'adminId' = ${userId}
      `;
        await tx.channelMessage.deleteMany({ where: { senderId: userId } });
        await tx.directMessage.deleteMany({ where: { senderId: userId } });
        await tx.user.delete({ where: { id: userId } });

        return {
          sessionIds: sessions.map(({ id }) => id),
          channelIds: channels.map(({ channelId }) => channelId),
          home: affectedHome,
        };
      },
      { timeout: 30_000 },
    );

    await Promise.all([
      ...result.sessionIds.map((id) => this.auth.invalidateSessionCache(id)),
      ...result.channelIds.map((id) =>
        this.channels.invalidateChannelMessageCache(id),
      ),
    ]);
    const home = result.home;
    await Promise.all([
      this.fanout.publishUserEvent([userId], "account:deleted", {
        sessionIds: result.sessionIds,
      }),
      home &&
        this.fanout.publishUserEvent(
          home.remaining,
          home.closed ? "home:destroyed" : "home:member:left",
          { homeId: home.id, userId },
        ),
      home &&
        (home.closed
          ? this.voice.closeVoiceHome(home.id)
          : this.voice.removeVoiceParticipant(home.id, userId)
        ).catch(() =>
          this.logger.warn("Voice cleanup after account deletion failed"),
        ),
    ]);
  }
}
