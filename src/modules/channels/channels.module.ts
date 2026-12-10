import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthModule } from '@app/modules/auth/auth.module';
import { ModerationModule } from '@app/modules/moderation/moderation.module';
import { PresenceModule } from '@app/realtime/presence/presence.module';
import { FanoutModule } from '@app/realtime/fanout/fanout.module';
import { ChannelsController } from './channels.controller';
import { ChannelsService } from './channels.service';

@Module({
  imports: [AuthModule, ConfigModule, ModerationModule, PresenceModule, FanoutModule],
  controllers: [ChannelsController],
  providers: [ChannelsService],
  exports: [ChannelsService],
})
export class ChannelsModule {}
