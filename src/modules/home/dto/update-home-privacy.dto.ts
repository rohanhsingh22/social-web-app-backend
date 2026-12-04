import { IsBoolean, ValidateIf } from 'class-validator';

export class UpdateHomePrivacyDto {
  @ValidateIf((_value: unknown, flag: unknown) => flag !== undefined)
  @IsBoolean()
  hideHomeOnline?: boolean;

  @ValidateIf((_value: unknown, flag: unknown) => flag !== undefined)
  @IsBoolean()
  allowHomeInvites?: boolean;

  @ValidateIf((_value: unknown, flag: unknown) => flag !== undefined)
  @IsBoolean()
  homeInvitesConnectionsOnly?: boolean;
}
