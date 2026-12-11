import { Injectable, Logger } from "@nestjs/common";
import { RedisService } from "@app/core/redis/redis.service";

type RateLimitWindow = {
  limit: number;
  windowSeconds: number;
};

export type RateLimitResult =
  | { allowed: true }
  | { allowed: false; retryAfterMs: number };

const MESSAGE_WINDOW: RateLimitWindow[] = [{ limit: 1, windowSeconds: 5 }];

const PER_CHANNEL_WINDOWS: RateLimitWindow[] = [
  { limit: 30, windowSeconds: 1 },
];
const REACTION_WINDOWS: RateLimitWindow[] = [{ limit: 30, windowSeconds: 60 }];

@Injectable()
export class RealtimeRateLimitService {
  private readonly logger = new Logger(RealtimeRateLimitService.name);

  constructor(private readonly redis: RedisService) {}

  async checkChannelMessage(
    userId: string,
    channelId: string,
  ): Promise<RateLimitResult> {
    const userLimit = await this.checkMessage(userId);

    if (!userLimit.allowed) {
      return userLimit;
    }

    return this.checkWindows(
      `ratelimit:channel:global:${channelId}`,
      PER_CHANNEL_WINDOWS,
    );
  }

  async checkDirectMessage(userId: string): Promise<RateLimitResult> {
    return this.checkMessage(userId);
  }

  checkChannelReaction(userId: string): Promise<RateLimitResult> {
    return this.checkWindows(
      `ratelimit:channel:reaction:${userId}`,
      REACTION_WINDOWS,
    );
  }

  private checkMessage(userId: string): Promise<RateLimitResult> {
    return this.checkWindows(
      `ratelimit:message:user:${userId}`,
      MESSAGE_WINDOW,
    );
  }

  private async checkWindows(
    baseKey: string,
    windows: RateLimitWindow[],
  ): Promise<RateLimitResult> {
    for (const window of windows) {
      const key = `${baseKey}:${window.windowSeconds}`;
      const results = await this.redis.connection
        .multi()
        .incr(key)
        .expire(key, window.windowSeconds, "NX")
        .pttl(key)
        .exec();

      if (!results || results.length !== 3) {
        throw new Error("RATE_LIMIT_UNAVAILABLE");
      }
      const [[incrError, countResult], [expiryError], [ttlError, ttlResult]] =
        results;

      if (incrError) {
        this.logger.error(
          `Rate limit incr failed for ${key}`,
          incrError instanceof Error ? incrError.stack : undefined,
        );
        throw incrError;
      }

      if (ttlError || expiryError) {
        this.logger.error(
          `Rate limit ttl failed for ${key}`,
          (ttlError ?? expiryError)?.stack,
        );
        throw ttlError ?? expiryError;
      }

      const count = Number(countResult);

      if (count > window.limit) {
        const ttl = Number(ttlResult);
        return {
          allowed: false,
          retryAfterMs:
            ttl >= 0 ? Math.max(1, ttl) : window.windowSeconds * 1000,
        };
      }
    }

    return { allowed: true };
  }
}
