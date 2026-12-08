import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { envelope } from '@app/common/api-response';
import { AllowGuest } from '@app/common/public.decorator';
import { AuthGuard } from '@app/modules/auth/auth.guard';
import { AuthenticatedUser } from '@app/modules/auth/auth.types';
import { CurrentUser } from '@app/modules/auth/current-user.decorator';
import { ChannelsService } from './channels.service';
import { ChannelReactionSummaryDto } from './dto/channel-reaction-summary.dto';

const CHANNEL_CACHE_CONTROL = 'public, max-age=10, stale-while-revalidate=30';

@Controller('channels')
export class ChannelsController {
  constructor(private readonly channelsService: ChannelsService) {}

  @Get()
  @Header('Cache-Control', CHANNEL_CACHE_CONTROL)
  async list() {
    return envelope({
      channels: await this.channelsService.listPublicChannels(),
    });
  }

  @Get('default')
  @Header('Cache-Control', CHANNEL_CACHE_CONTROL)
  async defaultChannel() {
    return envelope({
      channel: await this.channelsService.getDefaultChannel(),
    });
  }

  @Get('toli/mine')
  @UseGuards(AuthGuard)
  async myToliChannel(@CurrentUser() user: AuthenticatedUser) {
    return envelope({
      channel: await this.channelsService.getMyToliChannel(user.id),
    });
  }

  @Get('city/mine')
  @UseGuards(AuthGuard)
  @Header('Cache-Control', 'private, no-store')
  async myCityChannel(@CurrentUser() user: AuthenticatedUser) {
    return envelope({ channel: await this.channelsService.getMyCityChannel(user.id) });
  }

  @Get('age/mine')
  @UseGuards(AuthGuard)
  @Header('Cache-Control', 'private, no-store')
  async myAgeChannel(@CurrentUser() user: AuthenticatedUser) {
    return envelope({ channel: await this.channelsService.getMyAgeChannel(user.id) });
  }

  @Get('toli/mine/messages')
  @UseGuards(AuthGuard)
  @Header('Cache-Control', 'private, no-store')
  async myToliMessages(
    @CurrentUser() user: AuthenticatedUser,
    @Query('cursor') cursor?: string,
    @Query('limit') limit = '50',
    @Query('channelId') channelId?: string,
  ) {
    return envelope(
      await this.channelsService.getToliMessages(user.id, cursor, limit, channelId),
    );
  }

  @Get('toli/mine/members')
  @UseGuards(AuthGuard)
  @Header('Cache-Control', 'private, no-store')
  async myToliMembers(
    @CurrentUser() user: AuthenticatedUser,
    @Query('channelId') channelId?: string,
    @Query('cursor') cursor?: string,
  ) {
    return envelope(
      await this.channelsService.getMyToliMembers(user.id, channelId, cursor),
    );
  }

  @Get('membership/:channelId/members')
  @UseGuards(AuthGuard)
  @Header('Cache-Control', 'private, no-store')
  async membershipChannelMembers(
    @CurrentUser() user: AuthenticatedUser,
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @Query('cursor') cursor?: string,
  ) {
    return envelope(await this.channelsService.getMembershipChannelRoster(user.id, channelId, cursor));
  }

  @Get('messages/:messageId/sender-presence')
  @UseGuards(AuthGuard)
  @Header('Cache-Control', 'private, no-store')
  async messageSenderPresence(
    @CurrentUser() user: AuthenticatedUser,
    @Param('messageId', ParseUUIDPipe) messageId: string,
  ) {
    return envelope(await this.channelsService.getMessageSenderPresence(user.id, messageId));
  }

  @Post(':channelId/reactions/summary')
  @UseGuards(AuthGuard)
  @AllowGuest()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async reactionSummary(
    @CurrentUser() user: AuthenticatedUser | undefined,
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @Body() body: ChannelReactionSummaryDto,
  ) {
    return envelope(await this.channelsService.getMessageReactions(channelId, body.messageIds, user?.id));
  }

  @Get(':slug')
  @Header('Cache-Control', CHANNEL_CACHE_CONTROL)
  async getBySlug(@Param('slug') slug: string) {
    return envelope({
      channel: await this.channelsService.getBySlug(slug),
    });
  }

  @Get(':slug/messages')
  @UseGuards(AuthGuard)
  @AllowGuest()
  @Header('Cache-Control', 'private, no-store')
  async messages(
    @CurrentUser() user: AuthenticatedUser | undefined,
    @Param('slug') slug: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit = '50',
  ) {
    return envelope(
      await this.channelsService.getMessages(slug, cursor, limit, user?.id),
    );
  }
}
