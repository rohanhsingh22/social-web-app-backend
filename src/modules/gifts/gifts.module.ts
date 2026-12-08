import { Module } from "@nestjs/common";
import { AuthModule } from "@app/modules/auth/auth.module";
import { ChannelsModule } from "@app/modules/channels/channels.module";
import { FanoutModule } from "@app/realtime/fanout/fanout.module";
import { GiftsController } from "./gifts.controller";
import { GiftsService } from "./gifts.service";

@Module({
  imports: [AuthModule, ChannelsModule, FanoutModule],
  controllers: [GiftsController],
  providers: [GiftsService],
})
export class GiftsModule {}
