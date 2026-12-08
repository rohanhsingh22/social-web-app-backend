import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import type { PrismaService } from '@app/core/prisma/prisma.service';
import { SessionService } from './session.service';

describe('device session refresh rotation', () => {
  it('accepts a refresh secret once while preserving the session identity', async () => {
    const session = {
      id: 'browser-session',
      userId: 'owner',
      refreshTokenHash: 'old-hash',
      signInProvider: 'google',
    };
    let storedHash = session.refreshTokenHash;
    const updateMany = jest.fn(
      async (input: {
        where: { id: string; refreshTokenHash: string };
        data: { refreshTokenHash: string };
      }) => {
        if (input.where.refreshTokenHash !== storedHash) return { count: 0 };
        storedHash = input.data.refreshTokenHash;
        return { count: 1 };
      },
    );
    const config = new ConfigService({
      auth: {
        refreshTokenTtl: '30d',
        accessTokenTtl: '15m',
        jwtAccessSecret: 'unit-test-secret',
      },
    });
    const jwt = new JwtService();
    const sessions = new SessionService(config, jwt, {
      session: { updateMany },
    } as unknown as PrismaService);
    const rotate = () =>
      sessions.rotateSession(session, {}, { status: 'active', role: 'user' });
    const results = await Promise.allSettled([rotate(), rotate()]);
    const accepted = results.filter((result) => result.status === 'fulfilled');

    expect(accepted).toHaveLength(1);
    expect(results).toContainEqual(
      expect.objectContaining({
        status: 'rejected',
        reason: expect.objectContaining({ message: 'INVALID_REFRESH_TOKEN' }),
      }),
    );
    expect(accepted[0].value.refreshToken).toMatch(/^browser-session\./);
    expect(
      await argon2.verify(storedHash, accepted[0].value.refreshToken),
    ).toBe(true);
    expect(jwt.decode(accepted[0].value.accessToken)).toMatchObject({
      id: 'owner',
      sessionId: session.id,
      signInProvider: 'google',
    });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: session.id, revokedAt: null }),
      }),
    );
  });
});
