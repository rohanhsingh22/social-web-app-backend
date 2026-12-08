import { IsBoolean } from 'class-validator';

export class SetChatReactionDto {
  @IsBoolean()
  reacted!: boolean;
}
