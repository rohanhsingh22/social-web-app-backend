import { IsIn, IsString, IsUUID, Matches, MaxLength, ValidateIf } from 'class-validator';
import { LINK_PROVIDERS, type LinkProvider } from './providers/oauth-provider.interface';

export const CLIENT_STATE = /^[\da-f]{32}$/;

export class StartAccountOAuthDto {
  @IsIn(['add', 'confirm-link', 'unlink'])
  purpose!: 'add' | 'confirm-link' | 'unlink';

  @IsString()
  @MaxLength(32)
  provider!: string;

  @ValidateIf((body: StartAccountOAuthDto) => body.targetProvider !== undefined)
  @IsIn(LINK_PROVIDERS)
  targetProvider?: LinkProvider;

  @ValidateIf((body: StartAccountOAuthDto) => body.purpose === 'unlink' || body.identityId !== undefined)
  @IsUUID()
  identityId?: string;

  @ValidateIf((body: StartAccountOAuthDto) => body.purpose === 'add' || body.clientState !== undefined)
  @Matches(CLIENT_STATE)
  clientState?: string;
}
