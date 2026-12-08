import { IsString, IsUUID, MaxLength } from "class-validator";
import { CHAT_MESSAGE_MAX_RAW_LENGTH } from "@app/common/chat-message";

export class SendHomeMessageDto {
  @IsUUID("4")
  clientId!: string;

  @IsString()
  @MaxLength(CHAT_MESSAGE_MAX_RAW_LENGTH)
  body!: string;
}
