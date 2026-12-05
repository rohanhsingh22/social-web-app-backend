import { Module } from "@nestjs/common";
import { RateLimitService } from "@app/common/rate-limit.service";
import { UsersController } from "./users.controller";
import { UsersService } from "./users.service";
import { AuthModule } from "../auth/auth.module";
import { ChannelsModule } from "../channels/channels.module";
import { HomeModule } from "../home/home.module";
import { FanoutModule } from "@app/realtime/fanout/fanout.module";
import { AccountDeletionService } from "./account-deletion.service";

@Module({
  imports: [AuthModule, ChannelsModule, HomeModule, FanoutModule],
  controllers: [UsersController],
  providers: [UsersService, RateLimitService, AccountDeletionService],
})
export class UsersModule {}
