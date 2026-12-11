import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { getProfileAgeGroup } from '@app/common/profile-age-group';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { PROFILE_VISIT_RETENTION_MS } from '@app/common/profile-visit-retention';
import { applyPublicProfileDetails } from '@app/common/public-profile-details';
import { isAvatarVisible } from '@app/common/avatar-visibility';
import { profileCardSelect, toProfileCard } from '@app/common/profile-card';
import { FanoutService } from '@app/realtime/fanout/fanout.service';
import { ThoughtsService } from '@app/modules/thoughts/thoughts.service';
import { isToliAvatarKeyForToli } from '@app/modules/toli/toli-avatars';
import { ToliService } from '@app/modules/toli/toli.service';
import { ChannelsService } from '@app/modules/channels/channels.service';
import { cityChannelSlug } from '@app/modules/channels/channel-membership';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { UpdateProfilePictureDto } from './dto/update-profile-picture.dto';

const profilePictureSelect = {
  profilePictureType: true,
  toliAvatarKey: true,
  avatarUrl: true,
  toli: { select: { id: true, name: true } },
};

const PROFILE_COMPLETION_COINS = 50;
const PROFILE_CHANGE_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000;

function assertProfileChangeAllowed(
  code: 'DISPLAY_NAME_COOLDOWN' | 'TOLI_CHANGE_COOLDOWN',
  lastChange: Date | null | undefined,
  now: Date,
): void {
  const retryAt = lastChange
    ? new Date(lastChange.getTime() + PROFILE_CHANGE_COOLDOWN_MS)
    : null;
  if (retryAt && retryAt > now) {
    throw new HttpException(
      { message: code, retryAt: retryAt.toISOString() },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

type ProfilePictureSource = {
  profilePictureType: 'provider' | 'toli';
  toliAvatarKey: string | null;
  avatarUrl: string | null;
  toli?: { id: string; name: string } | null;
};

@Injectable()
export class ProfilesService {
  async getMessageLikes(viewerId: string, publicUserId?: string) {
    const target = await this.prisma.user.findUnique({
      where: publicUserId ? { publicUserId: publicUserId.toUpperCase() } : { id: viewerId },
      select: {
        id: true, status: true,
        settings: { select: { profileVisibility: true } },
        blocksMade: { where: { blockedUserId: viewerId }, select: { id: true }, take: 1 },
        blocksReceived: { where: { blockerId: viewerId }, select: { id: true }, take: 1 },
      },
    });
    if (!target || target.status === 'deleted' || target.status === 'banned' || target.blocksMade.length || target.blocksReceived.length) {
      throw new NotFoundException('PROFILE_NOT_FOUND');
    }
    const visibility = target.settings?.profileVisibility;
    if (target.id !== viewerId && (!visibility || typeof visibility !== 'object' || Array.isArray(visibility) || visibility.messageLikes !== true)) {
      return { totalLikes: null };
    }
    const [row] = await this.prisma.$queryRaw<Array<{ total: number }>>`
      SELECT (
        (SELECT COUNT(*) FROM channel_message_reactions r
         JOIN channel_messages m ON m.id = r.message_id
         WHERE m.sender_id = ${target.id}::uuid AND r.user_id <> m.sender_id
           AND r.emoji = 'blob_thumbs_up' AND m.status = 'active' AND m.deleted_at IS NULL)
        + (SELECT COUNT(*) FROM chat_reaction_credits r
           JOIN direct_messages m ON m.id = r.message_id
           WHERE r.scope = 'dm' AND r.reacted AND m.sender_id = ${target.id}::uuid
             AND r.reactor_id <> m.sender_id AND m.status = 'active' AND m.deleted_at IS NULL)
        + (SELECT COUNT(*) FROM chat_reaction_credits r
           JOIN home_messages m ON m.id = r.message_id
           WHERE r.scope = 'home' AND r.reacted AND m.sender_id = ${target.id}::uuid
             AND r.reactor_id <> m.sender_id)
      )::int AS total
    `;
    return { totalLikes: row?.total ?? 0 };
  }
  private readonly logger = new Logger(ProfilesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly toliService: ToliService,
    private readonly thoughtsService: ThoughtsService,
    private readonly fanout: FanoutService,
    @Optional() private readonly channels?: ChannelsService,
  ) {}

  async getOwnProfile(userId: string) {
    const profile = await this.prisma.profile.findUnique({
      where: { userId },
      include: {
        user: {
          select: {
            publicUserId: true,
          },
        },
        toli: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    if (!profile) {
      this.logger.warn(`Profile not found for user ${userId}`);
      throw new NotFoundException('PROFILE_NOT_FOUND');
    }

    const {
      user,
      languages: _languages,
      interests: _interests,
      ...profileFields
    } = profile;

    return {
      ...profileFields,
      statusText: this.activeStatus(profile),
      publicUserId: user.publicUserId,
      profilePicture: this.toProfilePicture(profile),
    };
  }

  async updateOwnProfile(userId: string, dto: UpdateProfileDto) {
    if (dto.username) {
      await this.assertUsernameAvailable(userId, dto.username);
    }

    const normalizedDisplayName =
      dto.displayName !== undefined
        ? await this.assertDisplayNameAvailable(userId, dto.displayName)
        : undefined;

    const existing = await this.getOwnProfile(userId);
    const now = new Date();
    if (dto.pinnedThoughtId) {
      const thought = await this.prisma.thought.findFirst({
        where: { id: dto.pinnedThoughtId, authorId: userId, status: 'active' },
        select: { id: true },
      });
      if (!thought) throw new NotFoundException('THOUGHT_NOT_FOUND');
    }
    const statusText = dto.statusText?.trim();
    const nameChanged = normalizedDisplayName !== undefined && normalizedDisplayName !== existing.displayName;
    const nameConfirmed = normalizedDisplayName !== undefined && !existing.isComplete;
    const startNameCooldown = nameChanged || (nameConfirmed && !existing.displayNameChangedAt);
    if (nameChanged) {
      assertProfileChangeAllowed('DISPLAY_NAME_COOLDOWN', existing.displayNameChangedAt, now);
    }

    const characterConfig = dto.characterConfig
      ? {
          ...(existing.characterConfig as Record<string, unknown>),
          ...dto.characterConfig,
        }
      : undefined;

    const dob = dto.dob ? new Date(dto.dob) : undefined;
    const ageGroup = dto.dob ? this.ageGroupFromDob(dto.dob) : undefined;

    const regionChanged =
      dto.region !== undefined && dto.region !== existing.region;
    const { country = regionChanged ? null : undefined } = dto;
    const countryChanged =
      country !== undefined && (country || null) !== existing.country;
    const { state = regionChanged || countryChanged ? null : undefined } = dto;
    const stateChanged =
      state !== undefined && (state || null) !== existing.state;
    const { city = regionChanged || countryChanged || stateChanged ? null : undefined } =
      dto;

    const updateProfile = (db: Prisma.TransactionClient) =>
      db.profile.update({
        where: {
          userId,
          ...(startNameCooldown && {
            OR: [
              { displayNameChangedAt: null },
              { displayNameChangedAt: { lte: new Date(now.getTime() - PROFILE_CHANGE_COOLDOWN_MS) } },
            ],
          }),
        },
        data: {
          ...(dto.username && { username: dto.username }),
          ...(nameChanged && {
            displayName: normalizedDisplayName,
            displayNameNormalized: normalizedDisplayName?.toLowerCase(),
          }),
          ...(startNameCooldown && { displayNameChangedAt: now }),
          ...(dto.bio !== undefined && { bio: dto.bio }),
          ...(statusText !== undefined && {
            statusText: statusText || null,
            statusExpiresAt: statusText
              ? new Date(now.getTime() + (dto.statusDurationMinutes ?? 240) * 60_000)
              : null,
          }),
          ...(dto.pinnedThoughtId !== undefined && { pinnedThoughtId: dto.pinnedThoughtId }),
          ...(dob && { dob }),
          ...(ageGroup && { ageGroup }),
          ...(dto.gender !== undefined && { gender: dto.gender }),
          ...(characterConfig && { characterConfig: characterConfig as object }),
          ...(dto.region !== undefined && { region: dto.region }),
          country: country === '' ? null : country,
          state: state === '' ? null : state,
          city: city === '' ? null : city,
          ...(dto.primaryLanguage !== undefined && { primaryLanguage: dto.primaryLanguage }),
        },
      });

    try {
      let completionRewardGranted = false;
      if (nameConfirmed) {
        completionRewardGranted = await this.prisma.$transaction(async (tx) => {
          // The row transition is the one-time claim. It rolls back with
          // the profile save and coin credit if any part of the write fails.
          const completed = await tx.profile.updateMany({
            where: { userId, isComplete: false },
            data: { isComplete: true },
          });
          await updateProfile(tx);
          if (!completed.count) return false;

          await tx.eventCoinWallet.upsert({
            where: { userId },
            create: { userId, balance: PROFILE_COMPLETION_COINS },
            update: { balance: { increment: PROFILE_COMPLETION_COINS } },
          });
          await tx.eventCoinTransaction.create({
            data: { userId, amount: PROFILE_COMPLETION_COINS, reason: 'profile_completion' },
          });
          await tx.notification.create({
            data: {
              recipientId: userId,
              type: 'gift_received',
              title: 'Profile complete!',
              body: `You received ${PROFILE_COMPLETION_COINS} Event Coins as a welcome gift.`,
              metadata: { reason: 'profile_completion', amount: PROFILE_COMPLETION_COINS },
            },
          });
          return true;
        });
      } else {
        await updateProfile(this.prisma);
      }

      if (dob && dob.getTime() !== existing.dob?.getTime()) {
        void this.fanout.publishUserEvent([userId], 'age-group:changed');
      }
      this.logger.log(`Profile updated for user ${userId}`);
      if (completionRewardGranted) {
        void this.fanout.publishUserEvent([userId], 'notification:new');
      }
      const updated = await this.getOwnProfile(userId);
      const updatedCity = cityChannelSlug(updated);
      if (updatedCity && updatedCity !== cityChannelSlug(existing)) {
        this.broadcastMembershipChange(userId, 'city');
      }
      if (updated.dob && getProfileAgeGroup(updated.dob) !== (existing.dob && getProfileAgeGroup(existing.dob))) {
        this.broadcastMembershipChange(userId, 'age');
      }
      return updated;
    } catch (error) {
      if (startNameCooldown && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        const updated = await this.getOwnProfile(userId);
        assertProfileChangeAllowed('DISPLAY_NAME_COOLDOWN', updated.displayNameChangedAt, new Date());
      }
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002' &&
        this.isDisplayNameConflict(error)
      ) {
        // Check-then-write race lost against a concurrent update.
        throw new ConflictException('DISPLAY_NAME_TAKEN');
      }
      this.logger.error(
        `Failed to update profile for user ${userId}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    }
  }

  async getVisitors(userId: string) {
    const visits = await this.prisma.profileVisit.findMany({
      where: {
        profileUserId: userId,
        visitedAt: { gte: new Date(Date.now() - PROFILE_VISIT_RETENTION_MS) },
        visitor: {
          status: 'active',
          settings: { shareProfileVisits: true },
          blocksMade: { none: { blockedUserId: userId } },
          blocksReceived: { none: { blockerId: userId } },
        },
      },
      take: 50,
      orderBy: [{ visitedAt: 'desc' }, { visitorId: 'asc' }],
      select: {
        visitedAt: true,
        visitor: {
          select: {
            publicUserId: true,
            profile: { select: profileCardSelect },
            settings: { select: { profileVisibility: true } },
          },
        },
      },
    });
    return visits.map(({ visitor, visitedAt }) => {
      const card = toProfileCard(
        visitor.profile,
        isAvatarVisible(visitor.settings?.profileVisibility),
      );
      return {
        publicUserId: visitor.publicUserId,
        displayName: visitor.profile?.displayName ?? 'HiRotoli member',
        avatarUrl: card.avatarUrl,
        profilePicture: card.profilePicture,
        visitedAt,
      };
    });
  }

  async previewOwnProfile(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { publicUserId: true },
    });
    if (!user) throw new NotFoundException('PROFILE_NOT_FOUND');
    return this.getUserProfile(user.publicUserId);
  }

  async getUserProfile(publicUserId: string, viewerId?: string) {
    const user = await this.prisma.user.findUnique({
      where: {
        publicUserId,
        ...(viewerId && { blocksMade: { none: { blockedUserId: viewerId } } }),
      },
      select: {
        id: true,
        publicUserId: true,
        status: true,

        profile: {
          select: {
            username: true,
            displayName: true,
            avatarUrl: true,
            profilePictureType: true,
            toliAvatarKey: true,
            bio: true,
            statusText: true,
            statusExpiresAt: true,
            dob: true,
            ageGroup: true,
            gender: true,
            characterConfig: true,
            region: true,
            country: true,
            state: true,
            city: true,
            primaryLanguage: true,
            isComplete: true,
            createdAt: true,
            toli: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },

        settings: {
          select: {
            profileVisibility: true,
          },
        },
      },
    });

    if (!user?.profile) {
      this.logger.warn(
        `Public profile not found for publicUserId ${publicUserId}`,
      );

      throw new NotFoundException('PROFILE_NOT_FOUND');
    }

    // Do not expose profiles of deleted/banned users.
    if (user.status === 'deleted' || user.status === 'banned') {
      throw new NotFoundException('PROFILE_NOT_FOUND');
    }

    if (viewerId && viewerId !== user.id) {
      void this.thoughtsService.recordEvent(viewerId, 'profile_open', undefined, {
        targetUserId: user.id,
      });
      // The settings row lock orders a visit against opting out and clearing visits.
      await this.prisma.$executeRaw`
        INSERT INTO "profile_visits" ("profile_user_id", "visitor_id", "visited_at")
        SELECT ${user.id}::uuid, settings."user_id", CURRENT_TIMESTAMP
        FROM "user_settings" settings
        WHERE settings."user_id" = ${viewerId}::uuid AND settings."share_profile_visits"
        AND NOT EXISTS (
          SELECT 1 FROM "blocks" block
          WHERE (block."blocker_id" = ${viewerId}::uuid AND block."blocked_user_id" = ${user.id}::uuid)
             OR (block."blocker_id" = ${user.id}::uuid AND block."blocked_user_id" = ${viewerId}::uuid)
        )
        FOR SHARE OF settings
        ON CONFLICT ("profile_user_id", "visitor_id")
        DO UPDATE SET "visited_at" = EXCLUDED."visited_at"
      `;
    }

    const visibility = this.getProfileVisibility(
      user.settings?.profileVisibility,
    );

    const profile = applyPublicProfileDetails(user.profile, user.settings?.profileVisibility);
    const mutual = viewerId && viewerId !== user.id
      ? await this.getMutualConnections(viewerId, user.id, visibility.mutualConnections)
      : undefined;

    return {
      publicUserId: user.publicUserId,
      statusText: visibility.status ? this.activeStatus(profile) : null,
      statusExpiresAt: visibility.status ? profile.statusExpiresAt : null,
      mutual,

      username: profile.username,
      displayName: profile.displayName,

      avatarUrl: visibility.avatar
        ? profile.avatarUrl
        : null,

      profilePicture: {
        // A hidden avatar must not leak through the Toli key either: when
        // avatar visibility is off, viewers see the provider fallback.
        type:
          profile.profilePictureType === 'toli' && visibility.avatar
            ? 'toli'
            : 'provider',
        avatarUrl:
          profile.profilePictureType === 'provider' && visibility.avatar
            ? profile.avatarUrl
            : null,
        toliAvatarKey:
          profile.profilePictureType === 'toli' && visibility.avatar
            ? profile.toliAvatarKey
            : null,
        toli: profile.toli,
      },

      toli: profile.toli,

      bio: profile.bio,

      dob: null,
      birthday: visibility.birthday && profile.dob
        ? { day: profile.dob.getUTCDate(), month: profile.dob.getUTCMonth() + 1 }
        : null,

      ageGroup: profile.ageGroup,

      gender: visibility.gender
        ? profile.gender
        : null,

      characterConfig: visibility.avatar
        ? profile.characterConfig
        : null,

      region: profile.region,
      country: visibility.country ? profile.country : null,
      state: visibility.state ? profile.state : null,

      city: visibility.city
        ? profile.city
        : null,

      primaryLanguage: profile.primaryLanguage,


      isComplete: profile.isComplete,
      createdAt: profile.createdAt,
    };
  }

  async checkDisplayNameAvailability(userId: string, displayName: string) {
    const normalized = this.normalizeDisplayName(displayName);
    const existing = await this.prisma.profile.findUnique({
      where: { displayName: normalized },
      select: { userId: true },
    });

    return {
      available: !existing || existing.userId === userId,
      displayName: normalized,
    };
  }

  async getProfilePicture(userId: string) {
    const profile = await this.prisma.profile.findUnique({
      where: { userId },
      select: profilePictureSelect,
    });

    if (!profile) {
      this.logger.warn(`Profile not found for user ${userId}`);
      throw new NotFoundException('PROFILE_NOT_FOUND');
    }

    return this.toProfilePicture(profile);
  }

  async updateProfilePicture(userId: string, dto: UpdateProfilePictureDto) {
    const profile = await this.prisma.profile.findUnique({
      where: { userId },
      select: {
        avatarUrl: true,
        toli: { select: { id: true, name: true } },
      },
    });

    if (!profile) {
      this.logger.warn(`Profile not found for user ${userId}`);
      throw new NotFoundException('PROFILE_NOT_FOUND');
    }

    if (dto.type === 'toli') {
      if (!dto.avatarKey) {
        throw new BadRequestException('AVATAR_KEY_REQUIRED');
      }

      if (!profile.toli) {
        throw new BadRequestException('TOLI_REQUIRED');
      }

      if (!isToliAvatarKeyForToli(profile.toli.name, dto.avatarKey)) {
        this.logger.warn(
          `Invalid avatar key ${dto.avatarKey} for Toli ${profile.toli.name}`,
        );
        throw new BadRequestException('INVALID_AVATAR_KEY');
      }

      const updated = await this.prisma.profile.update({
        where: { userId },
        data: {
          profilePictureType: 'toli',
          toliAvatarKey: dto.avatarKey,
        },
        select: profilePictureSelect,
      });

      return this.toProfilePicture(updated);
    }

    if (dto.avatarKey) {
      throw new BadRequestException('AVATAR_KEY_NOT_ALLOWED');
    }

    const updated = await this.prisma.profile.update({
      where: { userId },
      data: {
        profilePictureType: 'provider',
        toliAvatarKey: null,
      },
      select: profilePictureSelect,
    });

    return this.toProfilePicture(updated);
  }

  async selectToli(userId: string, toliId: string | null) {
    const target = toliId ? await this.toliService.findToliById(toliId) : null;

    if (toliId && !target) {
      throw new NotFoundException('TOLI_NOT_FOUND');
    }

    const profile = await this.prisma.profile.findUnique({
      where: { userId },
      select: {
        toliId: true,
        toliChangedAt: true,
        profilePictureType: true,
        toliAvatarKey: true,
      },
    });

    if (!profile) {
      this.logger.warn(`Profile not found for user ${userId}`);
      throw new NotFoundException('PROFILE_NOT_FOUND');
    }

    if (profile.toliId === (toliId ?? null)) {
      return this.getOwnProfile(userId);
    }
    const now = new Date();
    assertProfileChangeAllowed('TOLI_CHANGE_COOLDOWN', profile.toliChangedAt, now);

    // Leaving or switching Tolies must never leave a stale Toli avatar
    // active: the picture falls back to provider until a valid avatar
    // for the new Toli is chosen.
    const resetPicture =
      profile.profilePictureType === 'toli' &&
      (target === null ||
        !isToliAvatarKeyForToli(target.name, profile.toliAvatarKey ?? ''));

    try {
      await this.prisma.profile.update({
      where: {
        userId,
        OR: [
          { toliChangedAt: null },
          { toliChangedAt: { lte: new Date(now.getTime() - PROFILE_CHANGE_COOLDOWN_MS) } },
        ],
      },
      data: {
        toliId: toliId ?? null,
        toliChangedAt: now,
        ...(resetPicture
          ? { profilePictureType: 'provider' as const, toliAvatarKey: null }
          : {}),
      },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        const updated = await this.getOwnProfile(userId);
        assertProfileChangeAllowed('TOLI_CHANGE_COOLDOWN', updated.toliChangedAt, new Date());
      }
      throw error;
    }

    this.logger.log(`Toli ${toliId ?? 'cleared'} for user ${userId}`);
    // Realtime rooms are a separate process: tell gateways to evict this
    // user's sockets from rooms they can no longer access.
    void this.fanout.publishUserEvent([userId], 'toli:changed', {
      previousToliId: profile.toliId,
      toliId,
    });
    if (toliId) this.broadcastMembershipChange(userId, 'toli');
    return this.getOwnProfile(userId);
  }

  private broadcastMembershipChange(userId: string, group: 'toli' | 'city' | 'age') {
    void this.channels?.broadcastMembershipChange(userId, group)
      .catch(() => this.logger.debug('Membership broadcast unavailable'));
  }

  private async assertUsernameAvailable(userId: string, username: string) {
    const existing = await this.prisma.profile.findUnique({
      where: { username },
      select: { userId: true },
    });

    if (existing && existing.userId !== userId) {
      this.logger.warn(
        `Username ${username} already taken by user ${existing.userId}`,
      );
      throw new ConflictException('USERNAME_TAKEN');
    }
  }

  private async assertDisplayNameAvailable(
    userId: string,
    displayName: string,
  ): Promise<string> {
    const { available, displayName: normalized } =
      await this.checkDisplayNameAvailability(userId, displayName);

    if (!available) {
      this.logger.warn(`Display name "${normalized}" already taken`);
      throw new ConflictException('DISPLAY_NAME_TAKEN');
    }

    return normalized;
  }

  private toProfilePicture(source: ProfilePictureSource) {
    const isToli = source.profilePictureType === 'toli';

    return {
      type: source.profilePictureType,
      // Toli avatars resolve from the frontend static catalog by key; the
      // backend never fabricates a URL for them.
      avatarUrl: isToli ? null : source.avatarUrl,
      toliAvatarKey: isToli ? source.toliAvatarKey : null,
      toli: source.toli ?? null,
    };
  }

  private normalizeDisplayName(displayName: string): string {
    const normalized = displayName.trim();

    if (!normalized) {
      throw new BadRequestException('DISPLAY_NAME_REQUIRED');
    }

    return normalized;
  }

  private isDisplayNameConflict(
    error: Prisma.PrismaClientKnownRequestError,
  ): boolean {
    const target = error.meta?.target;

    if (typeof target === 'string') {
      return target === 'displayName' || target.includes('display_name');
    }

    if (Array.isArray(target)) {
      return target.some(
        (value) =>
          value === 'displayName' ||
          (typeof value === 'string' && value.includes('display_name')),
      );
    }

    return false;
  }

  private ageGroupFromDob(dob: string): string {
    const birthDate = new Date(dob);

    if (Number.isNaN(birthDate.getTime())) {
      throw new BadRequestException('INVALID_DOB');
    }

    const group = getProfileAgeGroup(birthDate);
    if (!group) {
      throw new BadRequestException('MINIMUM_AGE_REQUIRED');
    }

    return group;
  }

  private activeStatus(profile: { statusText: string | null; statusExpiresAt: Date | null }) {
    return profile.statusExpiresAt && profile.statusExpiresAt > new Date()
      ? profile.statusText
      : null;
  }

  private async getMutualConnections(viewerId: string, profileUserId: string, showNames: boolean) {
    const result = await this.prisma.$queryRaw<Array<{
      count: number;
      members: Array<{ publicUserId: string; displayName: string }>;
    }>>`
      WITH viewer_connections AS (
        SELECT CASE WHEN "requester_id" = ${viewerId}::uuid THEN "receiver_id" ELSE "requester_id" END AS id
        FROM "connections" WHERE status = 'accepted'
        AND (${viewerId}::uuid IN ("requester_id", "receiver_id"))
      ), profile_connections AS (
        SELECT CASE WHEN "requester_id" = ${profileUserId}::uuid THEN "receiver_id" ELSE "requester_id" END AS id
        FROM "connections" WHERE status = 'accepted'
        AND (${profileUserId}::uuid IN ("requester_id", "receiver_id"))
      ), shared AS (
        SELECT u."public_user_id" AS "publicUserId", p."display_name" AS "displayName",
               (s."profile_visibility" -> 'mutualConnections' = 'true'::jsonb) AS "shareName"
        FROM viewer_connections v JOIN profile_connections c USING (id)
        JOIN "users" u ON u.id = v.id AND u.status = 'active'
        JOIN "profiles" p ON p."user_id" = u.id
        LEFT JOIN "user_settings" s ON s."user_id" = u.id
        WHERE NOT EXISTS (
          SELECT 1 FROM "blocks" b
          WHERE (b."blocker_id" = u.id AND b."blocked_user_id" IN (${viewerId}::uuid, ${profileUserId}::uuid))
             OR (b."blocked_user_id" = u.id AND b."blocker_id" IN (${viewerId}::uuid, ${profileUserId}::uuid))
        )
      )
      SELECT (SELECT COUNT(*)::int FROM shared) AS count,
        COALESCE((SELECT jsonb_agg(to_jsonb(visible)) FROM (
          SELECT "publicUserId", "displayName" FROM shared
          WHERE ${showNames} AND "shareName" ORDER BY "displayName", "publicUserId" LIMIT 10
        ) visible), '[]'::jsonb) AS members
    `;
    return result[0] ?? { count: 0, members: [] };
  }

  private getProfileVisibility(value: unknown) {
    const visibility =
      value && typeof value === 'object'
        ? (value as Record<string, unknown>)
        : {};

    return {
      avatar: visibility.avatar !== false,
      status: visibility.status !== false,
      mutualConnections: visibility.mutualConnections === true,
      birthday: visibility.birthday === true,
      gender: visibility.gender === true,
      city: visibility.city === true,
      country: visibility.country === true,
      state: visibility.state === true,
    };
  }
}
