import { INestApplicationContext, Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { IncomingMessage } from 'http';
import { ServerOptions } from 'socket.io';
import { RedisIoAdapter } from './redis-io.adapter';

jest.mock('ioredis', () => ({ __esModule: true, default: jest.fn() }));

describe('RedisIoAdapter lifecycle', () => {
  afterEach(() => jest.restoreAllMocks());

  function setup(fail = false) {
    const sub = {
      on: jest.fn(),
      connect: jest.fn().mockResolvedValue(undefined),
      disconnect: jest.fn(),
    };
    const pub = {
      ...sub,
      connect: fail
        ? jest.fn().mockRejectedValue(new Error('offline'))
        : jest.fn().mockResolvedValue(undefined),
      disconnect: jest.fn(),
      duplicate: jest.fn().mockReturnValue(sub),
    };
    (Redis as unknown as jest.Mock).mockImplementation(() => pub);
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    return {
      adapter: new RedisIoAdapter({} as INestApplicationContext, [
        'https://app.example',
      ]),
      pub,
      sub,
    };
  }

  it('closes both owned connections on application shutdown', async () => {
    const { adapter, pub, sub } = setup();
    await adapter.connectToRedis('redis://localhost:6379');
    await adapter.dispose();
    expect(pub.disconnect).toHaveBeenCalledTimes(1);
    expect(sub.disconnect).toHaveBeenCalledTimes(1);
  });

  it('stops both clients when startup falls back to local sockets', async () => {
    const { adapter, pub, sub } = setup(true);
    await expect(
      adapter.connectToRedis('redis://localhost:6379'),
    ).resolves.toBeUndefined();
    expect(pub.disconnect).toHaveBeenCalledTimes(1);
    expect(sub.disconnect).toHaveBeenCalledTimes(1);
  });

  it('can dispose before Redis was initialized', async () => {
    const { adapter } = setup();
    await expect(adapter.dispose()).resolves.toBeUndefined();
  });

  it.each([
    ['https://app.example', true],
    ['https://untrusted.example', false],
    ['null', false],
    [undefined, true],
  ])('checks socket handshake origin %s', (origin, allowed) => {
    const { adapter } = setup();
    const create = jest
      .spyOn(IoAdapter.prototype, 'createIOServer')
      .mockReturnValue({});
    adapter.createIOServer(0);
    const options = create.mock.calls[0][1] as Partial<ServerOptions>;
    expect(options.cors).toEqual({
      origin: ['https://app.example'],
      credentials: true,
    });
    const callback = jest.fn();
    options.allowRequest!({ headers: { origin } } as IncomingMessage, callback);
    expect(callback).toHaveBeenCalledWith(null, allowed);
  });
});
