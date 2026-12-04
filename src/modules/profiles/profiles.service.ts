import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Profile, Prisma } from '@prisma/client';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { PROFILE_VISIT_RETENTION_MS } from '@app/common/profile-visit-retention';
import { applyPublicProfileDetails } from '@app/common/public-profile-details';
import { FanoutService } from '@app/realtime/fanout/fanout.service';
import { ThoughtsService } from '@app/modules/thoughts/thoughts.service';
import { isToliAvatarKeyForToli } from '@app/modules/toli/toli-avatars';
import { ToliService } from '@app/modules/toli/toli.service';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { UpdateProfilePictureDto } from './dto/update-profile-picture.dto';

const profilePictureSelect = {
  profilePictureType: true,
  toliAvatarKey: true,
  avatarUrl: true,
  toli: { select: { id: true, name: true } },
};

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
  private readonly logger = new Logger(ProfilesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly toliService: ToliService,
    private readonly thoughtsService: ThoughtsService,
    private readonly fanout: FanoutService,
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

    const { user, ...profileFields } = profile;

    return {
      ...profileFields,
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
    const nameChanged = normalizedDisplayName !== undefined && normalizedDisplayName !== existing.displayName;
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

    const mergedForCompletion = {
      ...existing,
      ...dto,
      displayName: normalizedDisplayName ?? existing.displayName,
      dob: dob ?? existing.dob,
      ageGroup: ageGroup ?? existing.ageGroup,
      languages: dto.languages ?? existing.languages,
      characterConfig: characterConfig ?? existing.characterConfig,
    };

    try {
      await this.prisma.profile.update({
        where: {
          userId,
          ...(nameChanged && {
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
            displayNameChangedAt: now,
          }),
          ...(dto.bio !== undefined && { bio: dto.bio }),
          ...(dob && { dob }),
          ...(ageGroup && { ageGroup }),
          ...(dto.gender !== undefined && { gender: dto.gender }),
          ...(characterConfig && { characterConfig: characterConfig as object }),
          ...(dto.region !== undefined && { region: dto.region }),
          ...(dto.city !== undefined && { city: dto.city }),
          ...(dto.primaryLanguage !== undefined && { primaryLanguage: dto.primaryLanguage }),
          ...(dto.languages && { languages: dto.languages }),
          ...(dto.interests && { interests: dto.interests }),
          isComplete: this.isComplete(mergedForCompletion),
        },
      });

      this.logger.log(`Profile updated for user ${userId}`);
      return this.getOwnProfile(userId);
    } catch (error) {
      if (nameChanged && error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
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
          select: { publicUserId: true, profile: { select: { displayName: true } } },
        },
      },
    });
    return visits.map(({ visitor, visitedAt }) => ({
      publicUserId: visitor.publicUserId,
      displayName: visitor.profile?.displayName ?? 'HiRotoli member',
      visitedAt,
    }));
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
            dob: true,
            ageGroup: true,
            gender: true,
            characterConfig: true,
            region: true,
            city: true,
            primaryLanguage: true,
            languages: true,
            interests: true,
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

    return {
      publicUserId: user.publicUserId,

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

      city: visibility.city
        ? profile.city
        : null,

      primaryLanguage: profile.primaryLanguage,

      languages: profile.languages,

      interests: visibility.interests
        ? profile.interests
        : [],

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
    return this.getOwnProfile(userId);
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

    const now = new Date();
    let age = now.getUTCFullYear() - birthDate.getUTCFullYear();
    const monthDelta = now.getUTCMonth() - birthDate.getUTCMonth();
    const beforeBirthday =
      monthDelta < 0 ||
      (monthDelta === 0 && now.getUTCDate() < birthDate.getUTCDate());

    if (beforeBirthday) {
      age -= 1;
    }

    if (age < 13) {
      throw new BadRequestException('MINIMUM_AGE_REQUIRED');
    }

    if (age < 18) {
      return '13-17';
    }

    if (age <= 21) {
      return '18-21';
    }

    if (age <= 25) {
      return '22-25';
    }

    if (age <= 35) {
      return '26-35';
    }

    return '36+';
  }

  private isComplete(profile: Pick<
    Profile,
    'username' | 'displayName' | 'ageGroup' | 'region' | 'primaryLanguage'
  >) {
    return Boolean(
      profile.username &&
        profile.displayName &&
        profile.ageGroup &&
        profile.region &&
        profile.primaryLanguage,
    );
  }

  private getProfileVisibility(value: unknown) {
    const visibility =
      value && typeof value === 'object'
        ? (value as Record<string, unknown>)
        : {};

    return {
      avatar: visibility.avatar !== false,
      birthday: visibility.birthday === true,
      gender: visibility.gender === true,
      city: visibility.city === true,
      interests: visibility.interests !== false,
    };
  }
}
