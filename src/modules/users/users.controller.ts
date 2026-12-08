import { Body, Controller, Delete, Get, HttpCode, Query, Req, Res, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request, Response } from "express";
import { envelope } from "@app/common/api-response";
import { AuthGuard } from "@app/modules/auth/auth.guard";
import { clearRefreshCookie, refreshCookie, requestSlot } from "@app/modules/auth/browser-session";
import { CurrentUser } from "@app/modules/auth/current-user.decorator";
import { AuthenticatedUser } from "@app/modules/auth/auth.types";
import { UsersService } from "./users.service";
import { AccountDeletionService } from "./account-deletion.service";
import { DeleteAccountDto } from "./delete-account.dto";

@Controller("users")
@UseGuards(AuthGuard)
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly accountDeletion: AccountDeletionService,
  ) {}

  @Delete("me")
  @HttpCode(204)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async deleteMe(
    @CurrentUser() user: AuthenticatedUser,
    @Body() _confirmation: DeleteAccountDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    await this.accountDeletion.deleteAccount(user.id, request.header("authorization"), refreshCookie(request));
    response.clearCookie("access_token");
    clearRefreshCookie(response, requestSlot(request));
  }

  @Get("search")
  async search(
    @CurrentUser() user: AuthenticatedUser,
    @Query("q") query = "",
  ) {
    return envelope({
      query,
      users: await this.usersService.search(user.id, query),
    });
  }
}
