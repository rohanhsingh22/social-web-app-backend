import { PresenceService } from './presence.service';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { RedisService } from '@app/core/redis/redis.service';

describe('PresenceService', () => {
  const createService = () => {
    const zadd = jest.fn();
    const zrem = jest.fn();
    const zcount = jest.fn();
    const zscore = jest.fn();
    const zremrangebyscore = jest.fn();
    const expire = jest.fn();
    const scan = jest.fn();
    const findUser = jest.fn().mockResolvedValue(null);

    const redis = {
      connection: { zadd, zrem, zcount, zscore, zremrangebyscore, expire, scan },
    } as unknown as RedisService;

    return {
      service: new PresenceService(
        redis,
        { user: { findUnique: findUser } } as unknown as PrismaService,
      ),
      zadd,
      zrem,
      zcount,
      zscore,
      zremrangebyscore,
      expire,
      scan,
      findUser,
    };
  };

  it('marks a user online and sets a presence TTL', async () => {
    const { service, zadd, expire } = createService();

    await service.markOnline('user-id', 'socket-id');

    expect(zadd).toHaveBeenCalledWith(
      'presence:user:user-id',
      expect.any(Number),
      'socket-id',
    );
    expect(expire).toHaveBeenCalledWith('presence:user:user-id', 60);
    expect(zadd).toHaveBeenCalledWith(
      'users:last-seen',
      'GT',
      expect.any(Number),
      'user-id',
    );
  });

  it('records the disconnect time for a tracked socket', async () => {
    const { service, zrem, zadd } = createService();
    zrem.mockResolvedValue(1);

    await service.markOffline('user-id', 'socket-id');

    expect(zrem).toHaveBeenCalledWith('presence:user:user-id', 'socket-id');
    expect(zadd).toHaveBeenCalledWith(
      'users:last-seen',
      'GT',
      expect.any(Number),
      'user-id',
    );
  });

  it('does not change last seen on a repeated disconnect', async () => {
    const { service, zrem, zadd } = createService();
    zrem.mockResolvedValue(0);
    await service.markOffline('user-id', 'socket-id');
    expect(zadd).not.toHaveBeenCalled();
  });

  it('reports offline time up to a week and preserves unknown durations', async () => {
    const { service, zscore } = createService();
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    const week = 7 * 24 * 60 * 60;
    zscore
      .mockResolvedValueOnce(String(now - 120_000))
      .mockResolvedValueOnce(String(now - 2 * week * 1000))
      .mockResolvedValueOnce(null);
    try {
      await expect(service.offlineForSeconds('recent-id')).resolves.toBe(120);
      await expect(service.offlineForSeconds('older-id')).resolves.toBe(week);
      await expect(service.offlineForSeconds('unknown-id')).resolves.toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it('uses and caches the latest session when presence history is missing', async () => {
    const { service, findUser, zscore, zadd } = createService();
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    const latestSession = now - 2 * 60 * 60 * 1000;
    zscore.mockResolvedValue(null);
    findUser.mockResolvedValue({
      lastLoginAt: new Date(now - 24 * 60 * 60 * 1000),
      sessions: [{ createdAt: new Date(latestSession) }],
    });

    try {
      await expect(service.offlineForSeconds('existing-id')).resolves.toBe(7200);
      expect(zadd).toHaveBeenCalledWith(
        'users:last-seen',
        'GT',
        latestSession,
        'existing-id',
      );
    } finally {
      clock.mockRestore();
    }
  });

  it('tracks channel membership via zset', async () => {
    const { service, zadd, zrem, expire } = createService();

    await service.joinChannel('channel-id', 'user-id');
    await service.leaveChannel('channel-id', 'user-id');

    expect(zadd).toHaveBeenCalledWith(
      'presence:channel:channel-id',
      expect.any(Number),
      'user-id',
    );
    expect(expire).toHaveBeenCalledWith('presence:channel:channel-id', 60);
    expect(zrem).toHaveBeenCalledWith('presence:channel:channel-id', 'user-id');
  });

  it('returns the online count for a channel', async () => {
    const { service, zcount } = createService();
    zcount.mockResolvedValue(5);

    await expect(service.onlineCount('channel-id')).resolves.toBe(5);
    expect(zcount).toHaveBeenCalledWith(
      'presence:channel:channel-id',
      expect.any(Number),
      '+inf',
    );
  });

  it('reports whether a user is online', async () => {
    const { service, zcount } = createService();
    zcount.mockResolvedValue(1);

    await expect(service.isUserOnline('user-id')).resolves.toBe(true);
  });

  it('sweeps stale presence entries across all presence keys', async () => {
    const { service, scan, zremrangebyscore } = createService();
    scan
      .mockResolvedValueOnce(['0', ['presence:user:a', 'presence:channel:b']]);

    await service.sweepStale();

    expect(scan).toHaveBeenCalledWith(
      '0',
      'MATCH',
      'presence:*',
      'COUNT',
      100,
    );
    expect(zremrangebyscore).toHaveBeenCalledTimes(2);
  });
});
