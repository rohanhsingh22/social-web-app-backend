import { IsOptional, IsString, IsUUID, Length } from 'class-validator';

export class InviteToHomeDto {
  @IsString()
  @Length(1, 128)
  inviteeId!: string;

  @IsOptional()
  @IsUUID()
  channelId?: string;

  @IsOptional()
  @IsUUID()
  channelMessageId?: string;
}
