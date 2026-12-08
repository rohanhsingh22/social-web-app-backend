import { SetChatReactionDto } from "@app/common/set-chat-reaction.dto";
import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { envelope } from "@app/common/api-response";
import { AuthGuard } from "@app/modules/auth/auth.guard";
import { AuthenticatedUser } from "@app/modules/auth/auth.types";
import { CurrentUser } from "@app/modules/auth/current-user.decorator";
import { SendHomeMessageDto } from "./dto/send-home-message.dto";
import { HomeChatService } from "./home-chat.service";
import { HomeFeatureGuard } from "./home-feature.guard";

@Controller("home/:homeId/chat")
@UseGuards(HomeFeatureGuard, AuthGuard)
export class HomeChatController {
  constructor(private readonly chat: HomeChatService) {}

  @Get()
  @Header("Cache-Control", "private, no-store")
  async list(
    @CurrentUser() user: AuthenticatedUser,
    @Param("homeId", ParseUUIDPipe) homeId: string,
    @Query("cursor") cursor?: string,
  ) {
    return envelope(await this.chat.list(user.id, homeId, cursor));
  }

  @Post()
  @Header("Cache-Control", "private, no-store")
  async send(
    @CurrentUser() user: AuthenticatedUser,
    @Param("homeId", ParseUUIDPipe) homeId: string,
    @Body() input: SendHomeMessageDto,
  ) {
    return envelope({ message: await this.chat.send(user.id, homeId, input) });
  }
  @Patch(":messageId/reaction")
  @Header("Cache-Control", "private, no-store")
  async setReaction(
    @CurrentUser() user: AuthenticatedUser,
    @Param("homeId", ParseUUIDPipe) chatId: string,
    @Param("messageId", ParseUUIDPipe) messageId: string,
    @Body() input: SetChatReactionDto,
  ) {
    return envelope(await this.chat.setReaction(user.id, chatId, messageId, input.reacted));
  }

}
