import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { RedisService } from '@app/core/redis/redis.service';
import type { BrowserSlot } from '@app/modules/auth/browser-session';
import type { LinkProvider } from './providers/oauth-provider.interface';

const OAUTH_STATE_TTL_SECONDS = 600;
const OAUTH_STATE_KEY_PREFIX = 'oauth:state:';

export type BrowserOAuthFlow = { slot: BrowserSlot } & (
  | { purpose: 'login'; clientState?: string }
  | { purpose: 'add'; userId: string; clientState: string }
  | { purpose: 'confirm-link'; userId: string; targetProvider?: LinkProvider }
  | { purpose: 'link'; userId: string; identityId: string }
  | { purpose: 'unlink'; userId: string; identityId: string }
);

export type AdminOAuthFlow = { inviteTokenHash?: string };

@Injectable()
export class OAuthStateService {
  private readonly logger = new Logger(OAuthStateService.name);

  constructor(private readonly redis: RedisService) {}

  async createState(providerId: string): Promise<string> {
    const state = randomBytes(32).toString('base64url');
    const key = this.keyFor(state);

    try {
      await this.redis.connection.set(
        key,
        providerId,
        'EX',
        OAUTH_STATE_TTL_SECONDS,
        'NX',
      );
    } catch (error) {
      this.logger.error(
        'Failed to store OAuth state; failing closed',
        error instanceof Error ? error.stack : undefined,
      );
      throw new UnauthorizedException('OAUTH_STATE_FAILED');
    }

    return state;
  }

  async consumeState(
    providerId: string,
    state: string | undefined,
  ): Promise<void> {
    if (!state) {
      throw new UnauthorizedException('OAUTH_STATE_REQUIRED');
    }

    const key = this.keyFor(state);

    let stored: string | null;
    try {
      stored = await this.redis.connection.getdel(key);
    } catch (error) {
      this.logger.error(
        'Failed to validate OAuth state; failing closed',
        error instanceof Error ? error.stack : undefined,
      );
      throw new UnauthorizedException('OAUTH_STATE_FAILED');
    }

    if (!stored) {
      throw new UnauthorizedException('OAUTH_STATE_INVALID');
    }

    if (stored !== providerId) {
      this.logger.warn(`OAuth state provider mismatch: expected ${providerId}`);
      throw new UnauthorizedException('OAUTH_STATE_INVALID');
    }
  }

  private keyFor(state: string): string {
    return `${OAUTH_STATE_KEY_PREFIX}${state}`;
  }

  async createBrowserFlow(
    provider: string,
    proof: string,
    flow: BrowserOAuthFlow | AdminOAuthFlow,
  ) {
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const key = this.browserKey(provider, state, proof);
    const stored = await this.redis.connection.set(
      key,
      JSON.stringify({ flow, verifier }),
      'EX',
      OAUTH_STATE_TTL_SECONDS,
      'NX',
    );
    if (!stored) throw new UnauthorizedException('OAUTH_STATE_FAILED');
    return {
      state,
      challenge: createHash('sha256').update(verifier).digest('base64url'),
    };
  }

  async consumeBrowserFlow<
    T extends BrowserOAuthFlow | AdminOAuthFlow = BrowserOAuthFlow,
  >(provider: string, state?: string, proof?: string) {
    if (
      typeof state !== 'string' ||
      typeof proof !== 'string' ||
      !/^[\w-]{43}$/.test(state) ||
      !/^[\w-]{43}$/.test(proof)
    ) {
      throw new UnauthorizedException('OAUTH_STATE_INVALID');
    }
    const stored = await this.redis.connection.getdel(
      this.browserKey(provider, state, proof),
    );
    if (!stored) throw new UnauthorizedException('OAUTH_STATE_INVALID');
    return JSON.parse(stored) as { flow: T; verifier: string };
  }

  private browserKey(provider: string, state: string, proof: string) {
    return `oauth:browser:${provider}:${state}:${createHash('sha256').update(proof).digest('base64url')}`;
  }
}
