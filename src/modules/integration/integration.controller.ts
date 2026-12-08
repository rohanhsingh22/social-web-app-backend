import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpException,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request, Response } from 'express';
import { randomBytes } from 'crypto';
import { Throttle } from '@nestjs/throttler';
import { envelope } from '@app/common/api-response';
import { AuthGuard } from '@app/modules/auth/auth.guard';
import { AuthService } from '@app/modules/auth/auth.service';
import { AuthenticatedUser } from '@app/modules/auth/auth.types';
import {
  browserSlot,
  otherSlot,
  refreshCookie,
  requestSlot,
  requireTrustedBrowserOrigin,
  sessionCookieOptions,
  setRefreshCookie,
} from '@app/modules/auth/browser-session';
import { CurrentUser } from '@app/modules/auth/current-user.decorator';
import { IntegrationService } from './integration.service';
import { BrowserOAuthFlow, OAuthStateService } from './oauth-state.service';
import { ProviderRegistry } from './providers/provider.registry';
import { CLIENT_STATE, StartAccountOAuthDto } from './start-account-oauth.dto';

const PROOF_COOKIE = 'oauth_browser_proof';
const EXPECTED_FAILURES = new Set([
  'ACCOUNT_SLOT_OCCUPIED',
  'SAME_HIROTOLI_ACCOUNT',
  'CONFIRM_EXISTING_SIGN_IN',
  'SIGN_IN_ALREADY_LINKED',
  'SIGN_IN_IN_USE',
  'VERIFIED_GOOGLE_EMAIL_REQUIRED',
  'SIGN_IN_CANNOT_BE_REMOVED',
  'USE_ANOTHER_SIGN_IN',
  'SESSION_EXPIRED',
  'ACCOUNT_NOT_ALLOWED',
]);

@Controller('auth')
export class IntegrationController {
  constructor(
    private readonly integrationService: IntegrationService,
    private readonly providerRegistry: ProviderRegistry,
    private readonly oauthState: OAuthStateService,
    private readonly config: ConfigService,
    private readonly auth: AuthService,
  ) {}

  @Get('providers')
  listProviders() {
    return envelope({
      providers: this.integrationService.getAvailableProviders(),
    });
  }

  @Get('linked-sign-ins')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(AuthGuard)
  async linkedSignIns(@CurrentUser() user: AuthenticatedUser) {
    return envelope({
      identities: await this.integrationService.linkedSignIns(user.id),
    });
  }

  @Post('account-oauth')
  @Header('Cache-Control', 'private, no-store')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseGuards(AuthGuard)
  async startAccountOAuth(
    @CurrentUser() user: AuthenticatedUser,
    @Body()
    body: StartAccountOAuthDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    requireTrustedBrowserOrigin(request, this.config);
    const { purpose, provider, identityId, clientState, targetProvider = 'google' } = body;
    const slot = requestSlot(request);
    await this.auth.requireBrowserSession(
      refreshCookie(request, slot),
      user.id,
    );
    if (purpose === 'add') {
      if (!clientState) {
        throw new BadRequestException('INVALID_ACCOUNT_ACTION');
      }
      await this.requireFreeSlot(request, otherSlot(slot));
      return envelope({
        url: await this.begin(response, provider, {
          slot,
          purpose,
          userId: user.id,
          clientState,
        }),
      });
    }
    const identities = await this.integrationService.linkedSignIns(user.id);
    if (purpose === 'unlink') {
      if (!identityId)
        throw new BadRequestException('INVALID_ACCOUNT_ACTION');
      if (
        !identities.some(
          (identity) =>
            identity.id === identityId &&
            identity.isAdditional,
        )
      ) {
        throw new ForbiddenException('SIGN_IN_CANNOT_BE_REMOVED');
      }
      if (
        !identities.some(
          (identity) =>
            identity.provider === provider && identity.id !== identityId,
        )
      ) {
        throw new ForbiddenException('USE_ANOTHER_SIGN_IN');
      }
      return envelope({
        url: await this.begin(response, provider, {
          slot,
          purpose,
          userId: user.id,
          identityId,
        }),
      });
    }
    if (!identities.some((identity) => identity.provider === provider))
      throw new ForbiddenException('CONFIRM_EXISTING_SIGN_IN');
    if (this.providerRegistry.getProvider(targetProvider).isConfigured?.() === false) {
      throw new BadRequestException('SIGN_IN_PROVIDER_NOT_CONFIGURED');
    }
    return envelope({
      url: await this.begin(response, provider, {
        slot,
        purpose: 'confirm-link',
        userId: user.id,
        targetProvider,
      }),
    });
  }

  @Get(':provider')
  @Header('Cache-Control', 'private, no-store')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async startLogin(
    @Param('provider') provider: string,
    @Query('slot') slot: string | undefined,
    @Query('clientState') clientState: string | undefined,
    @Res() response: Response,
  ) {
    const target = browserSlot(slot);
    if (
      (target === 'secondary' || clientState !== undefined) &&
      (typeof clientState !== 'string' || !CLIENT_STATE.test(clientState))
    ) {
      throw new BadRequestException('INVALID_ACCOUNT_ACTION');
    }
    const url = await this.begin(response, provider, {
      slot: target,
      purpose: 'login',
      clientState,
    });
    return response.redirect(url);
  }

  @Get(':provider/callback')
  @Header('Cache-Control', 'private, no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async handleCallback(
    @Param('provider') provider: string,
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const { flow, verifier } = await this.oauthState.consumeBrowserFlow(
      provider,
      state,
      request.cookies?.[PROOF_COOKIE],
    );
    try {
      if (typeof code !== 'string' || !code)
        return this.returnToApp(response, flow, 'cancelled');
      const { slot, purpose } = flow;
      if (purpose !== 'login') {
        await this.auth.requireBrowserSession(
          refreshCookie(request, slot),
          flow.userId,
        );
      }
      const profile = await this.integrationService.profileFromCode(
        provider,
        code,
        verifier,
      );
      if (purpose === 'link') {
        if (provider !== 'google' && provider !== 'facebook') {
          throw new BadRequestException('INVALID_ACCOUNT_ACTION');
        }
        await this.integrationService.linkSignIn(
          flow.userId,
          provider,
          profile,
          flow.identityId,
        );
        return this.returnToApp(response, flow, 'linked');
      }
      const existing = await this.integrationService.identityOwner(
        provider,
        profile.providerUserId,
      );
      if (purpose === 'confirm-link' || purpose === 'unlink') {
        if (!existing || existing.userId !== flow.userId)
          throw new ForbiddenException('CONFIRM_EXISTING_SIGN_IN');
        if (purpose === 'confirm-link') {
          return response.redirect(
            await this.begin(response, flow.targetProvider ?? 'google', {
              slot,
              purpose: 'link',
              userId: flow.userId,
              identityId: existing.id,
            }),
          );
        }
        const sessions = await this.integrationService.unlinkSignIn(
          flow.userId,
          flow.identityId,
          existing.id,
        );
        await this.auth.notifySessionRevocation(flow.userId, sessions);
        return this.returnToApp(response, flow, 'unlinked');
      }
      const destination = purpose === 'add' ? otherSlot(slot) : slot;
      if (purpose === 'add') {
        if (existing?.userId === flow.userId)
          throw new ConflictException('SAME_HIROTOLI_ACCOUNT');
        await this.requireFreeSlot(request, destination);
      } else {
        const current = await this.auth.findBrowserSession(
          refreshCookie(request, slot),
        );
        if (current) {
          if (current.user.id !== existing?.userId)
            throw new ConflictException('ACCOUNT_SLOT_OCCUPIED');
          return this.returnToApp(response, flow, 'signed-in', current.user.id);
        }
        const alternate = await this.auth.findBrowserSession(
          refreshCookie(request, otherSlot(slot)),
        );
        if (alternate && alternate.user.id === existing?.userId) {
          return this.returnToApp(
            response,
            { ...flow, slot: otherSlot(slot) },
            'signed-in',
            alternate.user.id,
          );
        }
      }
      const result = await this.integrationService.loginWithProfile(
        provider,
        profile,
        {
          ipAddress: request.ip,
          userAgent: request.header('user-agent'),
        },
        purpose === 'add' ? flow.userId : undefined,
      );
      setRefreshCookie(
        response,
        this.config,
        destination,
        result.refreshToken,
        result.refreshExpiresAt,
      );
      return this.returnToApp(
        response,
        { ...flow, slot: destination },
        'signed-in',
        result.user.id,
      );
    } catch (error) {
      const result =
        error instanceof HttpException && EXPECTED_FAILURES.has(error.message)
          ? error.message
          : 'failed';
      return this.returnToApp(response, flow, result);
    }
  }

  private async begin(
    response: Response,
    providerId: string,
    flow: BrowserOAuthFlow,
  ) {
    const provider = this.providerRegistry.getProvider(providerId);
    const proof = randomBytes(32).toString('base64url');
    const { state, challenge } = await this.oauthState.createBrowserFlow(
      provider.id,
      proof,
      flow,
    );
    const url = await provider.getLoginUrl(
      state,
      undefined,
      provider.id === 'google' ? challenge : undefined,
    );
    response.cookie(PROOF_COOKIE, proof, {
      ...sessionCookieOptions(this.config),
      maxAge: 600_000,
    });
    return url;
  }

  private async requireFreeSlot(
    request: Request,
    slot: BrowserOAuthFlow['slot'],
  ) {
    if (await this.auth.findBrowserSession(refreshCookie(request, slot)))
      throw new ConflictException('ACCOUNT_SLOT_OCCUPIED');
  }

  private returnToApp(
    response: Response,
    flow: BrowserOAuthFlow,
    result: string,
    userId?: string,
  ) {
    response.clearCookie(PROOF_COOKIE, { path: '/' });
    const frontend = this.config.getOrThrow<string>('app.frontendBaseUrl');
    const params = new URLSearchParams({ accountResult: result });
    if (result === 'signed-in') {
      const selection =
        'clientState' in flow && flow.clientState && userId
          ? `#${new URLSearchParams({ slot: flow.slot, userId, clientState: flow.clientState })}`
          : '';
      return response.redirect(
        `${frontend}/auth/callback/success?${params}${selection}`,
      );
    }
    if (flow.purpose !== 'login') params.set('section', 'account');
    return response.redirect(
      `${frontend}/${flow.purpose === 'login' ? 'login' : 'settings'}?${params}`,
    );
  }
}
