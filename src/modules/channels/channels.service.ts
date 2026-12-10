import { setRewardedReaction } from '@app/common/chat-reaction-reward';
import { validateVoiceMessage, VOICE_MESSAGE_BODY } from '@app/common/voice-message';
import { createHash } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Channel,
  ChannelReactionEmoji,
  ChannelType,
  ChannelVisibility,
  ConnectionStatus,
  MessageStatus,
  Prisma,
  UserStatus,
} from '@prisma/client';
import { profileCardSelect, toProfileCard } from '@app/common/profile-card';
import { validateChatMessageBody } from '@app/common/chat-message';
import { getAgeGroupBirthDateRange, getProfileAgeGroup } from '@app/common/profile-age-group';
import { normalizePublicUserId } from '@app/common/public-user-id';
import {
  fetchAvatarVisibility,
  isAvatarVisible,
} from '@app/common/avatar-visibility';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { RedisService } from '@app/core/redis/redis.service';
import { ModerationService } from '@app/modules/moderation/moderation.service';
import { MAX_HOME_MEMBERS } from '@app/modules/home/home.constants';
import { PresenceService } from '@app/realtime/presence/presence.service';
import { FanoutService, type BroadcastActivity } from '@app/realtime/fanout/fanout.service';

import {
  AGE_CHANNEL_PREFIX,
  CITY_CHANNEL_PREFIX,
  ageChannelSlug,
  cityChannelSlug,
  cityLocationSelect,
  isAgeRoom,
  isMembershipRoom,
  matchesMembershipRoom,
  membershipChannelType,
  membershipProfileSelect,
  type MembershipProfile,
} from './channel-membership';

export { AGE_CHANNEL_PREFIX, CITY_CHANNEL_PREFIX, isAgeRoom, isMembershipRoom } from './channel-membership';

const DEFAULT_MESSAGE_LIMIT = 50;
const CHANNEL_MEMBER_PAGE_SIZE = 50;
const TOLI_MEMBER_CURSOR_PREFIX = 'TOLI:';
const MAX_MESSAGE_LIMIT = 100;
const CHANNEL_CACHE_TTL_MS = 30_000;
const MESSAGE_CACHE_TTL_SECONDS = 30;
// Generations long outlive data entries (30s): a reset generation can never
// collide with a live data key because idle channels hold no live keys.
const MESSAGE_CACHE_GENERATION_TTL_SECONDS = 86_400;

const homeMembershipSelect = {
  home: { select: { _count: { select: { memberships: true } } } },
} satisfies Prisma.HomeMembershipSelect;

function homeInviteConnectionSelect(viewerId: string) {
  return {
    connectionsSent: {
      where: { receiverId: viewerId, status: ConnectionStatus.accepted },
      select: { id: true },
      take: 1,
    },
    connectionsGot: {
      where: { requesterId: viewerId, status: ConnectionStatus.accepted },
      select: { id: true },
      take: 1,
    },
  } satisfies Prisma.UserSelect;
}

function acceptsChannelInvites(user: {
  settings: { allowHomeInvites: boolean; homeInvitesConnectionsOnly: boolean } | null;
  connectionsSent: ReadonlyArray<unknown>;
  connectionsGot: ReadonlyArray<unknown>;
}) {
  return user.settings?.allowHomeInvites !== false &&
    (!user.settings?.homeInvitesConnectionsOnly ||
      user.connectionsSent.length > 0 || user.connectionsGot.length > 0);
}

function channelHomeStatus(
  online: boolean,
  homeMemberCount: number | null,
  canInvite: boolean,
  viewerHasHome: boolean,
) {
  let homeAction: 'invite' | 'join' | null = null;
  if (online) {
    if (homeMemberCount === null && canInvite) homeAction = 'invite';
    if (homeMemberCount !== null && homeMemberCount < MAX_HOME_MEMBERS && !viewerHasHome) {
      homeAction = 'join';
    }
  }
  return { online, homeMemberCount, homeAction };
}

function toliMemberCursorFilter(cursor?: string): Prisma.ProfileWhereInput {
  if (cursor === undefined) return {};
  if (typeof cursor !== 'string' || !cursor || cursor.length > 1024) {
    throw new BadRequestException('INVALID_CURSOR');
  }

  // Accept older cursors, which contained only the lowercased name.
  if (!cursor.startsWith(TOLI_MEMBER_CURSOR_PREFIX)) {
    if (cursor.length > 128) throw new BadRequestException('INVALID_CURSOR');
    return { displayNameNormalized: { gt: cursor } };
  }

  let names: unknown;
  try {
    names = JSON.parse(cursor.slice(TOLI_MEMBER_CURSOR_PREFIX.length));
  } catch {
    throw new BadRequestException('INVALID_CURSOR');
  }
  if (
    !Array.isArray(names) ||
    names.length !== 2 ||
    typeof names[0] !== 'string' ||
    typeof names[1] !== 'string'
  ) {
    throw new BadRequestException('INVALID_CURSOR');
  }

  const [displayNameNormalized, displayName] = names;
  return {
    OR: [
      { displayNameNormalized: { gt: displayNameNormalized } },
      { displayNameNormalized, displayName: { gt: displayName } },
    ],
  };
}

function visibleRosterUsers(userId: string): Prisma.UserWhereInput {
  return {
    status: { not: UserStatus.banned },
    blocksMade: { none: { blockedUserId: userId } },
    blocksReceived: { none: { blockerId: userId } },
  };
}

type CacheEntry<T> = {
  value: T;
  expiresAt: number;
};

type ChannelMessageWithSender = {
  id: string;
  channelId: string;
  senderId: string;
  body: string;
  voiceAudio?: string | null;
  status: MessageStatus;
  createdAt: Date;
  deletedAt: Date | null;
  deletedBy: string | null;
  sender: {
    id: string;
    publicUserId?: string;
    profile: {
      username: string;
      displayName: string;
      avatarUrl: string | null;
      profilePictureType: 'provider' | 'toli';
      toliAvatarKey: string | null;
      toli: { id: string; name: string } | null;
    } | null;
  };
};

type PublicChannelMessage = Omit<ChannelMessageWithSender, 'sender'> & {
  sender: {
    id: string;
    publicUserId?: string;
    profile: {
      username: string;
      displayName: string;
      avatarUrl: string | null;
      profileUrl: string;
      profilePicture: {
        type: string;
        avatarUrl: string | null;
        toliAvatarKey: string | null;
      };
      toli: { id: string; name: string } | null;
    } | null;
  };
};

type MessagePageResult = {
  channel: Channel;
  messages: PublicChannelMessage[];
  visibilityKey?: string;
  pageInfo: {
    hasMore: boolean;
    nextCursor: string | null;
  };
};

type ChatRestriction = {
  otherUserId: string;
  unblockedAt: Date | null;
  version: string;
};

function channelMessageVisibility(
  toliId: string | null,
  viewerId: string | undefined,
  restrictions: ChatRestriction[],
): Prisma.ChannelMessageWhereInput {
  const blocked = restrictions.filter(({ unblockedAt }) => !unblockedAt);
  const cutoffs = restrictions.flatMap(({ otherUserId, unblockedAt }) =>
    unblockedAt ? [{ senderId: otherUserId, createdAt: { lte: unblockedAt } }] : [],
  );
  return {
    status: MessageStatus.active,
    ...(blocked.length && { senderId: { notIn: blocked.map(({ otherUserId }) => otherUserId) } }),
    ...(cutoffs.length && { NOT: cutoffs }),
    ...(toliId && {
      sender: { profile: { toliId } },
      channel: { toli: { profiles: { some: { userId: viewerId } } } },
    }),
  };
}

type ChannelReactionCount = { emoji: ChannelReactionEmoji; count: number; reacted: boolean };

// Raw (unmapped) page: this is what Redis holds. Mapping to public profile
// cards happens on every read, never before a write — mapping twice drops
// Toli avatars (the mapped card has no `profilePictureType` scalar, so a
// second pass resolves every sender as provider with a null URL).
type RawMessagePage = {
  channel: Channel;
  messages: ChannelMessageWithSender[];
  pageInfo: MessagePageResult['pageInfo'];
};

type CachedChannel = Omit<Channel, 'createdAt' | 'updatedAt'> & {
  createdAt: string;
  updatedAt: string;
};

type CachedChannelMessage = Omit<
  ChannelMessageWithSender,
  'createdAt' | 'deletedAt'
> & {
  createdAt: string;
  deletedAt: string | null;
};

type CachedMessagePage = {
  channel: CachedChannel;
  messages: CachedChannelMessage[];
  pageInfo: MessagePageResult['pageInfo'];
};

@Injectable()
export class ChannelsService {
  private readonly logger = new Logger(ChannelsService.name);
  private publicChannelsCache?: CacheEntry<Channel[]>;
  private defaultChannelCache?: CacheEntry<Channel | null>;
  private readonly channelCache = new Map<string, CacheEntry<Channel>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly redis: RedisService,
    private readonly moderation: ModerationService,
    private readonly presence: PresenceService,
    @Optional() private readonly fanout?: FanoutService,
  ) {}

  async listPublicChannels() {
    const cached = this.getFresh(this.publicChannelsCache);

    if (cached) {
      return cached;
    }

    const channels = await this.prisma.channel.findMany({
      where: {
        isActive: true,
        visibility: 'public',
        type: { not: ChannelType.toli },
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });

    this.publicChannelsCache = this.entry(channels);
    for (const channel of channels) {
      this.cacheChannel(channel);
    }

    return channels;
  }

  async getDefaultChannel() {
    const cached = this.getFresh(this.defaultChannelCache);

    if (cached !== undefined) {
      return cached;
    }

    const defaultChannel = await this.prisma.channel.findFirst({
      where: {
        isActive: true,
        visibility: 'public',
        isDefault: true,
        type: { not: ChannelType.toli },
      },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });

    if (defaultChannel) {
      this.defaultChannelCache = this.entry(defaultChannel);
      this.cacheChannel(defaultChannel);
      return defaultChannel;
    }

    const firstChannel = await this.prisma.channel.findFirst({
      where: {
        isActive: true,
        visibility: 'public',
        type: { not: ChannelType.toli },
      },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });

    this.defaultChannelCache = this.entry(firstChannel);
    if (firstChannel) {
      this.cacheChannel(firstChannel);
    }

    return firstChannel;
  }

  async getBySlug(slug: string) {
    const cached = this.getFresh(this.channelCache.get(this.slugKey(slug)));

    if (cached) {
      return cached;
    }

    const channel = await this.prisma.channel.findFirst({
      where: {
        slug,
        isActive: true,
        visibility: 'public',
        type: { not: ChannelType.toli },
      },
    });

    if (!channel) {
      this.logger.warn(`Channel not found for slug ${slug}`);
      throw new NotFoundException('CHANNEL_NOT_FOUND');
    }

    this.cacheChannel(channel);
    return channel;
  }

  async getBySlugOrId(slugOrId: string) {
    const cacheKey = this.isUuid(slugOrId)
      ? this.idKey(slugOrId)
      : this.slugKey(slugOrId);
    const cached = this.getFresh(this.channelCache.get(cacheKey));

    if (cached) {
      return cached;
    }

    const channel = await this.prisma.channel.findFirst({
      where: {
        isActive: true,
        visibility: 'public',
        type: { not: ChannelType.toli },
        ...(this.isUuid(slugOrId) ? { id: slugOrId } : { slug: slugOrId }),
      },
    });

    if (!channel) {
      this.logger.warn(`Channel not found for slug or id ${slugOrId}`);
      throw new NotFoundException('CHANNEL_NOT_FOUND');
    }

    this.cacheChannel(channel);
    return channel;
  }

  invalidatePublicChannelCache() {
    this.publicChannelsCache = undefined;
    this.defaultChannelCache = undefined;
    this.channelCache.clear();
  }

  // Toli rooms are never served through the public paths above. They resolve
  // here, deliberately uncached: membership is per-user and must be checked
  // on every join/send so a Toli change takes effect immediately.
  async getToliChannelByToliId(toliId: string) {
    return this.prisma.channel.findFirst({
      where: { toliId, isActive: true },
      include: { toli: { select: { id: true, name: true } } },
    });
  }

  async getToliChannelById(id: string) {
    if (!this.isUuid(id)) {
      return null;
    }

    return this.prisma.channel.findFirst({
      where: { id, isActive: true, toliId: { not: null } },
    });
  }

  async getMyToliChannel(userId: string) {
    const profile = await this.prisma.profile.findUnique({
      where: { userId },
      select: { toliId: true },
    });

    if (!profile?.toliId) {
      throw new ForbiddenException('TOLI_REQUIRED');
    }

    const channel = await this.getToliChannelByToliId(profile.toliId);

    if (!channel) {
      this.logger.error(`Toli channel missing for Toli ${profile.toliId}`);
      throw new NotFoundException('TOLI_CHANNEL_NOT_FOUND');
    }

    return channel;
  }

  async getMyCityChannel(userId: string) {
    const profile = await this.prisma.profile.findUnique({
      where: { userId },
      select: cityLocationSelect,
    });
    const slug = profile && cityChannelSlug(profile);
    if (!slug || !profile?.city) return null;

    return this.getOrCreateMembershipRoom(slug, profile.city.trim(), ChannelType.region);
  }

  async getMyAgeChannel(userId: string) {
    const profile = await this.prisma.profile.findUnique({
      where: { userId },
      select: { dob: true },
    });
    const group = profile?.dob && getProfileAgeGroup(profile.dob);
    if (!group) return null;

    return this.getOrCreateMembershipRoom(ageChannelSlug(group), `Ages ${group}`, ChannelType.age);
  }

  private async getOrCreateMembershipRoom(slug: string, name: string, type: ChannelType) {
    const channel = await this.prisma.channel.upsert({
      where: { slug },
      update: { slug },
      create: { slug, name, type, visibility: 'private' },
    });
    return channel.isActive && isMembershipRoom(channel)
      ? channel
      : null;
  }

  getMembershipChannel(identifier: string, db: Prisma.TransactionClient = this.prisma) {
    const type = membershipChannelType(identifier);
    if (!this.isUuid(identifier) && !type) return null;
    return db.channel.findFirst({
      where: {
        ...(this.isUuid(identifier)
          ? {
              id: identifier,
              OR: [
                { type: ChannelType.region, slug: { startsWith: CITY_CHANNEL_PREFIX } },
                { type: ChannelType.age, slug: { startsWith: AGE_CHANNEL_PREFIX } },
              ],
            }
          : { slug: identifier, type }),
        visibility: 'private',
        isActive: true,
      },
    });
  }

  async getToliChannelMemberIds(toliId: string, userIds: string[]) {
    if (!userIds.length) return new Set<string>();
    const profiles = await this.prisma.profile.findMany({
      where: { toliId, userId: { in: userIds }, user: { status: { not: UserStatus.banned } } },
      select: { userId: true },
    });
    return new Set(profiles.map(({ userId }) => userId));
  }

  async getMembershipChannelMemberIds(slug: string, userIds: string[], db: Prisma.TransactionClient = this.prisma) {
    if (!userIds.length) return new Set<string>();
    const profiles = await db.profile.findMany({
      where: { userId: { in: userIds }, user: { status: { not: UserStatus.banned } } },
      select: { ...membershipProfileSelect, userId: true },
    });
    const now = new Date();
    return new Set(profiles.filter((profile) => matchesMembershipRoom(profile, slug, now)).map(({ userId }) => userId));
  }

  async hasMembershipChannelAccess(userId: string | undefined, slug: string, db: Prisma.TransactionClient = this.prisma) {
    return Boolean(userId && (await this.getMembershipChannelMemberIds(slug, [userId], db)).has(userId));
  }

  async broadcastMembershipChange(userId: string, group: 'toli' | 'city' | 'age') {
    if (!this.fanout) return;
    const channel = await (group === 'toli' ? this.getMyToliChannel(userId)
      : group === 'city' ? this.getMyCityChannel(userId) : this.getMyAgeChannel(userId));
    if (channel) await this.broadcastSharedRoomJoin(channel, userId, true);
  }

  async broadcastSharedRoomJoin(channel: Channel, userId: string, membership = false) {
    if (!this.fanout || (!channel.toliId && !isMembershipRoom(channel))) return;
    const key = `broadcast:join:${channel.id}:${userId}`;
    if (!await this.redis.connection.set(`${key}:${membership ? 'membership' : 'room'}`, '1', 'EX', 30, 'NX')) return;
    const audience = await this.broadcastJoinAudience(channel, userId);
    if (!audience) return;
    const activity: BroadcastActivity = {
      id: `${key}:${Date.now()}:${membership ? 'membership' : 'room'}`,
      kind: channel.toliId ? 'toli_join' : isAgeRoom(channel) ? 'age_join' : 'city_join',
      actor: audience.actor,
      target: channel.slug,
      ...(membership && { membership: true }),
    };
    for (let offset = 0; offset < audience.userIds.length; offset += 500) {
      await this.fanout.publishUserEvent(audience.userIds.slice(offset, offset + 500), 'broadcast:activity', { activity });
    }
  }

  private async broadcastJoinAudience(channel: Channel, userId: string) {
    const cityRoom = !channel.toliId && !isAgeRoom(channel);
    const actor = await this.prisma.profile.findFirst({
      where: {
        userId,
        ...(cityRoom && { user: { settings: { profileVisibility: { path: ['city'], equals: true } } } }),
      },
      select: { displayName: true, toliId: true, ...membershipProfileSelect },
    });
    if (!actor) return null;
    if (channel.toliId ? actor.toliId !== channel.toliId : !matchesMembershipRoom(actor, channel.slug, new Date())) {
      return null;
    }

    const where: Prisma.ProfileWhereInput = {
      userId: { not: userId },
      user: { ...visibleRosterUsers(userId), status: UserStatus.active },
    };
    if (channel.toliId) {
      where.toliId = channel.toliId;
    } else if (isAgeRoom(channel)) {
      const group = channel.slug.slice(AGE_CHANNEL_PREFIX.length);
      const range = getAgeGroupBirthDateRange(group === '36-plus' ? '36+' : group, new Date());
      if (!range) return null;
      where.dob = range;
    } else {
      where.city = { not: null };
      where.country = { not: null };
    }

    const profiles = await this.prisma.profile.findMany({ where, select: { userId: true, ...cityLocationSelect } });
    return {
      actor: actor.displayName,
      userIds: profiles.filter((profile) => !cityRoom || cityChannelSlug(profile) === channel.slug)
        .map((profile) => profile.userId),
    };
  }

  async getMentionRecipients(channel: Channel, senderId: string, body: string) {
    const mentions = [...new Set(
      Array.from(body.matchAll(/@([A-Za-z]{2}-[A-Za-z0-9]{8})\b/g), ([, value]) => normalizePublicUserId(value))
        .filter((id): id is string => id !== null),
    )].slice(0, 10);
    if (!mentions.length) return [];
    const users = await this.prisma.user.findMany({
      where: {
        publicUserId: { in: mentions }, id: { not: senderId }, status: UserStatus.active,
        blocksMade: { none: { blockedUserId: senderId } },
        blocksReceived: { none: { blockerId: senderId } },
        ...(channel.toliId && { profile: { toliId: channel.toliId } }),
      },
      select: { id: true },
    });
    const userIds = users.map(({ id }) => id);
    return isMembershipRoom(channel)
      ? [...await this.getMembershipChannelMemberIds(channel.slug, userIds)]
      : userIds;
  }

  async hasToliChannelAccess(
    userId: string | undefined,
    channel: { toliId: string | null },
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<boolean> {
    if (!channel.toliId) {
      return true;
    }

    if (!userId) {
      return false;
    }

    const profile = await db.profile.findUnique({
      where: { userId },
      select: { toliId: true },
    });

    return profile?.toliId === channel.toliId;
  }

  async getMyToliMembers(userId: string, channelId?: string, cursor?: string) {
    const cursorFilter = toliMemberCursorFilter(cursor);

    const channel = await this.getMyToliChannel(userId);
    if (channel.id !== channelId) {
      throw new ForbiddenException('TOLI_CHANNEL_ACCESS_DENIED');
    }
    const data = await this.readChannelRoster(this.prisma, userId, {
      toliId: channel.toliId,
      toli: { profiles: { some: { userId } } },
      user: visibleRosterUsers(userId),
    }, cursorFilter);
    return this.formatChannelRoster(userId, channel.id, data);
  }

  async getMembershipChannelRoster(userId: string, channelId: string, cursor?: string) {
    const cursorFilter = toliMemberCursorFilter(cursor);
    const { channel, data } = await this.prisma.$transaction(async (db) => {
      const channel = await this.getMembershipChannel(channelId, db);
      if (!channel || !await this.hasMembershipChannelAccess(userId, channel.slug, db)) {
        throw new NotFoundException('CHANNEL_NOT_FOUND');
      }
      const visibleMembers = await this.membershipRosterFilter(db, userId, channel);
      const data = await this.readChannelRoster(db, userId, visibleMembers, cursorFilter);
      return { channel, data };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

    const roster = await this.formatChannelRoster(userId, channel.id, data);
    if (!await this.hasMembershipChannelAccess(userId, channel.slug)) {
      throw new NotFoundException('CHANNEL_NOT_FOUND');
    }
    return roster;
  }

  private async membershipRosterFilter(db: Prisma.TransactionClient, userId: string, channel: Channel) {
    const visibleMembers: Prisma.ProfileWhereInput = {
      user: { ...visibleRosterUsers(userId), status: { in: [UserStatus.active, UserStatus.muted] } },
    };
    if (isAgeRoom(channel)) {
      const group = channel.slug.slice(AGE_CHANNEL_PREFIX.length);
      const range = getAgeGroupBirthDateRange(group === '36-plus' ? '36+' : group, new Date());
      if (!range) throw new NotFoundException('CHANNEL_NOT_FOUND');
      visibleMembers.dob = range;
    } else {
      const citySharing: Prisma.ProfileWhereInput = {
        OR: [
          { userId },
          { user: { settings: { profileVisibility: { path: ['city'], equals: true } } } },
        ],
      };
      const profiles = await db.profile.findMany({
        where: { ...visibleMembers, ...citySharing, city: { not: null }, country: { not: null } },
        select: { ...cityLocationSelect, userId: true },
      });
      // Use the same Unicode normalization and country/state boundaries as chat access.
      visibleMembers.userId = { in: profiles.filter((profile) => cityChannelSlug(profile) === channel.slug).map((profile) => profile.userId) };
      visibleMembers.AND = [citySharing];
    }

    return visibleMembers;
  }

  private async readChannelRoster(
    db: Prisma.TransactionClient,
    userId: string,
    visibleMembers: Prisma.ProfileWhereInput,
    cursorFilter: Prisma.ProfileWhereInput,
  ) {
    const [profiles, totalCount, viewerMembership] = await Promise.all([
      db.profile.findMany({
        where: {
          ...visibleMembers,
          ...cursorFilter,
        },
        orderBy: [{ displayNameNormalized: 'asc' }, { displayName: 'asc' }],
        take: CHANNEL_MEMBER_PAGE_SIZE + 1,
        select: {
          ...profileCardSelect,
          userId: true,
          displayNameNormalized: true,
          user: {
            select: {
              publicUserId: true,
              status: true,
              settings: { select: { profileVisibility: true, hideHomeOnline: true, allowHomeInvites: true, homeInvitesConnectionsOnly: true } },
              ...homeInviteConnectionSelect(userId),
              homeMembership: { select: homeMembershipSelect },
            },
          },
        },
      }),
      db.profile.count({ where: visibleMembers }),
      db.homeMembership.findUnique({ where: { userId }, select: { userId: true } }),
    ]);
    return { profiles, totalCount, viewerMembership };
  }

  private async formatChannelRoster(
    userId: string,
    channelId: string,
    { profiles, totalCount, viewerMembership }: Awaited<ReturnType<ChannelsService['readChannelRoster']>>,
  ) {
    const page = profiles.slice(0, CHANNEL_MEMBER_PAGE_SIZE);
    const last = page.at(-1);
    const members = await Promise.all(
      page.map(async (profile) => {
        const isSelf = profile.userId === userId;
        const canShowPresence =
          profile.user.status === UserStatus.active &&
          (isSelf || !profile.user.settings?.hideHomeOnline);
        const online =
          canShowPresence &&
          (await this.presence.isUserOnline(profile.userId).catch(() => false));
        return {
          id: profile.user.publicUserId,
          publicUserId: profile.user.publicUserId,
          ...toProfileCard(
            profile,
            isSelf || isAvatarVisible(profile.user.settings?.profileVisibility),
          ),
          isSelf,
          ...channelHomeStatus(
            online,
            canShowPresence ? profile.user.homeMembership?.home._count.memberships ?? null : null,
            !isSelf && acceptsChannelInvites(profile.user),
            Boolean(viewerMembership),
          ),
        };
      }),
    );
    return {
      channelId,
      totalCount,
      members,
      nextCursor:
        last && profiles.length > page.length
          ? TOLI_MEMBER_CURSOR_PREFIX +
            JSON.stringify([last.displayNameNormalized, last.displayName])
          : null,
    };
  }

  async warmDefaultMessageCache() {
    const channels = await this.listPublicChannels();
    const defaultChannel =
      channels.find((channel) => channel.isDefault) ?? channels[0];

    if (!defaultChannel) {
      return;
    }

    this.defaultChannelCache = this.entry(defaultChannel);
    // getMessages warms the raw message cache itself on a miss; writing the
    // mapped result here would reintroduce double-mapping corruption.
    await this.getMessages(
      defaultChannel.slug,
      undefined,
      String(DEFAULT_MESSAGE_LIMIT),
    );
  }

  async createMessage(channelId: string, senderId: string, body: string) {
    const channel = await this.prisma.channel.findFirst({
      where: {
        id: channelId,
        isActive: true,
        visibility: 'public',
        type: { not: ChannelType.toli },
      },
    });

    if (!channel) {
      this.logger.warn(`Channel not found for id ${channelId}`);
      throw new NotFoundException('CHANNEL_NOT_FOUND');
    }

    return this.persistChannelMessage(channel.id, senderId, body);
  }

  async persistChannelMessage(
    channelId: string,
    senderId: string,
    body: string | undefined,
    membershipSlug?: string,
    voiceInput?: unknown,
    toliId?: string | null,
  ) {
    const voiceAudio = voiceInput === undefined ? undefined : validateVoiceMessage(body, voiceInput);
    const bodyText = voiceAudio ? VOICE_MESSAGE_BODY : validateChatMessageBody(body);
    // Fresh status on every send: socket identity is captured at connect
    // time, so a ban/mute issued afterwards must still take effect here.
    const sender = await this.prisma.user.findUnique({
      where: { id: senderId },
      select: { id: true, status: true },
    });

    if (!sender || sender.status === UserStatus.banned) {
      throw new ForbiddenException('USER_BANNED');
    }

    if (sender.status === UserStatus.muted) {
      throw new ForbiddenException('USER_MUTED');
    }

    const moderatedBody = voiceAudio ? bodyText : await this.moderation.moderateChatText(bodyText);

    try {
      const createMessage = (db: Prisma.TransactionClient) => db.channelMessage.create({
        data: {
          channelId,
          senderId,
          body: moderatedBody,
          ...(voiceAudio && { voiceAudio }),
        },
        include: {
          sender: {
            select: {
              id: true,
              publicUserId: true,
              profile: {
                select: {
                  ...profileCardSelect,
                },
              },
            },
          },
        },
      });
      const message = membershipSlug || toliId
        ? await this.prisma.$transaction(async (tx) => {
            // Serialize the membership check with concurrent profile updates.
            const [profile] = await tx.$queryRaw<Array<MembershipProfile & { toliId: string | null }>>`
              SELECT "country", "state", "city", "dob", "toli_id" AS "toliId"
              FROM "profiles" WHERE "user_id" = ${senderId}::uuid FOR SHARE
            `;
            if (toliId && profile?.toliId !== toliId) {
              throw new ForbiddenException('TOLI_FORBIDDEN');
            }
            if (membershipSlug && (!profile || !matchesMembershipRoom(profile, membershipSlug, new Date()))) {
              throw new ForbiddenException('CHANNEL_MEMBERSHIP_REQUIRED');
            }
            return createMessage(tx);
          })
        : await createMessage(this.prisma);

      // Broadcast payload: the author's own setting applies to every
      // viewer (including the author).
      const avatars = await fetchAvatarVisibility(this.prisma, [senderId]);
      const result = this.mapMessageWithProfileUrl(message, avatars);
      // Await invalidation so an immediate GET after a send cannot hit the
      // stale Redis first-page (30s TTL) and miss the new message.
      if (!membershipSlug) await this.invalidateChannelMessageCache(channelId);
      return result;
    } catch (error) {
      this.logger.error(
        `Failed to create message in channel ${channelId}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    }
  }

  async getMessages(
    slug: string,
    cursor?: string,
    limitValue?: string,
    viewerId?: string,
  ): Promise<MessagePageResult> {
    const channel = membershipChannelType(slug)
      ? await this.getMembershipChannel(slug)
      : await this.getBySlug(slug);
    if (!channel) throw new NotFoundException('CHANNEL_NOT_FOUND');
    return this.getMessagesForChannel(channel, cursor, limitValue, viewerId);
  }

  async getToliMessages(
    userId: string,
    cursor?: string,
    limitValue?: string,
    channelId?: string,
  ): Promise<MessagePageResult> {
    const channel = await this.getMyToliChannel(userId);
    if (channelId !== undefined && channelId !== channel.id) {
      throw new ForbiddenException('TOLI_CHANNEL_ACCESS_DENIED');
    }
    return this.getMessagesForChannel(channel, cursor, limitValue, userId);
  }

  getChatRestrictions(userId: string, db: Prisma.TransactionClient = this.prisma) {
    // Read both tables in one snapshot so an in-flight unblock cannot appear
    // as neither an active block nor an unblock cutoff.
    return db.$queryRaw<ChatRestriction[]>`
      SELECT CASE WHEN "blocker_id" = ${userId}::uuid THEN "blocked_user_id"
        ELSE "blocker_id" END AS "otherUserId",
        NULL::timestamptz AS "unblockedAt", "id" AS "version"
      FROM "blocks"
      WHERE "blocker_id" = ${userId}::uuid OR "blocked_user_id" = ${userId}::uuid
      UNION ALL
      SELECT CASE WHEN "user_low_id" = ${userId}::uuid THEN "user_high_id"
        ELSE "user_low_id" END AS "otherUserId",
        "unblocked_at" AS "unblockedAt", "visibility_version" AS "version"
      FROM "channel_message_cutoffs"
      WHERE "user_low_id" = ${userId}::uuid OR "user_high_id" = ${userId}::uuid
      ORDER BY "version"
    `;
  }

  async getMessageReactions(channelId: string, messageIds: string[], viewerId?: string) {
    return this.prisma.$transaction(async (db) => {
      const channel = await this.getReactionChannel(db, channelId, viewerId);
      const restrictions = viewerId ? await this.getChatRestrictions(viewerId, db) : [];
      const where: Prisma.ChannelMessageReactionWhereInput = {
        messageId: { in: messageIds },
        message: { channelId, ...channelMessageVisibility(channel.toliId, viewerId, restrictions) },
        user: { status: { notIn: [UserStatus.banned, UserStatus.deleted] } },
        NOT: restrictions.map(({ otherUserId, unblockedAt }) => ({
          userId: otherUserId,
          ...(unblockedAt && { createdAt: { lte: unblockedAt } }),
        })),
      };
      const counts = await db.channelMessageReaction.groupBy({
        by: ['messageId', 'emoji'],
        where,
        _count: { _all: true },
      });
      const own = viewerId ? await db.channelMessageReaction.findMany({
        where: { ...where, userId: viewerId },
        select: { messageId: true, emoji: true },
      }) : [];
      const reacted = new Set(own.map(({ messageId, emoji }) => `${messageId}:${emoji}`));
      const summaries: Record<string, ChannelReactionCount[]> = {};
      for (const { messageId, emoji, _count } of counts) {
        (summaries[messageId] ??= []).push({
          emoji,
          count: _count._all,
          reacted: reacted.has(`${messageId}:${emoji}`),
        });
      }
      return summaries;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async setMessageReaction(
    channelId: string,
    messageId: string,
    userId: string,
    emoji: ChannelReactionEmoji,
    reacted: boolean,
  ) {
    return this.prisma.$transaction(async (db) => {
      const user = await db.user.findUnique({ where: { id: userId }, select: { status: true } });
      if (user?.status !== UserStatus.active) {
        throw new ForbiddenException(user?.status === UserStatus.muted ? 'USER_MUTED' : 'USER_BANNED');
      }
      const channel = await this.getReactionChannel(db, channelId, userId);
      const restrictions = await this.getChatRestrictions(userId, db);
      const message = await db.channelMessage.findFirst({
        where: { id: messageId, channelId, ...channelMessageVisibility(channel.toliId, userId, restrictions) },
        select: { id: true, senderId: true },
      });
      if (!message) throw new NotFoundException('MESSAGE_NOT_FOUND');

      const reaction = { messageId, userId, emoji };
      const { count } = reacted
        ? await db.channelMessageReaction.createMany({ data: reaction, skipDuplicates: true })
        : await db.channelMessageReaction.deleteMany({ where: reaction });
      if (reacted && count && emoji === ChannelReactionEmoji.blob_thumbs_up && userId !== message.senderId) {
        await setRewardedReaction(db, 'channel', messageId, userId, message.senderId, true);
      }
      return count > 0;
    });
  }

  async getVisibleGiftMessage(db: Prisma.TransactionClient, messageId: string, viewerId: string) {
    const target = await db.channelMessage.findUnique({
      where: { id: messageId },
      select: { channelId: true },
    });
    if (!target) throw new NotFoundException('MESSAGE_NOT_FOUND');
    const channel = await this.getReactionChannel(db, target.channelId, viewerId);
    const restrictions = await this.getChatRestrictions(viewerId, db);
    const message = await db.channelMessage.findFirst({
      where: {
        id: messageId,
        channelId: channel.id,
        ...channelMessageVisibility(channel.toliId, viewerId, restrictions),
      },
      select: { senderId: true },
    });
    if (!message || (isMembershipRoom(channel) &&
      !await this.hasMembershipChannelAccess(message.senderId, channel.slug, db))) {
      throw new NotFoundException('MESSAGE_NOT_FOUND');
    }
    return message;
  }

  private async getReactionChannel(db: Prisma.TransactionClient, channelId: string, viewerId?: string) {
    const channel = await db.channel.findFirst({ where: { id: channelId, isActive: true } });
    const allowed = channel && (isMembershipRoom(channel)
      ? await this.hasMembershipChannelAccess(viewerId, channel.slug, db)
      : channel.toliId
        ? await this.hasToliChannelAccess(viewerId, channel, db)
        : channel.visibility === ChannelVisibility.public && channel.type !== ChannelType.toli);
    if (!channel || !allowed) throw new NotFoundException('CHANNEL_NOT_FOUND');
    return channel;
  }

  async getMessageSenderPresence(viewerId: string, messageId: string) {
    const unavailable = channelHomeStatus(false, null, false, false);
    const message = await this.prisma.channelMessage.findFirst({
      where: {
        id: messageId,
        status: MessageStatus.active,
        senderId: { not: viewerId },
        sender: {
          status: UserStatus.active,
          OR: [{ settings: null }, { settings: { hideHomeOnline: false } }],
        },
        channel: {
          isActive: true,
          OR: [
            { type: { not: ChannelType.toli }, visibility: ChannelVisibility.public },
            { type: ChannelType.toli, toli: { profiles: { some: { userId: viewerId } } } },
          ],
        },
      },
      select: {
        senderId: true,
        createdAt: true,
        channel: { select: { toliId: true } },
        sender: {
          select: {
            profile: { select: { toliId: true } },
            settings: { select: { allowHomeInvites: true, homeInvitesConnectionsOnly: true } },
            ...homeInviteConnectionSelect(viewerId),
            homeMembership: { select: homeMembershipSelect },
          },
        },
      },
    });
    if (!message) return unavailable;

    const { toliId } = message.channel;
    if (toliId && toliId !== message.sender.profile?.toliId) {
      return unavailable;
    }

    const restrictions = await this.getChatRestrictions(viewerId);
    if (
      restrictions.some(({ otherUserId, unblockedAt }) =>
        otherUserId === message.senderId && (!unblockedAt || message.createdAt <= unblockedAt),
      )
    ) {
      return unavailable;
    }
    const homeMemberCount = message.sender.homeMembership?.home._count.memberships ?? null;
    const [online, viewerMembership] = await Promise.all([
      this.presence.isUserOnline(message.senderId).catch(() => false),
      homeMemberCount === null
        ? null
        : this.prisma.homeMembership.findUnique({ where: { userId: viewerId }, select: { userId: true } }),
    ]);
    return channelHomeStatus(online, homeMemberCount, acceptsChannelInvites(message.sender), Boolean(viewerMembership));
  }

  private async getMessagesForChannel(
    channel: Channel,
    cursor?: string,
    limitValue?: string,
    viewerId?: string,
  ): Promise<MessagePageResult> {
    const limit = this.parseLimit(limitValue);
    const toliId = channel.toliId;
    const membershipRoom = isMembershipRoom(channel);
    if (membershipRoom && !await this.hasMembershipChannelAccess(viewerId, channel.slug)) {
      throw new NotFoundException('CHANNEL_NOT_FOUND');
    }
    const restrictions = viewerId ? await this.getChatRestrictions(viewerId) : [];
    const cacheable = !cursor && !toliId && !membershipRoom && restrictions.length === 0;

    const cached = cacheable
      ? await this.readMessageCache(channel.id, limit)
      : undefined;

    let ordered: ChannelMessageWithSender[];
    let pageInfo: MessagePageResult['pageInfo'];

    if (cached) {
      ordered = cached.messages;
      pageInfo = cached.pageInfo;
    } else {
      // Capture the generation BEFORE the DB read: if an invalidation bumps
      // it mid-flight, our write lands on the abandoned generation and can
      // never poison fresh readers (the A-miss/B-write/A-write race).
      const generation = cacheable
        ? await this.messageCacheGeneration(channel.id)
        : null;
      const messages = await this.prisma.channelMessage.findMany({
        where: {
          channelId: channel.id,
          ...channelMessageVisibility(toliId, viewerId, restrictions),
          ...(cursor
            ? {
                createdAt: {
                  lt: this.parseCursor(cursor),
                },
              }
            : {}),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        include: {
          sender: {
            select: {
              id: true,
              publicUserId: true,
              profile: {
                select: {
                  ...profileCardSelect,
                },
              },
            },
          },
        },
      });

      const hasMore = messages.length > limit;
      const page = hasMore ? messages.slice(0, limit) : messages;
      const nextCursor = hasMore
        ? page[page.length - 1]?.createdAt.toISOString()
        : null;

      pageInfo = {
        hasMore,
        nextCursor,
      };
      // Chronological for clients; kept raw here so the cache stores rows.
      ordered = page.reverse();

      if (cacheable && generation !== null) {
        void this.writeMessageCache(channel.id, limit, generation, {
          channel,
          messages: ordered,
          pageInfo,
        });
      }
    }

    // Public reads are guest-accessible (no viewer): every sender's own
    // avatar setting applies.
    const avatars = await fetchAvatarVisibility(
      this.prisma,
      ordered.map((msg) => msg.sender.id),
    );
    if (membershipRoom && !await this.hasMembershipChannelAccess(viewerId, channel.slug)) {
      throw new NotFoundException('CHANNEL_NOT_FOUND');
    }

    return {
      channel,
      messages: ordered.map((msg) =>
        this.mapMessageWithProfileUrl(msg, avatars),
      ),
      // Lets clients discard loaded pages without disclosing who blocked them.
      ...(restrictions.length && {
        visibilityKey: createHash('sha256')
          .update(restrictions.map(({ version }) => version).join(','))
          .digest('hex'),
      }),
      pageInfo,
    };
  }

  private parseLimit(value?: string) {
    const limit = Number(value ?? DEFAULT_MESSAGE_LIMIT);

    if (!Number.isInteger(limit) || limit < 1) {
      throw new BadRequestException('INVALID_LIMIT');
    }

    return Math.min(limit, MAX_MESSAGE_LIMIT);
  }

  private parseCursor(cursor: string) {
    const date = new Date(cursor);

    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('INVALID_CURSOR');
    }

    return date;
  }

  private isUuid(value: string): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    );
  }

  private cacheChannel(channel: Channel) {
    const entry = this.entry(channel);
    this.channelCache.set(this.idKey(channel.id), entry);
    this.channelCache.set(this.slugKey(channel.slug), entry);
  }

  private idKey(id: string) {
    return `id:${id}`;
  }

  private slugKey(slug: string) {
    return `slug:${slug}`;
  }

  private entry<T>(value: T): CacheEntry<T> {
    return {
      value,
      expiresAt: Date.now() + CHANNEL_CACHE_TTL_MS,
    };
  }

  private getFresh<T>(entry?: CacheEntry<T>): T | undefined {
    if (!entry || entry.expiresAt <= Date.now()) {
      return undefined;
    }

    return entry.value;
  }

  private mapMessageWithProfileUrl(
    message: ChannelMessageWithSender,
    avatarVisibility?: Map<string, boolean>,
  ): PublicChannelMessage {
    const frontendBaseUrl =
      this.config.get<string>('app.frontendBaseUrl') ?? '';
    const card = toProfileCard(
      message.sender.profile,
      avatarVisibility?.get(message.sender.id) ?? true,
    );
    const { voiceAudio, ...fields } = message;
    return {
      ...fields,
      ...(voiceAudio && message.status === MessageStatus.active && { voiceAudio }),
      sender: {
        ...message.sender,
        profile: message.sender.profile
          ? {
              ...card,
              profileUrl: `${frontendBaseUrl}/profiles/${message.sender.profile.username}`,
            }
          : null,
      },
    };
  }

  private messageCacheGenerationKey(channelId: string) {
    return `cache:channels:${channelId}:messages:gen`;
  }

  private messageCacheKey(
    channelId: string,
    limit: number,
    generation: string,
  ) {
    // v3: generation-scoped. v1/v2 entries are orphaned and expire naturally.
    return `cache:channels:${channelId}:messages:latest:v3:g${generation}:${limit}`;
  }

  private async messageCacheGeneration(channelId: string): Promise<string> {
    try {
      return (
        (await this.redis.connection.get(
          this.messageCacheGenerationKey(channelId),
        )) ?? '0'
      );
    } catch {
      return '0';
    }
  }

  private async readMessageCache(
    channelId: string,
    limit: number,
  ): Promise<RawMessagePage | null> {
    try {
      const generation = await this.messageCacheGeneration(channelId);
      const raw = await this.redis.connection.get(
        this.messageCacheKey(channelId, limit, generation),
      );

      if (!raw) {
        return null;
      }

      const cached = JSON.parse(raw) as CachedMessagePage;

      return {
        channel: {
          ...cached.channel,
          createdAt: new Date(cached.channel.createdAt),
          updatedAt: new Date(cached.channel.updatedAt),
        },
        messages: cached.messages.map((message) => ({
          ...message,
          createdAt: new Date(message.createdAt),
          deletedAt: message.deletedAt ? new Date(message.deletedAt) : null,
        })),
        pageInfo: cached.pageInfo,
      };
    } catch (error) {
      this.logger.debug(
        `Message cache read failed for channel ${channelId}: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
      return null;
    }
  }

  private async writeMessageCache(
    channelId: string,
    limit: number,
    generation: string,
    page: RawMessagePage,
  ) {
    try {
      await this.redis.connection.set(
        this.messageCacheKey(channelId, limit, generation),
        JSON.stringify(page),
        'EX',
        MESSAGE_CACHE_TTL_SECONDS,
      );
    } catch (error) {
      this.logger.debug(
        `Message cache write failed for channel ${channelId}: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }
  }

  // Bumping the generation retires every cached first-page at once (old
  // generations orphan-expire via TTL). Atomic across API instances, and
  // cheaper than deleting one key per supported limit.
  async invalidateChannelMessageCache(channelId: string) {
    try {
      await this.redis.connection.incr(
        this.messageCacheGenerationKey(channelId),
      );
      await this.redis.connection.expire(
        this.messageCacheGenerationKey(channelId),
        MESSAGE_CACHE_GENERATION_TTL_SECONDS,
      );
    } catch (error) {
      this.logger.debug(
        `Message cache invalidation failed for channel ${channelId}: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }
  }
}
