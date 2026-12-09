import { Type } from 'class-transformer';
import { HomeVisitAudience } from '@prisma/client';
import {
  IsBoolean, IsHexColor, IsIn, IsObject, IsOptional,
  IsTimeZone, Matches, ValidateIf, ValidateNested,
} from 'class-validator';

class NotificationPreferencesDto {
  @IsOptional()
  @IsBoolean()
  directMessages?: boolean;

  @IsOptional()
  @IsBoolean()
  connectionRequests?: boolean;

  @IsOptional()
  @IsBoolean()
  homeInvites?: boolean;

  @IsOptional()
  @IsBoolean()
  channelMentions?: boolean;

  @IsOptional()
  @Matches(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
  quietStart?: string | null;

  @IsOptional()
  @Matches(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
  quietEnd?: string | null;

  @IsOptional()
  @IsTimeZone()
  timeZone?: string;

}

export class UpdateUserSettingsDto {
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => NotificationPreferencesDto)
  notifications?: NotificationPreferencesDto;

  @IsOptional()
  @IsIn(['everyone', 'nobody'])
  connectionRequests?: 'everyone' | 'nobody';

  @IsOptional()
  @IsIn(['connections', 'nobody'])
  directMessages?: 'connections' | 'nobody';
  @IsOptional()
  @IsIn(['light', 'dark', 'system'])
  theme?: 'light' | 'dark' | 'system';

  @IsOptional()
  @IsHexColor()
  accentColor?: string;

  @IsOptional()
  @IsObject()
  profileVisibility?: Record<string, boolean>;

  @ValidateIf((_dto: unknown, value: unknown) => value !== undefined)
  @IsBoolean()
  shareProfileVisits?: boolean;

  @ValidateIf((_dto: unknown, value: unknown) => value !== undefined)
  @IsIn(Object.values(HomeVisitAudience))
  homeVisitAudience?: HomeVisitAudience;
}
