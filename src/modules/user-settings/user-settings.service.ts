import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { UserSettings } from '@prisma/client';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { UpdateUserSettingsDto } from './dto/update-user-settings.dto';

const visibilityKeys = new Set([
  'avatar', 'bio', 'birthday', 'dob', 'age', 'gender', 'region', 'city',
  'primaryLanguage', 'languages', 'interests',
]);

@Injectable()
export class UserSettingsService {
  private readonly logger = new Logger(UserSettingsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async getOwnSettings(userId: string): Promise<UserSettings> {
    const settings = await this.prisma.userSettings.findUnique({
      where: { userId },
    });

    if (!settings) {
      return this.prisma.userSettings.create({
        data: { userId },
      });
    }

    return settings;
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
    const existing = await this.prisma.userSettings.findUnique({
      where: { userId },
    });

    const profileVisibility =
      dto.profileVisibility && existing
        ? {
            ...(existing.profileVisibility as Record<string, boolean>),
            ...dto.profileVisibility,
          }
        : dto.profileVisibility;

    try {
      const updateSettings = this.prisma.userSettings.upsert({
        where: { userId },
        create: {
          userId,
          ...(dto.theme && { theme: dto.theme }),
          ...(dto.accentColor && { accentColor: dto.accentColor }),
          shareProfileVisits: dto.shareProfileVisits,
          ...(dto.profileVisibility && { profileVisibility: dto.profileVisibility }),
        },
        update: {
          ...(dto.theme && { theme: dto.theme }),
          ...(dto.accentColor && { accentColor: dto.accentColor }),
          shareProfileVisits: dto.shareProfileVisits,
          ...(profileVisibility && { profileVisibility: profileVisibility as object }),
        },
      });
      const [updated] = dto.shareProfileVisits === false
        ? await this.prisma.$transaction([
            updateSettings,
            this.prisma.profileVisit.deleteMany({ where: { visitorId: userId } }),
          ])
        : [await updateSettings];

      this.logger.log(`Settings updated for user ${userId}`);
      return updated;
    } catch (error) {
      this.logger.error(
        `Failed to update settings for user ${userId}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    }
  }
}
