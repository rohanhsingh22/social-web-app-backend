import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  Patch,
  Post,
  UseGuards,
} from "@nestjs/common";
import { envelope } from "@app/common/api-response";
import { AuthGuard } from "@app/modules/auth/auth.guard";
import { AuthenticatedUser } from "@app/modules/auth/auth.types";
import { CurrentUser } from "@app/modules/auth/current-user.decorator";
import { GiftPrivacyDto, SendGiftDto } from "./gifts.dto";
import { GiftsService } from "./gifts.service";

@Controller("gifts")
@UseGuards(AuthGuard)
export class GiftsController {
  constructor(private readonly gifts: GiftsService) {}

  @Get("me")
  @Header("Cache-Control", "private, no-store")
  async dashboard(@CurrentUser() user: AuthenticatedUser) {
    return envelope(await this.gifts.dashboard(user.id));
  }

  @Get("profiles/:publicId")
  @Header("Cache-Control", "private, no-store")
  async profile(
    @CurrentUser() user: AuthenticatedUser,
    @Param("publicId") publicId: string,
  ) {
    return envelope(await this.gifts.profile(user.id, publicId));
  }

  @Patch("privacy")
  @Header("Cache-Control", "private, no-store")
  async setPrivacy(
    @CurrentUser() user: AuthenticatedUser,
    @Body() input: GiftPrivacyDto,
  ) {
    return envelope(await this.gifts.setPrivacy(user.id, input.showGiftTotals));
  }

  @Post("weekly-claim")
  @Header("Cache-Control", "private, no-store")
  async claim(@CurrentUser() user: AuthenticatedUser) {
    return envelope(await this.gifts.claimWeekly(user.id));
  }

  @Post()
  @Header("Cache-Control", "private, no-store")
  async send(
    @CurrentUser() user: AuthenticatedUser,
    @Body() input: SendGiftDto,
  ) {
    return envelope(await this.gifts.send(user.id, input));
  }
}
