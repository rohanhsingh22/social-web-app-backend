import { UnauthorizedException } from '@nestjs/common';
import { RedisService } from '@app/core/redis/redis.service';
import { OAuthStateService } from './oauth-state.service';
import { createHash } from 'crypto';

describe('OAuthStateService', () => {
  const createService = () => {
    const connection = {
      set: jest.fn().mockResolvedValue('OK'),
      getdel: jest.fn(),
    };
    const redis = {
      connection,
    } as unknown as RedisService;

    return {
      service: new OAuthStateService(redis),
      connection,
    };
  };

  it('creates a state key with short TTL', async () => {
    const { service, connection } = createService();

    const state = await service.createState('google');

    expect(state).toHaveLength(43);
    expect(connection.set).toHaveBeenCalledWith(
      `oauth:state:${state}`,
      'google',
      'EX',
      600,
      'NX',
    );
  });

  it('consumes a valid state exactly once', async () => {
    const { service, connection } = createService();
    connection.getdel.mockResolvedValue('google');

    await expect(
      service.consumeState('google', 'state-value'),
    ).resolves.toBeUndefined();
    expect(connection.getdel).toHaveBeenCalledWith(
      'oauth:state:state-value',
    );
  });

  it('rejects missing state', async () => {
    const { service } = createService();

    await expect(service.consumeState('google', undefined)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('rejects expired or reused state', async () => {
    const { service, connection } = createService();
    connection.getdel.mockResolvedValue(null);

    await expect(
      service.consumeState('google', 'state-value'),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('rejects provider mismatch', async () => {
    const { service, connection } = createService();
    connection.getdel.mockResolvedValue('facebook');

    await expect(
      service.consumeState('google', 'state-value'),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('binds account OAuth state to the provider and browser and consumes it once', async () => {
    const { service, connection } = createService();
    const data = new Map<string, string>();
    connection.set.mockImplementation(async (key: string, value: string) => { data.set(key, value); return 'OK'; });
    connection.getdel.mockImplementation(async (key: string) => {
      const value = data.get(key);
      data.delete(key);
      return value ?? null;
    });
    const proof = 'a'.repeat(43);
    const flow = { purpose: 'link', slot: 'secondary', userId: 'owner', identityId: 'confirmed' } as const;
    const { state, challenge } = await service.createBrowserFlow('google', proof, flow);

    await expect(service.consumeBrowserFlow('google', state, 'b'.repeat(43))).rejects.toThrow('OAUTH_STATE_INVALID');
    await expect(service.consumeBrowserFlow('facebook', state, proof)).rejects.toThrow('OAUTH_STATE_INVALID');
    const result = await service.consumeBrowserFlow('google', state, proof);
    expect(result.flow).toEqual(flow);
    expect(createHash('sha256').update(result.verifier).digest('base64url')).toBe(challenge);
    await expect(service.consumeBrowserFlow('google', state, proof)).rejects.toThrow('OAUTH_STATE_INVALID');
  });
});
