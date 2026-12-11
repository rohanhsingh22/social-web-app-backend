import { RealtimeRateLimitService } from './realtime-rate-limit.service';
import { RedisService } from '@app/core/redis/redis.service';

describe('RealtimeRateLimitService', () => {
  it.each([null, []])(
    'fails closed when Redis aborts the transaction: %p',
    async (result) => {
      const { service, exec } = createService();
      exec.mockResolvedValue(result);
      await expect(service.checkDirectMessage('user-id')).rejects.toThrow(
        'RATE_LIMIT_UNAVAILABLE',
      );
    },
  );

  const createService = () => {
    const incr = jest.fn();
    const expire = jest.fn();
    const pttl = jest.fn();
    const exec = jest.fn();
    const chain = { incr, expire, pttl, exec };

    incr.mockReturnValue(chain);
    expire.mockReturnValue(chain);
    pttl.mockReturnValue(chain);

    const redis = {
      connection: { multi: jest.fn().mockReturnValue(chain) },
    } as unknown as RedisService;

    return {
      service: new RealtimeRateLimitService(redis),
      exec,
      incr,
      expire,
    };
  };

  it('allows messages within the user and channel limits', async () => {
    const { service, exec } = createService();
    exec
      .mockResolvedValueOnce([
        [null, 1],
        [null, 1],
        [null, 5000],
      ])
      .mockResolvedValueOnce([
        [null, 1],
        [null, 1],
        [null, 1000],
      ]);

    await expect(
      service.checkChannelMessage('user-id', 'channel-id'),
    ).resolves.toEqual({ allowed: true });
  });

  it('blocks messages over the per-user rate limit', async () => {
    const { service, exec } = createService();
    exec.mockResolvedValue([
      [null, 2],
      [null, 1],
      [null, 4100],
    ]);

    await expect(
      service.checkChannelMessage('user-id', 'channel-id'),
    ).resolves.toEqual({
      allowed: false,
      retryAfterMs: 4100,
    });
  });

  it('blocks messages over the per-channel rate limit', async () => {
    const { service, exec } = createService();
    exec
      .mockResolvedValueOnce([
        [null, 1],
        [null, 1],
        [null, 5000],
      ])
      .mockResolvedValueOnce([
        [null, 31],
        [null, 1],
        [null, 1000],
      ]);

    await expect(
      service.checkChannelMessage('user-id', 'channel-id'),
    ).resolves.toEqual({
      allowed: false,
      retryAfterMs: 1000,
    });
  });

  it('shares the five-second per-user limit across channel chat and DMs', async () => {
    const { service, exec, incr, expire } = createService();
    exec
      .mockResolvedValueOnce([
        [null, 1],
        [null, 1],
        [null, 5000],
      ])
      .mockResolvedValueOnce([
        [null, 1],
        [null, 1],
        [null, 1000],
      ])
      .mockResolvedValueOnce([
        [null, 2],
        [null, 0],
        [null, 4200],
      ]);
    await expect(
      service.checkChannelMessage('user-id', 'channel-id'),
    ).resolves.toEqual({ allowed: true });
    await expect(service.checkDirectMessage('user-id')).resolves.toEqual({
      allowed: false,
      retryAfterMs: 4200,
    });
    expect(incr).toHaveBeenNthCalledWith(1, 'ratelimit:message:user:user-id:5');
    expect(incr).toHaveBeenNthCalledWith(3, 'ratelimit:message:user:user-id:5');
    expect(expire).toHaveBeenNthCalledWith(
      3,
      'ratelimit:message:user:user-id:5',
      5,
      'NX',
    );
  });
});
