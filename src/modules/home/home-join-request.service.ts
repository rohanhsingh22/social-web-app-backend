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
  HomeJoinRequestStatus,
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
  HOME_JOIN_REQUEST_RATE_LIMIT,
  HOME_JOIN_REQUEST_RATE_WINDOW_SECONDS,
  HOME_ACTION_RATE_LIMIT,
  HOME_ACTION_RATE_WINDOW_SECONDS,
  MAX_PENDING_JOIN_REQUESTS_PER_HOME,
} from './home.constants';
import { buildJoinRequestExpiry, isExpired } from './home.policy';
import { HomePolicyService } from './home-policy.service';
import { HomeMembershipService } from './home-membership.service';
import { HomeService } from './home.service';
import {
  assertHomeUsersNotBlocked,
  assertSharedHomeChannel,
  type HomeChannelContext,
} from './home-channel-access';

/**
 * Home join requests (Phase 4).
 * A user without a Home requests to join through a connection or a member
 * they found in a shared channel. Capacity is enforced at creation and acceptance.
 */
@Injectable()
export class HomeJoinRequestService {
  private readonly logger = new Logger(HomeJoinRequestService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly homes: HomeService,
    private readonly memberships: HomeMembershipService,
    private readonly policy: HomePolicyService,
    private readonly presence: PresenceService,
    private readonly rateLimit: RateLimitService,
    private readonly fanout: FanoutService,
  ) {}

  async createJoinRequest(
    requesterId: string,
    targetId: string,
    channel?: HomeChannelContext,
  ) {
    if (requesterId === targetId) {
      throw new BadRequestException('CANNOT_REQUEST_SELF');
    }

    await this.rateLimit.assertAllowed(
      `home:request:rate:${requesterId}`,
      HOME_JOIN_REQUEST_RATE_LIMIT,
      HOME_JOIN_REQUEST_RATE_WINDOW_SECONDS,
    );

    const [requester, target] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: requesterId },
        select: { id: true, status: true },
      }),
      this.prisma.user.findUnique({
        where: channel ? { publicUserId: targetId } : { id: targetId },
        select: { id: true, status: true, settings: { select: { hideHomeOnline: true } } },
      }),
    ]);

    if (!requester || requester.status !== UserStatus.active) {
      throw new ForbiddenException('ACCOUNT_NOT_ALLOWED');
    }
    if (!target || target.status === UserStatus.deleted) {
      throw new NotFoundException('USER_NOT_FOUND');
    }
    if (target.status !== UserStatus.active) {
      throw new ForbiddenException('USER_UNAVAILABLE');
    }
    const targetMemberId = target.id;
    if (requesterId === targetMemberId) {
      throw new BadRequestException('CANNOT_REQUEST_SELF');
    }
    if (channel) {
      await assertHomeUsersNotBlocked(this.prisma, requesterId, targetMemberId);
      await assertSharedHomeChannel(this.prisma, requesterId, targetMemberId, channel);
      if (target.settings?.hideHomeOnline) {
        throw new ConflictException('TARGET_OFFLINE');
      }
    }

    const [requesterMembership, targetMembership] = await Promise.all([
      this.prisma.homeMembership.findUnique({ where: { userId: requesterId } }),
      this.prisma.homeMembership.findUnique({
        where: { userId: targetMemberId },
      }),
    ]);
    this.policy.assertCanRequestJoin({
      requesterHomeId: requesterMembership?.homeId ?? null,
      targetHomeId: targetMembership?.homeId ?? null,
    });
    if (!targetMembership) {
      throw new ConflictException('TARGET_HAS_NO_HOME');
    }

    if (!channel) {
      const { userLowId, userHighId } = this.normalizedPair(requesterId, targetMemberId);
      const connection = await this.prisma.connection.findUnique({
        where: { userLowId_userHighId: { userLowId, userHighId } },
      });
      if (connection?.status !== ConnectionStatus.accepted) {
        throw new ForbiddenException('NOT_A_CONNECTION');
      }
    }

    if (target.settings?.hideHomeOnline || !(await this.presence.isUserOnline(targetMemberId))) {
      throw new ConflictException('TARGET_OFFLINE');
    }

    const homeId = targetMembership.homeId;
    const request = await this.prisma.$transaction(async (tx) => {
      await this.homes.lockHomeInTx(tx, homeId);
      const [currentRequester, currentTarget] = await Promise.all([
        tx.homeMembership.findUnique({ where: { userId: requesterId } }),
        tx.homeMembership.findUnique({ where: { userId: targetMemberId } }),
      ]);
      this.policy.assertCanRequestJoin({
        requesterHomeId: currentRequester?.homeId ?? null,
        targetHomeId: currentTarget?.homeId === homeId ? homeId : null,
      });
      const now = new Date();
      const pending = {
        homeId,
        status: HomeJoinRequestStatus.PENDING,
        expiresAt: { gt: now },
      };
      const [memberCount, pendingInHome, duplicate] = await Promise.all([
        tx.homeMembership.count({ where: { homeId } }),
        tx.homeJoinRequest.count({ where: pending }),
        tx.homeJoinRequest.findFirst({ where: { ...pending, requesterId } }),
      ]);
      if (duplicate) {
        throw new ConflictException('JOIN_REQUEST_ALREADY_PENDING');
      }
      this.policy.assertCapacity(memberCount);
      if (pendingInHome >= MAX_PENDING_JOIN_REQUESTS_PER_HOME) {
        throw new ConflictException('JOIN_REQUEST_LIMIT_REACHED');
      }
      return tx.homeJoinRequest.create({
        data: {
          homeId,
          requesterId,
          targetMemberId,
          fromChannel: Boolean(channel),
          status: HomeJoinRequestStatus.PENDING,
          expiresAt: buildJoinRequestExpiry(now),
        },
      });
    });

    this.logger.log(
      `home.join_request.created home=${homeId} requester=${requesterId} target=${targetMemberId}`,
    );
    void this.fanout.publishUserEvent(
      [requesterId, targetMemberId],
      'home:join-request:new',
      {
        joinRequest: {
          id: request.id,
          homeId: request.homeId,
          requesterId,
          targetMemberId,
          expiresAt: request.expiresAt.toISOString(),
        },
      },
    );
    metrics.count('home.offer.created', 1, {
      attributes: { type: 'join_request' },
    });
    return request;
  }

  async acceptJoinRequest(userId: string, requestId: string) {
    await this.rateLimit.assertAllowed(
      `home:actions:rate:${userId}`,
      HOME_ACTION_RATE_LIMIT,
      HOME_ACTION_RATE_WINDOW_SECONDS,
    );
    const request = await this.prisma.homeJoinRequest.findUnique({
      where: { id: requestId },
    });
    if (!request) {
      throw new NotFoundException('JOIN_REQUEST_NOT_FOUND');
    }
    if (request.targetMemberId !== userId) {
      throw new ForbiddenException('JOIN_REQUEST_ACTION_NOT_ALLOWED');
    }
    if (request.status === HomeJoinRequestStatus.EXPIRED) {
      throw new ConflictException('JOIN_REQUEST_EXPIRED');
    }
    if (request.status !== HomeJoinRequestStatus.PENDING) {
      throw new ConflictException('JOIN_REQUEST_ALREADY_RESPONDED');
    }
    if (isExpired(request.expiresAt)) {
      await this.markExpired(request);
      throw new ConflictException('JOIN_REQUEST_EXPIRED');
    }

    const targetMembership = await this.prisma.homeMembership.findUnique({
      where: { userId: request.targetMemberId },
    });
    if (!targetMembership || targetMembership.homeId !== request.homeId) {
      await this.markExpired(request);
      throw new ConflictException('JOIN_REQUEST_EXPIRED');
    }

    let homeId: string;
    try {
      homeId = await this.prisma.$transaction(async (tx) => {
        await this.homes.lockHomeInTx(tx, request.homeId);
        const fresh = await tx.homeJoinRequest.findUnique({
          where: { id: requestId },
          include: {
            requester: { select: { status: true } },
            targetMember: { select: { status: true, settings: { select: { hideHomeOnline: true } } } },
          },
        });
        if (!fresh) {
          throw new NotFoundException('JOIN_REQUEST_NOT_FOUND');
        }
        if (fresh.status !== HomeJoinRequestStatus.PENDING) {
          throw new ConflictException('JOIN_REQUEST_ALREADY_RESPONDED');
        }
        if (isExpired(fresh.expiresAt)) {
          throw new ConflictException('JOIN_REQUEST_EXPIRED');
        }
        const targetStillThere = await tx.homeMembership.findUnique({
          where: { userId: fresh.targetMemberId },
        });
        if (!targetStillThere || targetStillThere.homeId !== fresh.homeId) {
          throw new ConflictException('JOIN_REQUEST_EXPIRED');
        }
        if (fresh.fromChannel) {
          await assertHomeUsersNotBlocked(tx, fresh.requesterId, userId);
          if (
            fresh.requester.status !== UserStatus.active ||
            fresh.targetMember.status !== UserStatus.active ||
            fresh.targetMember.settings?.hideHomeOnline
          ) {
            throw new ForbiddenException('USER_UNAVAILABLE');
          }
        } else {
          const { userLowId, userHighId } = this.normalizedPair(fresh.requesterId, userId);
          const connection = await tx.connection.findUnique({
            where: {
              userLowId_userHighId: { userLowId, userHighId },
              requester: { status: UserStatus.active },
              receiver: { status: UserStatus.active },
            },
          });
          if (connection?.status !== ConnectionStatus.accepted) {
            throw new ForbiddenException('NOT_A_CONNECTION');
          }
        }
        await this.memberships.joinHomeInTx(
          tx,
          fresh.homeId,
          fresh.requesterId,
          HomeMemberRole.PARTICIPANT,
        );
        const respondedAt = new Date();
        if (isExpired(fresh.expiresAt, respondedAt)) {
          throw new ConflictException('JOIN_REQUEST_EXPIRED');
        }
        await tx.homeJoinRequest.update({
          where: { id: requestId, status: HomeJoinRequestStatus.PENDING },
          data: {
            status: HomeJoinRequestStatus.ACCEPTED,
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
        throw new ConflictException('JOIN_REQUEST_ALREADY_RESPONDED');
      }
      throw error;
    }

    const home = await this.homes.getHomeById(homeId);
    this.logger.log(
      `home.join_request.accepted home=${homeId} requester=${request.requesterId}`,
    );
    void this.fanout.publishUserEvent(
      home.memberships.map((m) => m.userId),
      'home:member:joined',
      { homeId, userId: request.requesterId },
    );
    void this.fanout.publishUserEvent(
      [request.requesterId, userId],
      'home:join-request:accepted',
      {
        homeId,
        offerId: requestId,
      },
    );
    metrics.count('home.offer.accepted', 1, {
      attributes: { type: 'join_request' },
    });
    return home;
  }

  async rejectJoinRequest(userId: string, requestId: string) {
    await this.rateLimit.assertAllowed(
      `home:actions:rate:${userId}`,
      HOME_ACTION_RATE_LIMIT,
      HOME_ACTION_RATE_WINDOW_SECONDS,
    );
    const request = await this.prisma.homeJoinRequest.findUnique({
      where: { id: requestId },
    });
    if (!request) {
      throw new NotFoundException('JOIN_REQUEST_NOT_FOUND');
    }
    if (request.targetMemberId !== userId) {
      throw new ForbiddenException('JOIN_REQUEST_ACTION_NOT_ALLOWED');
    }
    if (request.status === HomeJoinRequestStatus.EXPIRED) {
      throw new ConflictException('JOIN_REQUEST_EXPIRED');
    }
    if (request.status !== HomeJoinRequestStatus.PENDING) {
      throw new ConflictException('JOIN_REQUEST_ALREADY_RESPONDED');
    }
    if (isExpired(request.expiresAt)) {
      await this.markExpired(request);
      throw new ConflictException('JOIN_REQUEST_EXPIRED');
    }

    const response = {
      status: HomeJoinRequestStatus.REJECTED,
      respondedAt: new Date(),
    };
    const update = await this.prisma.homeJoinRequest.updateMany({
      where: { id: requestId, status: HomeJoinRequestStatus.PENDING },
      data: response,
    });
    if (update.count === 0) {
      throw new ConflictException('JOIN_REQUEST_ALREADY_RESPONDED');
    }

    this.logger.log(
      `home.join_request.rejected home=${request.homeId} requester=${request.requesterId}`,
    );
    void this.fanout.publishUserEvent(
      [request.requesterId, userId],
      'home:join-request:rejected',
      { homeId: request.homeId, offerId: requestId },
    );
    metrics.count('home.offer.rejected', 1, {
      attributes: { type: 'join_request' },
    });
    return { ...request, ...response };
  }

  private async markExpired(request: {
    id: string;
    homeId: string;
    requesterId: string;
    targetMemberId: string;
  }): Promise<void> {
    const result = await this.prisma.homeJoinRequest.updateMany({
      where: { id: request.id, status: HomeJoinRequestStatus.PENDING },
      data: {
        status: HomeJoinRequestStatus.EXPIRED,
        respondedAt: new Date(),
      },
    });
    if (result.count) {
      metrics.count('home.offer.expired', 1, {
        attributes: { type: 'join_request' },
      });
      void this.fanout.publishUserEvent(
        [request.requesterId, request.targetMemberId],
        'home:join-request:expired',
        {
          homeId: request.homeId,
          offerId: request.id,
        },
      );
    }
  }

  private normalizedPair(firstUserId: string, secondUserId: string) {
    const [userLowId, userHighId] = [firstUserId, secondUserId].sort();
    return { userLowId, userHighId };
  }
}
