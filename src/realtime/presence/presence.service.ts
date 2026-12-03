import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { RedisService } from '@app/core/redis/redis.service';

const PRESENCE_TTL_SECONDS = 60;
const MAX_OFFLINE_SECONDS = 7 * 24 * 60 * 60;
const SWEEP_SCAN_BATCH = 100;
// Keep one timestamp per user outside the sweep for live socket keys.
const LAST_SEEN_KEY = 'users:last-seen';

@Injectable()
export class PresenceService {
  private readonly logger = new Logger(PresenceService.name);

  constructor(
    private readonly redis: RedisService,
    private readonly prisma: PrismaService,
  ) {}

  async markOnline(userId: string, socketId: string): Promise<void> {
    await this.refreshSocket(userId, socketId);
  }

  async markOffline(userId: string, socketId: string): Promise<void> {
    const client = this.redis.connection;
    const now = Date.now();
    const removed = await client.zrem(this.userKey(userId), socketId);
    if (removed) {
      await client.zadd(LAST_SEEN_KEY, 'GT', now, userId);
    }
  }

  async refreshSocket(userId: string, socketId: string): Promise<void> {
    const client = this.redis.connection;
    const now = Date.now();

    await client.zadd(this.userKey(userId), now, socketId);
    await client.expire(this.userKey(userId), PRESENCE_TTL_SECONDS);
    await client.zadd(LAST_SEEN_KEY, 'GT', now, userId);
  }

  async joinChannel(channelId: string, userId: string): Promise<void> {
    await this.refreshChannel(channelId, userId);
  }

  async leaveChannel(channelId: string, userId: string): Promise<void> {
    await this.redis.connection.zrem(this.channelKey(channelId), userId);
  }

  async refreshChannel(channelId: string, userId: string): Promise<void> {
    const client = this.redis.connection;
    const now = Date.now();

    await client.zadd(this.channelKey(channelId), now, userId);
    await client.expire(this.channelKey(channelId), PRESENCE_TTL_SECONDS);
  }

  async onlineCount(channelId: string): Promise<number> {
    return this.redis.connection.zcount(
      this.channelKey(channelId),
      this.cutoffScore(),
      '+inf',
    );
  }

  async isUserOnline(userId: string): Promise<boolean> {
    const count = await this.redis.connection.zcount(
      this.userKey(userId),
      this.cutoffScore(),
      '+inf',
    );

    return count > 0;
  }

  async offlineForSeconds(userId: string): Promise<number | null> {
    const client = this.redis.connection;
    const score = await client.zscore(LAST_SEEN_KEY, userId);
    let lastSeen = score === null ? null : Number(score);
    if (lastSeen === null) {
      // Older accounts may have no Redis timestamp. Session issuance includes
      // token refreshes, so use it as the last recorded activity in that case.
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: {
          lastLoginAt: true,
          sessions: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { createdAt: true },
          },
        },
      });
      const latestActivity = Math.max(
        user?.lastLoginAt?.getTime() ?? 0,
        user?.sessions[0]?.createdAt.getTime() ?? 0,
      );
      if (!latestActivity) return null;
      // GT lets an incoming heartbeat take precedence over this fallback.
      await client.zadd(LAST_SEEN_KEY, 'GT', latestActivity, userId);
      lastSeen = latestActivity;
    }
    return Math.min(
      MAX_OFFLINE_SECONDS,
      Math.max(0, Math.floor((Date.now() - lastSeen) / 1000)),
    );
  }

  async sweepStale(): Promise<void> {
    const client = this.redis.connection;
    const cutoff = this.cutoffScore();
    let cursor = '0';

    do {
      const [nextCursor, keys] = await client.scan(
        cursor,
        'MATCH',
        'presence:*',
        'COUNT',
        SWEEP_SCAN_BATCH,
      );

      cursor = nextCursor;

      await Promise.all(
        keys.map((key) => client.zremrangebyscore(key, '-inf', cutoff)),
      );
    } while (cursor !== '0');
  }

  private cutoffScore(): number {
    return Date.now() - PRESENCE_TTL_SECONDS * 1000;
  }

  private userKey(userId: string): string {
    return `presence:user:${userId}`;
  }

  private channelKey(channelId: string): string {
    return `presence:channel:${channelId}`;
  }
}
