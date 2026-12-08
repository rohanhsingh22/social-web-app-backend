import {
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request, Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { envelope } from '@app/common/api-response';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { CurrentUser } from './current-user.decorator';
import { AuthenticatedUser } from './auth.types';
import { clearRefreshCookie, otherSlot, refreshCookie, requestSlot, requireTrustedBrowserOrigin, setRefreshCookie } from './browser-session';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly config: ConfigService,
  ) {}

  @Post('refresh')
  @Header('Cache-Control', 'private, no-store')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async refresh(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    requireTrustedBrowserOrigin(request, this.config);
    const result = await this.authService.refresh(
      refreshCookie(request),
      this.sessionContext(request),
      request.header('x-hirotoli-expected-user'),
    );

    setRefreshCookie(response, this.config, requestSlot(request), result.refreshToken, result.refreshExpiresAt);

    return envelope({
      user: result.user,
      accessToken: result.accessToken,
      signInProvider: result.signInProvider,
    });
  }

  @Post('logout')
  async logout(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    requireTrustedBrowserOrigin(request, this.config);
    await this.authService.logout(refreshCookie(request), request.header('x-hirotoli-expected-user'));
    response.clearCookie('access_token');
    clearRefreshCookie(response, requestSlot(request));

    return envelope({ ok: true });
  }

  @Get('browser-accounts')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(AuthGuard)
  async browserAccounts(@CurrentUser() user: AuthenticatedUser, @Req() request: Request) {
    const current = requestSlot(request);
    await this.authService.requireBrowserSession(refreshCookie(request, current), user.id);
    return this.alternateAccount(request, user.id);
  }

  @Get('other-browser-session')
  @Header('Cache-Control', 'private, no-store')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async otherBrowserSession(@Req() request: Request) {
    requireTrustedBrowserOrigin(request, this.config);
    return this.alternateAccount(request);
  }

  private async alternateAccount(request: Request, currentUserId?: string) {
    const slot = otherSlot(requestSlot(request));
    const alternate = await this.authService.findBrowserSession(refreshCookie(request, slot));
    return envelope({ alternate: alternate && alternate.user.id !== currentUserId ? {
      slot,
      userId: alternate.user.id,
      displayName: alternate.user.profile?.displayName ?? 'HiRotoli user',
      publicUserId: alternate.user.publicUserId,
    } : null });
  }

  @Get('me')
  @UseGuards(AuthGuard)
  async me(@CurrentUser() user: AuthenticatedUser) {
    return envelope({
      user: await this.authService.getMe(user.id),
      signInProvider: user.signInProvider ?? null,
    });
  }

  @Get('sessions')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(AuthGuard)
  async sessions(@CurrentUser() user: AuthenticatedUser, @Req() request: Request) {
    return envelope({ sessions: await this.authService.listSessions(user.id, request.header('authorization')) });
  }

  @Delete('sessions/others')
  @HttpCode(204)
  @UseGuards(AuthGuard)
  async revokeOtherSessions(@CurrentUser() user: AuthenticatedUser, @Req() request: Request) {
    await this.authService.revokeSessions(user.id, request.header('authorization'));
  }

  @Delete('sessions/:sessionId')
  @HttpCode(204)
  @UseGuards(AuthGuard)
  async revokeSession(
    @CurrentUser() user: AuthenticatedUser,
    @Req() request: Request,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
  ) {
    await this.authService.revokeSessions(user.id, request.header('authorization'), sessionId);
  }

  private sessionContext(request: Request) {
    return {
      ipAddress: request.ip,
      userAgent: request.header('user-agent'),
    };
  }

}
