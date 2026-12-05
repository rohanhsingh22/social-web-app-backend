import { Body, Controller, Delete, Get, Header, HttpCode, Param, ParseUUIDPipe, Patch, Put, Query, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { envelope } from '@app/common/api-response';
import { AuthGuard } from '@app/modules/auth/auth.guard';
import { CurrentUser } from '@app/modules/auth/current-user.decorator';
import { AuthenticatedUser } from '@app/modules/auth/auth.types';
import { UpdateUserSettingsDto } from './dto/update-user-settings.dto';
import { UserSettingsService } from './user-settings.service';

@Controller('settings')
@UseGuards(AuthGuard)
export class UserSettingsController {
  constructor(private readonly userSettingsService: UserSettingsService) {}

  @Get()
  async getOwnSettings(@CurrentUser() user: AuthenticatedUser) {
    return envelope({
      settings: await this.userSettingsService.getOwnSettings(user.id),
    });
  }

  @Patch()
  async updateOwnSettings(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: UpdateUserSettingsDto,
  ) {
    return envelope({
      settings: await this.userSettingsService.updateOwnSettings(user.id, body),
    });
  }

  @Get('export/:kind')
  @Header('Cache-Control', 'private, no-store')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  async exportActivity(
    @CurrentUser() user: AuthenticatedUser,
    @Param('kind') kind: string,
    @Query('cursor') cursor?: string,
  ) {
    return envelope(await this.userSettingsService.exportActivity(user.id, kind, cursor));
  }

  @Put('muted-rooms/:channelId')
  @HttpCode(204)
  async muteRoom(
    @CurrentUser() user: AuthenticatedUser,
    @Param('channelId', ParseUUIDPipe) channelId: string,
  ) {
    await this.userSettingsService.setRoomMuted(user.id, channelId, true);
  }

  @Delete('muted-rooms/:channelId')
  @HttpCode(204)
  async unmuteRoom(
    @CurrentUser() user: AuthenticatedUser,
    @Param('channelId', ParseUUIDPipe) channelId: string,
  ) {
    await this.userSettingsService.setRoomMuted(user.id, channelId, false);
  }
}
