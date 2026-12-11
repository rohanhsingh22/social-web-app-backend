import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Prisma, UserSettings } from '@prisma/client';
import { isUUID } from 'class-validator';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { UpdateUserSettingsDto } from './dto/update-user-settings.dto';

const visibilityKeys = new Set([
  'avatar', 'bio', 'birthday', 'dob', 'age', 'gender', 'region', 'city',
  'country', 'state', 'primaryLanguage', 'status', 'mutualConnections', 'messageLikes',
]);

function removeRetiredVisibility(settings: UserSettings): UserSettings {
  const visibility = settings.profileVisibility;
  if (!visibility || typeof visibility !== 'object' || Array.isArray(visibility)) {
    return settings;
  }

  const { languages: _languages, interests: _interests, ...profileVisibility } =
    visibility;
  return { ...settings, profileVisibility };
}

@Injectable()
export class UserSettingsService {
  private readonly logger = new Logger(UserSettingsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async getOwnSettings(userId: string): Promise<UserSettings> {
    const settings = await this.prisma.userSettings.findUnique({
      where: { userId },
    });

    if (!settings) {
      return this.prisma.userSettings.upsert({
        where: { userId }, create: { userId }, update: { userId },
      });
    }

    return removeRetiredVisibility(settings);
  }

  async updateOwnSettings(
    userId: string,
    dto: UpdateUserSettingsDto,
  ): Promise<UserSettings> {
    if (dto.profileVisibility && Object.entries(dto.profileVisibility).some(
      ([key, value]) => !visibilityKeys.has(key) || typeof value !== 'boolean',
    )) {
      throw new BadRequestException('INVALID_PROFILE_VISIBILITY');
    }
    try {
      const contact = {
        ...(dto.connectionRequests && { connectionRequests: dto.connectionRequests }),
        ...(dto.directMessages && { directMessages: dto.directMessages }),
      };
      const updated = await this.prisma.$transaction(async (tx) => {
        // Merge notification keys in SQL so room muting and preferences can be updated independently.
        const settings = await tx.userSettings.upsert({
          where: { userId },
          create: { userId, ...contact, theme: dto.theme, accentColor: dto.accentColor,
            shareProfileVisits: dto.shareProfileVisits, homeVisitAudience: dto.homeVisitAudience },
          update: { ...contact, theme: dto.theme, accentColor: dto.accentColor,
            shareProfileVisits: dto.shareProfileVisits, homeVisitAudience: dto.homeVisitAudience },
        });
        if (dto.shareProfileVisits === false) {
          await tx.profileVisit.deleteMany({ where: { visitorId: userId } });
        }
        if (dto.notifications || dto.profileVisibility) {
          await tx.$executeRaw`
            UPDATE "user_settings"
            SET "notifications" = "notifications" || ${JSON.stringify(dto.notifications ?? {})}::jsonb,
                "profile_visibility" = "profile_visibility" || ${JSON.stringify(dto.profileVisibility ?? {})}::jsonb
            WHERE "user_id" = ${userId}::uuid
          `;
          return tx.userSettings.findUniqueOrThrow({ where: { userId } });
        }
        return settings;
      });

      this.logger.log(`Settings updated for user ${userId}`);
      return removeRetiredVisibility(updated);
    } catch (error) {
      this.logger.error(
        `Failed to update settings for user ${userId}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    }
  }

  async exportActivity(userId: string, kind: string, cursor?: string) {
    if (cursor && !isUUID(cursor)) throw new BadRequestException('INVALID_CURSOR');
    const pageSize = 500;
    const filter = cursor ? { id: { gt: cursor } } : {};
    const page = { orderBy: { id: 'asc' as const }, take: pageSize + 1 };
    let records: Array<{ id: string; body: string; createdAt: Date }>;
    switch (kind) {
      case 'thoughts':
        records = await this.prisma.thought.findMany({
          ...page, where: { ...filter, authorId: userId, deletedAt: null },
          select: { id: true, body: true, audience: true, createdAt: true, updatedAt: true },
        });
        break;
      case 'comments':
        records = await this.prisma.thoughtComment.findMany({
          ...page, where: { ...filter, authorId: userId, deletedAt: null },
          select: { id: true, thoughtId: true, body: true, createdAt: true },
        });
        break;
      case 'channel-messages':
        records = await this.prisma.channelMessage.findMany({
          ...page, where: { ...filter, senderId: userId, deletedAt: null },
          select: { id: true, channelId: true, body: true, createdAt: true },
        });
        break;
      case 'direct-messages':
        records = await this.prisma.directMessage.findMany({
          ...page, where: { ...filter, senderId: userId, status: { not: 'deleted' } },
          select: { id: true, conversationId: true, body: true, createdAt: true },
        });
        break;
      case 'home-messages':
        records = await this.prisma.homeMessage.findMany({
          ...page, where: { ...filter, senderId: userId },
          select: { id: true, homeId: true, body: true, createdAt: true },
        });
        break;
      default:
        throw new BadRequestException('INVALID_EXPORT_KIND');
    }
    const items = records.slice(0, pageSize);
    return { items, nextCursor: records.length > pageSize ? items.at(-1)?.id ?? null : null };
  }

  async setRoomMuted(userId: string, channelId: string, muted: boolean) {
    await this.prisma.$transaction(async (tx) => {
      const { notifications } = await tx.userSettings.upsert({
        where: { userId }, create: { userId }, update: { userId },
        select: { notifications: true },
      });
      const prefs = notifications && typeof notifications === 'object' && !Array.isArray(notifications)
        ? notifications as Prisma.InputJsonObject : {};
      const channels = new Set(Array.isArray(prefs.mutedChannelIds) ? prefs.mutedChannelIds : []);
      if (muted) channels.add(channelId);
      else channels.delete(channelId);
      if (channels.size > 500) throw new BadRequestException('TOO_MANY_MUTED_ROOMS');
      await tx.userSettings.update({
        where: { userId },
        data: { notifications: { ...prefs, mutedChannelIds: [...channels] } },
      });
    });
  }
}
