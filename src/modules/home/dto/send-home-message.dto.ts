import { VOICE_BASE64_MAX_LENGTH } from "@app/common/voice-message";
import { ValidateIf, IsString, IsUUID, MaxLength } from "class-validator";
import { CHAT_MESSAGE_MAX_RAW_LENGTH } from "@app/common/chat-message";

export class SendHomeMessageDto {
  @IsUUID("4")
  clientId!: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @MaxLength(CHAT_MESSAGE_MAX_RAW_LENGTH)
  body?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @MaxLength(VOICE_BASE64_MAX_LENGTH)
  voiceAudio?: string;
}
