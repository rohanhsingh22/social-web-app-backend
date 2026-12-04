import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  ConnectionStatus,
  HomeInvitationStatus,
  HomeMemberRole,
  Prisma,
  UserStatus,
} from '@prisma/client';
import { RateLimitService } from '@app/common/rate-limit.service';
import { metrics } from '@sentry/nestjs';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { FanoutService } from '@app/realtime/fanout/fanout.service';
import { PresenceService } from '@app/realtime/presence/presence.service';
import {
  HOME_INVITE_RATE_LIMIT,
  HOME_INVITE_RATE_WINDOW_SECONDS,
  HOME_ACTION_RATE_LIMIT,
  HOME_ACTION_RATE_WINDOW_SECONDS,
  MAX_PENDING_INVITATIONS_PER_HOME,
} from './home.constants';
import { buildInvitationExpiry, isExpired } from './home.policy';
import { HomePolicyService } from './home-policy.service';
import { HomeMembershipService } from './home-membership.service';
import { HomeService } from './home.service';
import {
  assertHomeUsersNotBlocked,
  assertSharedHomeChannel,
  type HomeChannelContext,
} from './home-channel-access';

/**
 * Home invitations (Phase 3).
 * Members can invite connections or people from a shared channel. Invites last
 * 20 seconds. Capacity is enforced transactionally at accept time so
 * a pending invite can become valid again (spec #10) or fail HOME_FULL (#9).
 */
@Injectable()
export class HomeInvitationService {
  private readonly logger = new Logger(HomeInvitationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly homes: HomeService,
    private readonly memberships: HomeMembershipService,
    private readonly policy: HomePolicyService,
    private readonly presence: PresenceService,
    private readonly rateLimit: RateLimitService,
    private readonly fanout: FanoutService,
  ) {}

  async createInvitation(
    inviterId: string,
    targetId: string,
    channel?: HomeChannelContext,
  ) {
    if (inviterId === targetId) {
      throw new BadRequestException('CANNOT_INVITE_SELF');
    }

    await this.rateLimit.assertAllowed(
      `home:invite:rate:${inviterId}`,
      HOME_INVITE_RATE_LIMIT,
      HOME_INVITE_RATE_WINDOW_SECONDS,
    );

    const [inviter, invitee] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: inviterId },
        select: { id: true, status: true },
      }),
      this.prisma.user.findUnique({
        where: channel ? { publicUserId: targetId } : { id: targetId },
        select: {
          id: true, status: true,
          settings: { select: { hideHomeOnline: true, allowHomeInvites: true, homeInvitesConnectionsOnly: true } },
        },
      }),
    ]);

    if (!inviter || inviter.status !== UserStatus.active) {
      throw new ForbiddenException('ACCOUNT_NOT_ALLOWED');
    }
    if (!invitee || invitee.status === UserStatus.deleted) {
      throw new NotFoundException('USER_NOT_FOUND');
    }
    if (invitee.status !== UserStatus.active) {
      throw new ForbiddenException('USER_UNAVAILABLE');
    }
    const inviteeId = invitee.id;
    if (inviterId === inviteeId) {
      throw new BadRequestException('CANNOT_INVITE_SELF');
    }
    await assertHomeUsersNotBlocked(this.prisma, inviterId, inviteeId);

    if (channel) {
      await assertSharedHomeChannel(this.prisma, inviterId, inviteeId, channel);
    }
    if (!channel || invitee.settings?.homeInvitesConnectionsOnly) {
      const { userLowId, userHighId } = this.normalizedPair(inviterId, inviteeId);
      const connection = await this.prisma.connection.findUnique({
        where: { userLowId_userHighId: { userLowId, userHighId } },
      });
      if (connection?.status !== ConnectionStatus.accepted) {
        throw new ForbiddenException(channel ? 'HOME_INVITES_DISABLED' : 'NOT_A_CONNECTION');
      }
    }

    if (invitee.settings?.hideHomeOnline || !(await this.presence.isUserOnline(inviteeId))) {
      throw new ConflictException('TARGET_OFFLINE');
    }
    if (invitee.settings?.allowHomeInvites === false) {
      throw new ForbiddenException('HOME_INVITES_DISABLED');
    }

    const inviteeMembership = await this.prisma.homeMembership.findUnique({
      where: { userId: inviteeId },
    });
    if (inviteeMembership) {
      const inviterMembership = await this.prisma.homeMembership.findUnique({
        where: { userId: inviterId },
      });
      if (!inviterMembership) {
        throw new ConflictException('USER_ALREADY_IN_ANOTHER_HOME');
      }
      this.policy.assertCanInvite({
        inviterHomeId: inviterMembership.homeId,
        inviteeHomeId: inviteeMembership.homeId,
      });
    }
    const home = await this.homes.getInvitationHome(inviterId);

    const invitation = await this.prisma.$transaction(async (tx) => {
      await this.homes.lockHomeInTx(tx, home.id);
      const [inviterMembership, currentInviteeMembership] = await Promise.all([
        tx.homeMembership.findUnique({ where: { userId: inviterId } }),
        tx.homeMembership.findUnique({ where: { userId: inviteeId } }),
      ]);
      const canInviteFromHome = inviterMembership
        ? inviterMembership.homeId === home.id
        : home.ownerId === inviterId;
      this.policy.assertCanInvite({
        inviterHomeId: canInviteFromHome ? home.id : null,
        inviteeHomeId: currentInviteeMembership?.homeId ?? null,
      });
      const now = new Date();
      const pending = {
        homeId: home.id,
        status: HomeInvitationStatus.PENDING,
        expiresAt: { gt: now },
      };
      const [pendingInHome, duplicate] = await Promise.all([
        tx.homeInvitation.count({ where: pending }),
        tx.homeInvitation.findFirst({ where: { ...pending, inviteeId } }),
      ]);
      if (duplicate) {
        throw new ConflictException('INVITATION_ALREADY_PENDING');
      }
      if (pendingInHome >= MAX_PENDING_INVITATIONS_PER_HOME) {
        throw new ConflictException('INVITATION_LIMIT_REACHED');
      }
      return tx.homeInvitation.create({
        data: {
          homeId: home.id,
          inviterId,
          inviteeId,
          fromChannel: Boolean(channel),
          status: HomeInvitationStatus.PENDING,
          expiresAt: buildInvitationExpiry(now),
        },
      });
    });

    this.logger.log(
      `home.invitation.created home=${home.id} inviter=${inviterId} invitee=${inviteeId}`,
    );
    void this.fanout.publishUserEvent(
      [inviterId, inviteeId],
      'home:invitation:new',
      {
        invitation: {
          id: invitation.id,
          homeId: invitation.homeId,
          inviterId,
          inviteeId,
          expiresAt: invitation.expiresAt.toISOString(),
        },
      },
    );
    metrics.count('home.offer.created', 1, {
      attributes: { type: 'invitation' },
    });
    return invitation;
  }

  async acceptInvitation(userId: string, invitationId: string) {
    await this.rateLimit.assertAllowed(
      `home:actions:rate:${userId}`,
      HOME_ACTION_RATE_LIMIT,
      HOME_ACTION_RATE_WINDOW_SECONDS,
    );
    const invitation = await this.prisma.homeInvitation.findUnique({
      where: { id: invitationId },
      include: { home: { select: { ownerId: true } } },
    });
    if (!invitation) {
      throw new NotFoundException('INVITATION_NOT_FOUND');
    }
    if (invitation.inviteeId !== userId) {
      throw new ForbiddenException('INVITATION_ACTION_NOT_ALLOWED');
    }
    if (
      invitation.status === HomeInvitationStatus.EXPIRED ||
      invitation.status === HomeInvitationStatus.CANCELLED
    ) {
      throw new ConflictException('INVITATION_EXPIRED');
    }
    if (invitation.status !== HomeInvitationStatus.PENDING) {
      throw new ConflictException('INVITATION_ALREADY_RESPONDED');
    }
    if (isExpired(invitation.expiresAt)) {
      await this.markExpired(invitation);
      throw new ConflictException('INVITATION_EXPIRED');
    }

    // A solo owner can still start the Home. Other senders must still be members.
    const inviterMembership = await this.prisma.homeMembership.findUnique({
      where: { userId: invitation.inviterId },
    });
    if (
      inviterMembership
        ? inviterMembership.homeId !== invitation.homeId
        : invitation.home.ownerId !== invitation.inviterId
    ) {
      await this.markCancelled(invitation.id);
      throw new ConflictException('INVITATION_EXPIRED');
    }

    let homeId: string;
    try {
      homeId = await this.prisma.$transaction(async (tx) => {
        await this.homes.lockHomeInTx(tx, invitation.homeId);
        const fresh = await tx.homeInvitation.findUnique({
          where: { id: invitationId },
          include: {
            inviter: { select: { status: true } },
            invitee: {
              select: {
                status: true,
                settings: { select: { hideHomeOnline: true, allowHomeInvites: true, homeInvitesConnectionsOnly: true } },
              },
            },
          },
        });
        if (!fresh) {
          throw new NotFoundException('INVITATION_NOT_FOUND');
        }
        if (fresh.status !== HomeInvitationStatus.PENDING) {
          throw new ConflictException('INVITATION_ALREADY_RESPONDED');
        }
        if (isExpired(fresh.expiresAt)) {
          throw new ConflictException('INVITATION_EXPIRED');
        }
        if (fresh.invitee?.settings?.hideHomeOnline || fresh.invitee?.settings?.allowHomeInvites === false) {
          throw new ConflictException('INVITATION_EXPIRED');
        }
        const inviterStillThere = await tx.homeMembership.findUnique({
          where: { userId: fresh.inviterId },
        });
        if (
          inviterStillThere
            ? inviterStillThere.homeId !== fresh.homeId
            : invitation.home.ownerId !== fresh.inviterId
        ) {
          throw new ConflictException('INVITATION_EXPIRED');
        }
        await assertHomeUsersNotBlocked(tx, fresh.inviterId, userId);
        if (fresh.fromChannel) {
          if (
            fresh.inviter.status !== UserStatus.active ||
            fresh.invitee.status !== UserStatus.active
          ) {
            throw new ForbiddenException('USER_UNAVAILABLE');
          }
        }
        if (!fresh.fromChannel || fresh.invitee.settings?.homeInvitesConnectionsOnly) {
          const { userLowId, userHighId } = this.normalizedPair(fresh.inviterId, userId);
          const connection = await tx.connection.findUnique({
            where: {
              userLowId_userHighId: { userLowId, userHighId },
              requester: { status: UserStatus.active },
              receiver: { status: UserStatus.active },
            },
          });
          if (connection?.status !== ConnectionStatus.accepted) {
            throw new ForbiddenException(fresh.fromChannel ? 'HOME_INVITES_DISABLED' : 'NOT_A_CONNECTION');
          }
        }
        // Insert in user ID order so simultaneous reciprocal accepts take
        // the unique membership keys in the same order.
        const joiningUserIds = inviterStillThere
          ? [userId]
          : [userId, fresh.inviterId].sort();
        for (const joiningUserId of joiningUserIds) {
          await this.memberships.joinHomeInTx(
            tx,
            fresh.homeId,
            joiningUserId,
            joiningUserId === userId
              ? HomeMemberRole.PARTICIPANT
              : HomeMemberRole.OWNER,
          );
        }
        const respondedAt = new Date();
        if (isExpired(fresh.expiresAt, respondedAt)) {
          throw new ConflictException('INVITATION_EXPIRED');
        }
        if (!inviterStillThere) {
          await tx.home.update({
            where: { id: fresh.homeId },
            data: { createdAt: respondedAt },
          });
        }
        await tx.homeInvitation.update({
          where: { id: invitationId, status: HomeInvitationStatus.PENDING },
          data: {
            status: HomeInvitationStatus.ACCEPTED,
            respondedAt,
          },
        });
        return fresh.homeId;
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('ALREADY_IN_HOME');
      }
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2025'
      ) {
        throw new ConflictException('INVITATION_ALREADY_RESPONDED');
      }
      throw error;
    }

    const home = await this.homes.getHomeById(homeId);
    this.logger.log(
      `home.invitation.accepted home=${homeId} invitee=${userId}`,
    );
    void this.fanout.publishUserEvent(
      home.memberships.map((m) => m.userId),
      'home:member:joined',
      { homeId, userId },
    );
    void this.fanout.publishUserEvent(
      [invitation.inviterId, userId],
      'home:invitation:accepted',
      {
        homeId,
        offerId: invitationId,
      },
    );
    metrics.count('home.offer.accepted', 1, {
      attributes: { type: 'invitation' },
    });
    return home;
  }

  async rejectInvitation(userId: string, invitationId: string) {
    await this.rateLimit.assertAllowed(
      `home:actions:rate:${userId}`,
      HOME_ACTION_RATE_LIMIT,
      HOME_ACTION_RATE_WINDOW_SECONDS,
    );
    const invitation = await this.prisma.homeInvitation.findUnique({
      where: { id: invitationId },
    });
    if (!invitation) {
      throw new NotFoundException('INVITATION_NOT_FOUND');
    }
    if (invitation.inviteeId !== userId) {
      throw new ForbiddenException('INVITATION_ACTION_NOT_ALLOWED');
    }
    if (
      invitation.status === HomeInvitationStatus.EXPIRED ||
      invitation.status === HomeInvitationStatus.CANCELLED
    ) {
      throw new ConflictException('INVITATION_EXPIRED');
    }
    if (invitation.status !== HomeInvitationStatus.PENDING) {
      throw new ConflictException('INVITATION_ALREADY_RESPONDED');
    }
    if (isExpired(invitation.expiresAt)) {
      await this.markExpired(invitation);
      throw new ConflictException('INVITATION_EXPIRED');
    }

    const response = {
      status: HomeInvitationStatus.REJECTED,
      respondedAt: new Date(),
    };
    const update = await this.prisma.homeInvitation.updateMany({
      where: { id: invitationId, status: HomeInvitationStatus.PENDING },
      data: response,
    });
    if (update.count === 0) {
      throw new ConflictException('INVITATION_ALREADY_RESPONDED');
    }

    this.logger.log(
      `home.invitation.rejected home=${invitation.homeId} invitee=${userId}`,
    );
    void this.fanout.publishUserEvent(
      [invitation.inviterId, userId],
      'home:invitation:rejected',
      { homeId: invitation.homeId, offerId: invitationId },
    );
    metrics.count('home.offer.rejected', 1, {
      attributes: { type: 'invitation' },
    });
    return { ...invitation, ...response };
  }

  private async markExpired(invitation: {
    id: string;
    homeId: string;
    inviterId: string;
    inviteeId: string;
  }): Promise<void> {
    const result = await this.prisma.homeInvitation.updateMany({
      where: { id: invitation.id, status: HomeInvitationStatus.PENDING },
      data: {
        status: HomeInvitationStatus.EXPIRED,
        respondedAt: new Date(),
      },
    });
    if (result.count) {
      metrics.count('home.offer.expired', 1, {
        attributes: { type: 'invitation' },
      });
      void this.fanout.publishUserEvent(
        [invitation.inviterId, invitation.inviteeId],
        'home:invitation:expired',
        {
          homeId: invitation.homeId,
          offerId: invitation.id,
        },
      );
    }
  }

  private async markCancelled(invitationId: string): Promise<void> {
    await this.prisma.homeInvitation.updateMany({
      where: { id: invitationId, status: HomeInvitationStatus.PENDING },
      data: {
        status: HomeInvitationStatus.CANCELLED,
        respondedAt: new Date(),
      },
    });
  }

  private normalizedPair(firstUserId: string, secondUserId: string) {
    const [userLowId, userHighId] = [firstUserId, secondUserId].sort();
    return { userLowId, userHighId };
  }

}
