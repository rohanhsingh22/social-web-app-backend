import { IsOptional, IsString, IsUUID, Length } from 'class-validator';

export class RequestHomeJoinDto {
  @IsString()
  @Length(1, 128)
  targetMemberId!: string;

  @IsOptional()
  @IsUUID()
  channelId?: string;

  @IsOptional()
  @IsUUID()
  channelMessageId?: string;
}
