import { FanoutService } from "@app/realtime/fanout/fanout.service";
import { SetChatReactionDto } from "@app/common/set-chat-reaction.dto";
import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Patch, Query, UseGuards } from "@nestjs/common";
import { envelope } from "@app/common/api-response";
import { AuthGuard } from "@app/modules/auth/auth.guard";
import { CurrentUser } from "@app/modules/auth/current-user.decorator";
import { AuthenticatedUser } from "@app/modules/auth/auth.types";
import { DirectMessagesService } from "./direct-messages.service";

@Controller("dm")
@UseGuards(AuthGuard)
export class DirectMessagesController {
  constructor(
    private readonly directMessages: DirectMessagesService,
    private readonly fanout: FanoutService,
  ) {}

  @Get("conversations")
  @Header("Cache-Control", "private, no-store")
  async conversations(@CurrentUser() user: AuthenticatedUser) {
    return envelope({
      conversations: await this.directMessages.listConversations(user.id),
    });
  }

  @Get("conversations/:id/presence")
  @Header("Cache-Control", "private, no-store")
  async recipientPresence(
    @CurrentUser() user: AuthenticatedUser,
    @Param("id") id: string,
  ) {
    return envelope(await this.directMessages.getRecipientPresence(user.id, id));
  }

  @Get("conversations/:id/messages")
  async messages(
    @CurrentUser() user: AuthenticatedUser,
    @Param("id") id: string,
    @Query("cursor") cursor?: string,
    @Query("limit") limit = "50",
  ) {
    return envelope(
      await this.directMessages.getMessages(user.id, id, cursor, limit),
    );
  }
  @Patch("conversations/:id/messages/:messageId/reaction")
  @Header("Cache-Control", "private, no-store")
  async setReaction(
    @CurrentUser() user: AuthenticatedUser,
    @Param("id", ParseUUIDPipe) chatId: string,
    @Param("messageId", ParseUUIDPipe) messageId: string,
    @Body() input: SetChatReactionDto,
  ) {
    const { memberIds, reaction } = await this.directMessages.setReaction(user.id, chatId, messageId, input.reacted);
    void this.fanout.publishUserEvent(memberIds, "dm:reactions:changed", { conversationId: chatId });
    return envelope({ reaction });
  }

}
