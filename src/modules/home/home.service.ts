import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  ConnectionStatus,
  HomeInvitationStatus,
  HomeJoinRequestStatus,
  Prisma,
  UserStatus,
} from '@prisma/client';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { isAvatarVisible } from '@app/common/avatar-visibility';
import { profileCardSelect, toProfileCard } from '@app/common/profile-card';
import { applyPublicProfileDetails } from '@app/common/public-profile-details';
import { normalizePublicUserId } from '@app/common/public-user-id';
import { captureException, metrics } from '@sentry/nestjs';
import { FanoutService } from '@app/realtime/fanout/fanout.service';
import { CharactersService } from '@app/modules/characters/characters.service';
import { HomePresenceService } from './home-presence.service';
import { HomeVoiceService } from './voice/home-voice.service';
import type { UpdateHomePrivacyDto } from './dto/update-home-privacy.dto';

const homePrivacySelect = {
  hideHomeOnline: true,
  allowHomeInvites: true,
  homeInvitesConnectionsOnly: true,
} as const;

function inviteConnectionFilter(userId: string): Prisma.UserWhereInput {
  return {
    OR: [
      { connectionsSent: { some: { receiverId: userId, status: ConnectionStatus.accepted } } },
      { connectionsGot: { some: { requesterId: userId, status: ConnectionStatus.accepted } } },
    ],
  };
}

/**
 * Home lifecycle + reads (Phase 2 lifecycle, Phase 5 reads).
 * Owns: create/find, read, destroy. Membership joins/leaves live in
 * HomeMembershipService to keep this file small (spec #25).
 */
@Injectable()
export class HomeService {
  private readonly logger = new Logger(HomeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly fanout: FanoutService,
    private readonly homePresence: HomePresenceService,
    private readonly voice: HomeVoiceService,
    private readonly characters: CharactersService,
  ) {}

  async getHomeVisit(viewerId: string, requestedId: string) {
    const publicUserId = normalizePublicUserId(requestedId);
    if (!publicUserId) throw new NotFoundException('HOME_VISIT_UNAVAILABLE');

    const owner = await this.prisma.user.findFirst({
      where: {
        publicUserId,
        status: { notIn: ['banned', 'deleted'] },
        blocksMade: { none: { blockedUserId: viewerId } },
        blocksReceived: { none: { blockerId: viewerId } },
        OR: [
          { id: viewerId },
          { settings: { homeVisitAudience: 'signed_in' } },
          { settings: { homeVisitAudience: 'connections' }, ...inviteConnectionFilter(viewerId) },
        ],
      },
      select: {
        id: true,
        settings: { select: { profileVisibility: true, showGiftTotals: true } },
        profile: {
          select: {
            ...profileCardSelect,
            bio: true,
            ageGroup: true,
            region: true,
            primaryLanguage: true,
            characterConfig: true,
            statusText: true,
            statusExpiresAt: true,
            pinnedThoughtId: true,
          },
        },
      },
    });
    if (!owner?.profile) throw new NotFoundException('HOME_VISIT_UNAVAILABLE');

    const visibility = owner.settings?.profileVisibility as Record<string, unknown> | null;
    const profile = applyPublicProfileDetails(owner.profile, visibility);
    const avatarVisible = isAvatarVisible(visibility);
    const config = avatarVisible ? profile.characterConfig as Record<string, unknown> | null : null;
    const statusVisible = visibility?.status !== false &&
      profile.statusExpiresAt !== null && profile.statusExpiresAt > new Date();
    const thoughtFilter = {
      authorId: owner.id,
      audience: 'public',
      status: 'active',
      deletedAt: null,
      hides: { none: { userId: viewerId } },
      reports: { none: { reporterId: viewerId } },
    } satisfies Prisma.ThoughtWhereInput;
    const thoughtSelect = { id: true, body: true, _count: { select: { likes: true } } } as const;
    const [pinned, top, giftTotals] = await Promise.all([
      profile.pinnedThoughtId
        ? this.prisma.thought.findFirst({
            where: { ...thoughtFilter, id: profile.pinnedThoughtId },
            select: thoughtSelect,
          })
        : null,
      this.prisma.thought.findMany({
        where: {
          ...thoughtFilter,
          likes: { some: {} },
          ...(profile.pinnedThoughtId && { id: { not: profile.pinnedThoughtId } }),
        },
        orderBy: [{ likes: { _count: 'desc' } }, { createdAt: 'desc' }, { id: 'desc' }],
        take: 3,
        select: thoughtSelect,
      }),
      owner.settings?.showGiftTotals
        ? this.prisma.socialGift.aggregate({
            where: { recipientId: owner.id },
            _count: { _all: true },
            _sum: { appreciationPoints: true },
          })
        : null,
    ]);

    return {
      publicUserId,
      displayName: profile.displayName,
      bio: profile.bio,
      ageGroup: profile.ageGroup,
      region: profile.region,
      primaryLanguage: profile.primaryLanguage,
      toli: profile.toli,
      profilePicture: toProfileCard(profile, avatarVisible).profilePicture,
      characterVisible: avatarVisible,
      character: this.toResolvedCharacter(config),
      characterConfig: config && {
        gender: config.gender,
        skinColor: config.skinColor ?? config.skin_color,
        hairColor: config.hairColor ?? config.hair_color,
        outfitColor: config.outfitColor ?? config.outfit_color,
      },
      statusText: statusVisible ? profile.statusText : null,
      statusExpiresAt: statusVisible ? profile.statusExpiresAt : null,
      giftsReceived: giftTotals?._count._all ?? null,
      appreciationPoints: giftTotals ? giftTotals._sum.appreciationPoints ?? 0 : null,
      thoughts: (pinned ? [pinned, ...top.slice(0, 2)] : top).map(({ id, body, _count }) => ({
        id,
        body,
        likeCount: _count.likes,
        pinned: id === pinned?.id,
      })),
    };
  }

  /** Invitations from solo users use an empty Home until someone accepts. */
  async getInvitationHome(userId: string) {
    const existing = await this.prisma.homeMembership.findUnique({
      where: { userId },
      include: { home: true },
    });
    if (existing) {
      return existing.home;
    }

    try {
      return await this.prisma.home.upsert({
        where: { ownerId: userId },
        create: { ownerId: userId },
        update: {},
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const retry = await this.prisma.home.findUnique({
          where: { ownerId: userId },
        });
        if (retry) {
          return retry;
        }
      }
      throw error;
    }
  }

  /** Current user's Home with memberships, or null when homeless. */
  async getHomeForUser(userId: string) {
    const membership = await this.prisma.homeMembership.findUnique({
      where: { userId },
      include: { home: { include: { memberships: true } } },
    });
    return membership?.home ?? null;
  }

  async getHomeById(homeId: string) {
    const home = await this.prisma.home.findUnique({
      where: { id: homeId },
      include: { memberships: true },
    });
    if (!home) {
      throw new NotFoundException('HOME_NOT_FOUND');
    }
    return home;
  }

  async lockHomeInTx(tx: Prisma.TransactionClient, homeId: string) {
    const locked = await tx.home.updateMany({
      where: { id: homeId },
      data: { updatedAt: new Date() },
    });
    if (!locked.count) {
      throw new NotFoundException('HOME_DESTROYED');
    }
  }

  async getPendingOffers(userId: string) {
    const now = new Date();
    const [invitations, joinRequests] = await Promise.all([
      this.prisma.homeInvitation.findMany({
        where: {
          inviteeId: userId,
          status: HomeInvitationStatus.PENDING,
          expiresAt: { gt: now },
          invitee: {
            status: UserStatus.active,
            homeMembership: null,
            OR: [
              { settings: null },
              { settings: { hideHomeOnline: false, allowHomeInvites: true } },
            ],
          },
          inviter: {
            status: UserStatus.active,
            blocksMade: { none: { blockedUserId: userId } },
            blocksReceived: { none: { blockerId: userId } },
          },
          OR: [
            {
              fromChannel: true,
              invitee: { OR: [{ settings: null }, { settings: { homeInvitesConnectionsOnly: false } }] },
            },
            { inviter: inviteConnectionFilter(userId) },
          ],
        },
        include: { inviter: { select: { profile: { select: { displayName: true } } } } },
        orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.homeJoinRequest.findMany({
        where: {
          targetMemberId: userId,
          status: HomeJoinRequestStatus.PENDING,
          expiresAt: { gt: now },
          requester: {
            status: UserStatus.active,
            homeMembership: null,
            blocksMade: { none: { blockedUserId: userId } },
            blocksReceived: { none: { blockerId: userId } },
          },
          targetMember: {
            status: UserStatus.active,
            homeMembership: { isNot: null },
            OR: [{ settings: null }, { settings: { hideHomeOnline: false } }],
          },
        },
        include: { requester: { select: { profile: { select: { displayName: true } } } } },
        orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
      }),
    ]);
    return { invitations, joinRequests };
  }

  async getPrivacy(userId: string) {
    return (await this.prisma.userSettings.findUnique({
      where: { userId },
      select: homePrivacySelect,
    })) ?? { hideHomeOnline: false, allowHomeInvites: true, homeInvitesConnectionsOnly: false };
  }

  async updatePrivacy(userId: string, input: UpdateHomePrivacyDto) {
    const { privacy, peers } = await this.prisma.$transaction(async (tx) => {
      const privacy = await tx.userSettings.upsert({
        where: { userId },
        create: { userId, ...input },
        update: input,
        select: homePrivacySelect,
      });
      const respondedAt = new Date();
      if (privacy.hideHomeOnline || !privacy.allowHomeInvites || input.homeInvitesConnectionsOnly) {
        await tx.homeInvitation.updateMany({
          where: {
            inviteeId: userId,
            status: HomeInvitationStatus.PENDING,
            ...(privacy.hideHomeOnline || !privacy.allowHomeInvites
              ? {}
              : { inviter: { NOT: inviteConnectionFilter(userId) } }),
          },
          data: { status: HomeInvitationStatus.CANCELLED, respondedAt },
        });
      }
      if (privacy.hideHomeOnline) {
        await tx.homeJoinRequest.updateMany({
          where: { targetMemberId: userId, status: HomeJoinRequestStatus.PENDING },
          data: { status: HomeJoinRequestStatus.EXPIRED, respondedAt },
        });
      }
      const peers = await tx.connection.findMany({
        where: {
          status: ConnectionStatus.accepted,
          OR: [{ requesterId: userId }, { receiverId: userId }],
        },
        select: { requesterId: true, receiverId: true },
      });
      return { privacy, peers };
    });

    void this.fanout.publishUserEvent([
      userId,
      ...peers.map(({ requesterId, receiverId }) => userId === requesterId ? receiverId : requesterId),
    ], 'home:privacy:changed');
    return privacy;
  }

  /**
   * Render-ready Home state (spec #34-35). One call carries every member's
   * identity + characterConfig + presence, so the frontend never fetches
   * per-member profiles. characterConfig appears here only — never on
   * generic social surfaces (spec #36).
   */
  async getHomeState(userId: string) {
    const membership = await this.prisma.homeMembership.findUnique({
      where: { userId },
      include: {
        home: { include: { memberships: { orderBy: { joinedAt: 'asc' } } } },
      },
    });
    if (!membership || membership.home.memberships.length < 2) {
      return null;
    }

    const home = membership.home;
    const memberIds = home.memberships.map((m) => m.userId);
    const [users, presence, viewerConnections] = await Promise.all([
      this.prisma.user.findMany({
        where: { id: { in: memberIds } },
        select: {
          id: true,
          publicUserId: true,
          settings: { select: { hideHomeOnline: true, profileVisibility: true } },
          profile: {
            select: { ...profileCardSelect, characterConfig: true },
          },
        },
      }),
      this.homePresence.presenceMap(memberIds),
      // Identity card actions (spec §22) need authoritative relationship
      // state — never infer connection status from Home membership.
      this.prisma.connection.findMany({
        where: {
          OR: [{ requesterId: userId }, { receiverId: userId }],
        },
        select: { requesterId: true, receiverId: true, status: true },
      }),
    ]);

    const connectionByUser = new Map(
      viewerConnections.map((c) => {
        const other = c.requesterId === userId ? c.receiverId : c.requesterId;
        let state = 'none';
        if (c.status === ConnectionStatus.accepted) {
          state = 'connected';
        } else if (c.status === ConnectionStatus.pending) {
          state =
            c.requesterId === userId ? 'request_sent' : 'request_received';
        } else if (c.status === ConnectionStatus.blocked) {
          state = 'blocked';
        }
        return [other, state] as const;
      }),
    );

    const byId = new Map(users.map((u) => [u.id, u]));
    return {
      id: home.id,
      ownerId: home.ownerId,
      memberCount: home.memberships.length,
      members: home.memberships.map((m) => {
        const member = byId.get(m.userId);
        const hidden = m.userId !== userId && member?.settings?.hideHomeOnline;
        const avatarVisible =
          m.userId === userId || isAvatarVisible(member?.settings?.profileVisibility);
        const rawConfig = (member?.profile?.characterConfig ??
          null) as Record<string, unknown> | null;
        return {
          userId: m.userId,
          publicUserId: byId.get(m.userId)?.publicUserId ?? null,
          displayName: byId.get(m.userId)?.profile?.displayName ?? 'Someone',
          avatarUrl: avatarVisible ? (member?.profile?.avatarUrl ?? null) : null,
          profilePicture: toProfileCard(member?.profile ?? null, avatarVisible).profilePicture,
          role: m.role,
          isOwner: m.userId === home.ownerId,
          isSelf: m.userId === userId,
          connectionStatus:
            m.userId === userId
              ? 'self'
              : (connectionByUser.get(m.userId) ?? 'none'),
          presence: hidden ? 'offline' : (presence.get(m.userId) ?? 'offline'),
          // Legacy field kept for backward compat — frontend prefers
          // `character` when present.
          characterConfig: rawConfig,
          character: this.toResolvedCharacter(rawConfig),
          joinedAt: m.joinedAt,
        };
      }),
    };
  }

  /**
   * Home-aware connection list (spec #37-38). homeState is AVAILABLE when
   * the target has no Home, MY_HOME for same-Home members, OTHER_HOME with
   * a member count otherwise. Offline rendering comes from `presence`,
   * which is orthogonal (an offline user can still be AVAILABLE).
   */
  async getHomeConnections(viewerId: string) {
    const viewerMembership = await this.prisma.homeMembership.findUnique({
      where: { userId: viewerId },
    });
    const viewerHomeId = viewerMembership?.homeId ?? null;

    const connections = await this.prisma.connection.findMany({
      where: {
        status: ConnectionStatus.accepted,
        OR: [{ requesterId: viewerId }, { receiverId: viewerId }],
      },
      select: { requesterId: true, receiverId: true, status: true },
    });
    const targetIds = [
      ...new Set(
        connections.map((c) =>
          c.requesterId === viewerId ? c.receiverId : c.requesterId,
        ),
      ),
    ];
    if (targetIds.length === 0) {
      return [];
    }

    const [users, memberships, presence] = await Promise.all([
      this.prisma.user.findMany({
        where: { id: { in: targetIds } },
        select: {
          id: true,
          publicUserId: true,
          status: true,
          settings: { select: { ...homePrivacySelect, profileVisibility: true } },
          profile: {
            select: { ...profileCardSelect, characterConfig: true, statusText: true, statusExpiresAt: true },
          },
        },
      }),
      this.prisma.homeMembership.findMany({
        where: { userId: { in: targetIds } },
        select: { userId: true, homeId: true },
      }),
      this.homePresence.presenceMap(targetIds),
    ]);

    const homeByUser = new Map(memberships.map((m) => [m.userId, m.homeId]));
    const homeIds = [...new Set(memberships.map((m) => m.homeId))];
    const byId = new Map(users.map((u) => [u.id, u]));
    const [counts, offlineDurations] = await Promise.all([
      homeIds.length > 0
        ? this.prisma.homeMembership.groupBy({
            by: ['homeId'],
            where: { homeId: { in: homeIds } },
            _count: { homeId: true },
          })
        : [],
      this.homePresence.offlineDurations(
        users
          .filter(
            (user) =>
              !user.settings?.hideHomeOnline && presence.get(user.id) === 'offline',
          )
          .map((user) => user.id),
      ),
    ]);
    const countByHome = new Map(counts.map((c) => [c.homeId, c._count.homeId]));
    const now = new Date();

    return targetIds.map((targetId) => {
      const target = byId.get(targetId);
      const avatarVisible = isAvatarVisible(target?.settings?.profileVisibility);
      const visibility = target?.settings?.profileVisibility as { status?: boolean } | null | undefined;
      const profile = target?.profile;
      const showStatus = visibility?.status !== false &&
        target?.status !== UserStatus.banned && target?.status !== UserStatus.deleted &&
        profile?.statusText && profile.statusExpiresAt && profile.statusExpiresAt > now;
      const hidden = target?.settings?.hideHomeOnline ?? false;
      const targetHomeId = homeByUser.get(targetId) ?? null;
      const homeMemberCount = targetHomeId
        ? (countByHome.get(targetHomeId) ?? 0)
        : 0;
      let homeState: 'AVAILABLE' | 'MY_HOME' | 'OTHER_HOME' = 'AVAILABLE';
      if (targetHomeId && homeMemberCount >= 2) {
        if (targetHomeId === viewerHomeId) homeState = 'MY_HOME';
        else if (!hidden) homeState = 'OTHER_HOME';
      }
      const rawConfig = (byId.get(targetId)?.profile?.characterConfig ??
        null) as Record<string, unknown> | null;
      return {
        userId: targetId,
        publicUserId: byId.get(targetId)?.publicUserId ?? null,
        displayName: byId.get(targetId)?.profile?.displayName ?? 'Someone',
        statusText: showStatus ? profile.statusText : null,
        statusExpiresAt: showStatus ? profile.statusExpiresAt : null,
        avatarUrl: avatarVisible ? (target?.profile?.avatarUrl ?? null) : null,
        profilePicture: toProfileCard(target?.profile ?? null, avatarVisible).profilePicture,
        characterConfig: rawConfig,
        character: this.toResolvedCharacter(rawConfig),
        presence: hidden ? 'offline' : (presence.get(targetId) ?? 'offline'),
        offlineForSeconds: hidden ? null : (offlineDurations.get(targetId) ?? null),
        canReceiveHomeInvites:
          !targetHomeId && !hidden && (target?.settings?.allowHomeInvites ?? true),
        homeState,
        // Authoritative relationship state for the identity card (spec §22).
        connectionStatus: 'connected',
        homeMemberCount: homeState === 'OTHER_HOME' ? homeMemberCount : null,
      };
    });
  }

  /**
   * Owner-only destroy (spec #44). Home row deletion cascades to
   * memberships/invitations/requests. Returns affected users for fanout.
   */
  async destroyHome(homeId: string, actorId: string) {
    const destruction = await this.prisma.$transaction(
      async (tx) => {
        const home = await tx.home.findUnique({
          where: { id: homeId },
          include: { memberships: { where: { userId: actorId } } },
        });
        if (!home) {
          throw new NotFoundException('HOME_NOT_FOUND');
        }
        const [actor] = home.memberships;
        if (!actor) {
          throw new ForbiddenException('NOT_HOME_MEMBER');
        }
        if (actor.role !== 'OWNER') {
          throw new ForbiddenException('NOT_HOME_OWNER');
        }
        await this.lockHomeInTx(tx, homeId);
        const members = await tx.homeMembership.findMany({
          where: { homeId },
          select: { userId: true },
        });
        await tx.home.delete({ where: { id: homeId } });
        return {
          createdAt: home.createdAt,
          removedUserIds: members.map((member) => member.userId),
        };
      },
    );
    return this.finishHomeDestruction(homeId, actorId, destruction);
  }

  /** Tear down voice and notify former members after the deletion commits. */
  async finishHomeDestruction(
    homeId: string,
    actorId: string,
    { removedUserIds, createdAt }: { removedUserIds: string[]; createdAt: Date },
  ) {
    void this.fanout.publishUserEvent(removedUserIds, 'home:destroyed', {
      homeId,
      userId: actorId,
    });
    // Voice teardown is fail-open: the Home is already destroyed, and an SFU
    // outage must never resurrect it or fail the request (spec #57-58).
    try {
      await this.voice.closeVoiceHome(homeId);
    } catch (error) {
      captureException(error, {
        tags: { feature: 'home', operation: 'voice_close' },
      });
      this.logger.warn(
        `home.voice.close failed home=${homeId}: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }

    this.logger.log(`home.destroyed home=${homeId} by=${actorId}`);
    if (createdAt) {
      metrics.distribution('home.lifetime', Date.now() - createdAt.getTime(), {
        unit: 'millisecond',
      });
    }
    return { homeId, removedUserIds };
  }

  /**
   * Best-effort resolve of legacy/typed characterConfig JSON into a validated
   * definition + loadout. Never throws — Home reads must not 500 on corrupt
   * character data; callers fall back to the default character.
   */
  private toResolvedCharacter(
    rawConfig: Record<string, unknown> | null,
  ): { definitionId: string; loadout: Record<string, unknown> } | null {
    if (!rawConfig) {
      return null;
    }
    try {
      const characterId =
        typeof rawConfig.characterId === 'string'
          ? rawConfig.characterId
          : undefined;
      const loadout =
        rawConfig.loadout && typeof rawConfig.loadout === 'object'
          ? (rawConfig.loadout as Record<string, unknown>)
          : rawConfig;
      if (!characterId) {
        return null;
      }
      // Lenient read path (spec §31): unknown cosmetics drop item-by-item
      // while valid items survive. Never throws for bad items.
      const resolved = this.characters.resolveLenient(characterId, loadout);
      return {
        definitionId: resolved.definition.id,
        loadout: resolved.loadout as unknown as Record<string, unknown>,
      };
    } catch {
      return null;
    }
  }
}
