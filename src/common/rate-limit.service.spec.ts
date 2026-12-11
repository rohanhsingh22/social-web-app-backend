import { HttpException, Logger } from '@nestjs/common';
import { RedisService } from '@app/core/redis/redis.service';
import { RateLimitService } from './rate-limit.service';

describe('RateLimitService', () => {
  afterEach(() => jest.restoreAllMocks());
  function setup(result: unknown) {
    const chain = {
      incr: jest.fn().mockReturnThis(),
      expire: jest.fn().mockReturnThis(),
      ttl: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue(result),
    };
    const service = new RateLimitService({
      connection: { multi: () => chain },
    } as unknown as RedisService);
    return { service, chain };
  }

  it('allows requests within the fixed window without extending it', async () => {
    const { service, chain } = setup([
      [null, 1],
      [null, 0],
      [null, 4],
    ]);
    await expect(service.assertAllowed('key', 2, 5)).resolves.toBeUndefined();
    expect(chain.expire).toHaveBeenCalledWith('key', 5, 'NX');
  });

  it('returns the remaining window when the limit is exceeded', async () => {
    const { service } = setup([
      [null, 3],
      [null, 0],
      [null, 4],
    ]);
    try {
      await service.assertAllowed('key', 2, 5);
      throw new Error('Expected rate limit rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(429);
      expect((error as HttpException).getResponse()).toEqual({
        message: 'RATE_LIMITED',
        retryAfterMs: 4000,
      });
    }
  });

  it.each([
    null,
    [],
    [
      [null, 1],
      [new Error('expiry failed'), null],
      [null, -1],
    ],
  ])(
    'fails closed for incomplete or failed transactions: %p',
    async (result) => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const { service } = setup(result);
      await expect(service.assertAllowed('key', 2, 5)).rejects.toThrow(
        'RATE_LIMIT_UNAVAILABLE',
      );
    },
  );
});
