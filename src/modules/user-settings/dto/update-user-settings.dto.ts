import { IsBoolean, IsHexColor, IsIn, IsObject, IsOptional, ValidateIf } from 'class-validator';

export class UpdateUserSettingsDto {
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
}
