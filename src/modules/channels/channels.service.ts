import { createHash } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Channel,
  ChannelType,
  ChannelVisibility,
  ConnectionStatus,
  MessageStatus,
  Prisma,
  UserStatus,
} from '@prisma/client';
import { profileCardSelect, toProfileCard } from '@app/common/profile-card';
import { validateChatMessageBody } from '@app/common/chat-message';
import { getProfileAgeGroup } from '@app/common/profile-age-group';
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

const DEFAULT_MESSAGE_LIMIT = 50;
export const CITY_CHANNEL_PREFIX = 'city-';
export const AGE_CHANNEL_PREFIX = 'age-group-';
const cityLocationSelect = { country: true, state: true, city: true } as const;
const membershipProfileSelect = { ...cityLocationSelect, dob: true } as const;
type MembershipProfile = Prisma.ProfileGetPayload<{ select: typeof membershipProfileSelect }>;

function membershipChannelType(slug: string) {
  if (slug.startsWith(CITY_CHANNEL_PREFIX)) return ChannelType.region;
  if (slug.startsWith(AGE_CHANNEL_PREFIX)) return ChannelType.age;
  return undefined;
}

export function isMembershipRoom(channel: Pick<Channel, 'type' | 'visibility' | 'slug'>) {
  return channel.visibility === ChannelVisibility.private &&
    channel.type === membershipChannelType(channel.slug);
}

export function isAgeRoom(channel: Pick<Channel, 'type' | 'visibility' | 'slug'>) {
  return channel.type === ChannelType.age && isMembershipRoom(channel);
}

function cityChannelSlug(location: { country: string | null; state: string | null; city: string | null }) {
  if (!location.country?.trim() || !location.city?.trim()) return null;
  const locationKey = [location.country, location.state, location.city].map(
    (part) => (part ?? '').normalize('NFKC').trim().toLowerCase(),
  );
  return CITY_CHANNEL_PREFIX + createHash('sha256').update(JSON.stringify(locationKey)).digest('hex');
}

function ageChannelSlug(group: string) {
  return AGE_CHANNEL_PREFIX + (group === '36+' ? '36-plus' : group);
}

function matchesMembershipRoom(profile: MembershipProfile, slug: string, now: Date) {
  if (slug.startsWith(CITY_CHANNEL_PREFIX)) return cityChannelSlug(profile) === slug;
  const group = profile.dob && getProfileAgeGroup(profile.dob, now);
  return Boolean(group && ageChannelSlug(group) === slug);
}
const TOLI_MEMBER_PAGE_SIZE = 50;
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

type CacheEntry<T> = {
  value: T;
  expiresAt: number;
};

type ChannelMessageWithSender = {
  id: string;
  channelId: string;
  senderId: string;
  body: string;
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

  getMembershipChannel(identifier: string) {
    const type = membershipChannelType(identifier);
    if (!this.isUuid(identifier) && !type) return null;
    return this.prisma.channel.findFirst({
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

  async getMembershipChannelMemberIds(slug: string, userIds: string[]) {
    if (!userIds.length) return new Set<string>();
    const profiles = await this.prisma.profile.findMany({
      where: { userId: { in: userIds }, user: { status: { not: UserStatus.banned } } },
      select: { ...membershipProfileSelect, userId: true },
    });
    const now = new Date();
    return new Set(profiles.filter((profile) => matchesMembershipRoom(profile, slug, now)).map(({ userId }) => userId));
  }

  async hasMembershipChannelAccess(userId: string | undefined, slug: string) {
    return Boolean(userId && (await this.getMembershipChannelMemberIds(slug, [userId])).has(userId));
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
  ): Promise<boolean> {
    if (!channel.toliId) {
      return true;
    }

    if (!userId) {
      return false;
    }

    const profile = await this.prisma.profile.findUnique({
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
    const visibleMembers = {
      toliId: channel.toliId,
      toli: { profiles: { some: { userId } } },
      user: {
        status: { not: UserStatus.banned },
        blocksMade: { none: { blockedUserId: userId } },
        blocksReceived: { none: { blockerId: userId } },
      },
    };
    const [profiles, totalCount, viewerMembership] = await Promise.all([
      this.prisma.profile.findMany({
        where: {
          ...visibleMembers,
          ...cursorFilter,
        },
        orderBy: [{ displayNameNormalized: 'asc' }, { displayName: 'asc' }],
        take: TOLI_MEMBER_PAGE_SIZE + 1,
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
      this.prisma.profile.count({ where: visibleMembers }),
      this.prisma.homeMembership.findUnique({ where: { userId }, select: { userId: true } }),
    ]);
    const page = profiles.slice(0, TOLI_MEMBER_PAGE_SIZE);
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
      channelId: channel.id,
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
    body: string,
    membershipSlug?: string,
  ) {
    const bodyText = validateChatMessageBody(body);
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

    await this.moderation.assertMessageAllowed(bodyText);

    try {
      const createMessage = (db: Prisma.TransactionClient) => db.channelMessage.create({
        data: {
          channelId,
          senderId,
          body: bodyText,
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
      const message = membershipSlug
        ? await this.prisma.$transaction(async (tx) => {
            // Serialize the membership check with concurrent profile updates.
            const [profile] = await tx.$queryRaw<MembershipProfile[]>`
              SELECT "country", "state", "city", "dob" FROM "profiles"
              WHERE "user_id" = ${senderId}::uuid FOR SHARE
            `;
            if (!profile || !matchesMembershipRoom(profile, membershipSlug, new Date())) {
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

  getChatRestrictions(userId: string) {
    // Read both tables in one snapshot so an in-flight unblock cannot appear
    // as neither an active block nor an unblock cutoff.
    return this.prisma.$queryRaw<ChatRestriction[]>`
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
    const excludedSenders: string[] = [];
    const excludedHistory: Prisma.ChannelMessageWhereInput[] = [];
    for (const { otherUserId, unblockedAt } of restrictions) {
      if (unblockedAt) {
        excludedHistory.push({
          senderId: otherUserId,
          createdAt: { lte: unblockedAt },
        });
      } else {
        excludedSenders.push(otherUserId);
      }
    }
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
          status: MessageStatus.active,
          ...(excludedSenders.length && { senderId: { notIn: excludedSenders } }),
          ...(excludedHistory.length && { NOT: excludedHistory }),
          ...(toliId
            ? {
                sender: { profile: { toliId } },
                channel: { toli: { profiles: { some: { userId: viewerId } } } },
              }
            : {}),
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
    return {
      ...message,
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
