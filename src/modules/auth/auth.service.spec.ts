import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { SessionService } from '@app/core/session/session.service';
import { AuthService } from './auth.service';

describe('AuthService', () => {
  const createService = () => {
    const configGet = jest.fn();
    const configGetOrThrow = jest.fn();
    const signAsync = jest.fn();
    const verifyAsync = jest.fn();
    const decode = jest.fn();
    const transaction = jest.fn();
    const sessionFindUnique = jest.fn();
    const sessionFindFirst = jest.fn();
    const sessionUpdateMany = jest.fn();
    const updateManyAndReturn = jest.fn();
    const userFindUnique = jest.fn();

    const config = {
      get: configGet,
      getOrThrow: configGetOrThrow,
    } as unknown as ConfigService;
    const jwt = { decode, signAsync, verifyAsync } as unknown as JwtService;
    const prisma = {
      $transaction: transaction,
      session: {
        findUnique: sessionFindUnique,
        findFirst: sessionFindFirst,
        updateMany: sessionUpdateMany,
        updateManyAndReturn,
      },
      user: { findUnique: userFindUnique },
    } as unknown as PrismaService;
    const sessionService = {
      rotateSession: jest.fn().mockResolvedValue({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        refreshExpiresAt: new Date('2026-06-01T00:00:00.000Z'),
      }),
    } as unknown as SessionService;

    const service = new AuthService(config, jwt, prisma, sessionService);

    return {
      service,
      configGet,
      signAsync,
      verifyAsync,
      decode,
      transaction,
      sessionFindUnique,
      sessionFindFirst,
      sessionUpdateMany,
      updateManyAndReturn,
      userFindUnique,
      sessionService,
    };
  };

  const VALID_SESSION_ID = '123e4567-e89b-12d3-a456-426614174000';
  const VALID_SECRET = `${'A'.repeat(64)}`;
  const VALID_REFRESH_TOKEN = `${VALID_SESSION_ID}.${VALID_SECRET}`;

  it('revokes only sessions owned by the signed-in user and excludes the current device', async () => {
    const { service, decode, sessionFindFirst, updateManyAndReturn } = createService();
    decode.mockReturnValue({ id: 'user-1', sessionId: VALID_SESSION_ID });
    sessionFindFirst.mockResolvedValue({ id: VALID_SESSION_ID });
    updateManyAndReturn.mockResolvedValue([{ id: 'other-session' }]);

    await expect(service.revokeSessions('user-1', 'Bearer token', VALID_SESSION_ID))
      .rejects.toThrow('USE_LOGOUT_FOR_CURRENT_SESSION');
    expect(updateManyAndReturn).not.toHaveBeenCalled();

    await service.revokeSessions('user-1', 'Bearer token');
    expect(updateManyAndReturn).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ userId: 'user-1', id: { not: VALID_SESSION_ID } }),
    }));
  });

  it('requires the deletion refresh cookie to belong to the authenticated bearer session', async () => {
    const { service, decode, sessionFindFirst } = createService();
    decode.mockReturnValue({ id: 'user-1', sessionId: 'a-different-session' });
    await expect(service.verifyDeletionSession('user-1', 'Bearer access-token', VALID_REFRESH_TOKEN))
      .rejects.toThrow('ACCOUNT_DELETION_REAUTH_REQUIRED');
    expect(sessionFindFirst).not.toHaveBeenCalled();

    decode.mockReturnValue({ id: 'user-1', sessionId: VALID_SESSION_ID });
    sessionFindFirst.mockResolvedValue({ refreshTokenHash: await argon2.hash(VALID_REFRESH_TOKEN) });
    await expect(service.verifyDeletionSession('user-1', 'Bearer access-token', VALID_REFRESH_TOKEN))
      .resolves.toBe(VALID_SESSION_ID);
  });

  it.each(['google', 'facebook', null])(
    'preserves the recorded sign-in provider (%s) when refreshing a session',
    async (signInProvider) => {
      const { service, sessionFindUnique, sessionService } =
        createService();
      const user = { id: 'user-1', status: 'active', role: 'user' };
      sessionFindUnique.mockResolvedValue({
        id: VALID_SESSION_ID,
        userId: user.id,
        user,
        revokedAt: null,
        expiresAt: new Date('2099-01-01T00:00:00.000Z'),
        refreshTokenHash: await argon2.hash(VALID_REFRESH_TOKEN),
        signInProvider,
      });

      await expect(
        service.refresh(VALID_REFRESH_TOKEN, {}),
      ).resolves.toMatchObject({
        user,
        signInProvider,
        accessToken: 'access-token',
      });
      expect(sessionService.rotateSession).toHaveBeenCalledWith(
        expect.objectContaining({ id: VALID_SESSION_ID, userId: user.id, signInProvider }),
        {},
        { status: 'active', role: 'user' },
      );
    },
  );

  it('revokes a session on logout', async () => {
    const { service, sessionFindUnique, sessionUpdateMany } = createService();
    const refreshTokenHash = await argon2.hash(VALID_REFRESH_TOKEN);
    sessionFindUnique.mockResolvedValue({ refreshTokenHash, expiresAt: new Date('2099-01-01'), user: { id: 'owner', status: 'active' } });
    sessionUpdateMany.mockResolvedValue({ count: 1 });

    await service.logout(VALID_REFRESH_TOKEN);

    expect(sessionUpdateMany).toHaveBeenCalledWith({
      where: { id: VALID_SESSION_ID, refreshTokenHash, revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
  });

  it('does not refresh or log out a replacement account from a stale tab', async () => {
    const { service, sessionFindUnique, sessionUpdateMany, sessionService } = createService();
    sessionFindUnique.mockResolvedValue({
      id: VALID_SESSION_ID, userId: 'replacement', expiresAt: new Date('2099-01-01'),
      refreshTokenHash: await argon2.hash(VALID_REFRESH_TOKEN), user: { id: 'replacement', status: 'active' },
    });
    await expect(service.refresh(VALID_REFRESH_TOKEN, {}, 'original')).rejects.toThrow('SESSION_EXPIRED');
    await expect(service.logout(VALID_REFRESH_TOKEN, 'original')).rejects.toThrow('SESSION_EXPIRED');
    expect(sessionService.rotateSession).not.toHaveBeenCalled();
    expect(sessionUpdateMany).not.toHaveBeenCalled();
  });

  it('ignores malformed refresh tokens on logout', async () => {
    const { service, sessionUpdateMany } = createService();

    await service.logout('not-a-valid-token');

    expect(sessionUpdateMany).not.toHaveBeenCalled();
  });

  it('rejects malformed refresh tokens before hitting the database', async () => {
    const { service, sessionFindUnique } = createService();

    await expect(service.refresh('garbage', { })).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(
      service.refresh('short.secret', { }),
    ).rejects.toThrow(UnauthorizedException);
    expect(sessionFindUnique).not.toHaveBeenCalled();
  });

  it('returns the current user with profile', async () => {
    const { service, userFindUnique } = createService();
    userFindUnique.mockResolvedValue({ id: 'user-1' });

    await expect(service.getMe('user-1')).resolves.toEqual({ id: 'user-1' });
    expect(userFindUnique).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      include: {
        profile: {
          omit: { languages: true, interests: true },
          include: {
            toli: { select: { id: true, name: true } },
          },
        },
      },
    });
  });

  it('returns an authenticated user for a valid session', async () => {
    const { service, verifyAsync, sessionFindUnique } = createService();
    verifyAsync.mockResolvedValue({ id: 'user-1', sessionId: 'session-1' });
    sessionFindUnique.mockResolvedValue({
      revokedAt: null,
      expiresAt: new Date('2099-01-01T00:00:00.000Z'),
      user: { id: 'user-1', status: 'active', role: 'user' },
    });

    await expect(service.verifyAccessToken('access-token')).resolves.toEqual({
      id: 'user-1',
      status: 'active',
      role: 'user',
    });
  });

  it('throws when the access token session has expired', async () => {
    const { service, verifyAsync, sessionFindUnique } = createService();
    verifyAsync.mockResolvedValue({ id: 'user-1', sessionId: 'session-1' });
    sessionFindUnique.mockResolvedValue(null);

    await expect(service.verifyAccessToken('access-token')).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('maps an unexpected token error to INVALID_ACCESS_TOKEN', async () => {
    const { service, verifyAsync } = createService();
    verifyAsync.mockRejectedValue(new Error('bad token'));

    await expect(service.verifyAccessToken('access-token')).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('returns cached auth without DB on cache hit', async () => {
    const { service, verifyAsync, sessionFindUnique } = createService();
    const redisGet = jest.fn().mockResolvedValue(
      JSON.stringify({
        userId: 'user-1',
        status: 'active',
        role: 'user',
        expiresAt: new Date('2099-01-01T00:00:00.000Z').toISOString(),
      }),
    );
    const redisService = {
      connection: { get: redisGet, set: jest.fn(), del: jest.fn() },
    };
    const config = {
      get: jest.fn(),
      getOrThrow: jest.fn(),
    } as unknown as ConfigService;
    const jwt = { verifyAsync } as unknown as JwtService;
    const prisma = {
      session: { findUnique: sessionFindUnique },
    } as unknown as PrismaService;
    const sessionService = {} as unknown as SessionService;
    const cachedService = new AuthService(
      config,
      jwt,
      prisma,
      sessionService,
      redisService as never,
    );
    verifyAsync.mockResolvedValue({
      id: 'user-1',
      sessionId: 'session-1',
      signInProvider: 'google',
    });
    const expected = {
      id: 'user-1',
      status: 'active',
      role: 'user',
      signInProvider: 'google',
    };

    await expect(cachedService.verifyAccessToken('access-token')).resolves.toEqual(
      expected,
    );
    await expect(cachedService.verifyAccessToken('access-token')).resolves.toEqual(
      expected,
    );
    expect(redisGet).toHaveBeenCalledTimes(1);
    expect(sessionFindUnique).not.toHaveBeenCalled();
    expect(service).toBeDefined();
  });

  it('falls back to DB when Redis fails', async () => {
    const { verifyAsync, sessionFindUnique } = createService();
    const redisService = {
      connection: {
        get: jest.fn().mockRejectedValue(new Error('redis down')),
        set: jest.fn().mockRejectedValue(new Error('redis down')),
        del: jest.fn(),
      },
    };
    const config = {
      get: jest.fn(),
      getOrThrow: jest.fn(),
    } as unknown as ConfigService;
    const jwt = { verifyAsync } as unknown as JwtService;
    const prisma = {
      session: { findUnique: sessionFindUnique },
    } as unknown as PrismaService;
    const fallbackService = new AuthService(
      config,
      jwt,
      prisma,
      {} as unknown as SessionService,
      redisService as never,
    );
    verifyAsync.mockResolvedValue({ id: 'user-1', sessionId: 'session-1' });
    sessionFindUnique.mockResolvedValue({
      id: 'session-1',
      revokedAt: null,
      expiresAt: new Date('2099-01-01T00:00:00.000Z'),
      user: { id: 'user-1', status: 'active', role: 'user' },
    });

    await expect(
      fallbackService.verifyAccessToken('access-token'),
    ).resolves.toEqual({ id: 'user-1', status: 'active', role: 'user' });
    expect(sessionFindUnique).toHaveBeenCalled();
  });

  it('drops cached auth on logout so the old token fails closed', async () => {
    const { verifyAsync, sessionFindUnique, sessionUpdateMany } = createService();
    const redisDel = jest.fn().mockResolvedValue(1);
    const redisService = {
      connection: {
        get: jest.fn().mockResolvedValue(null),
        set: jest.fn().mockResolvedValue('OK'),
        del: redisDel,
      },
    };
    const config = {
      get: jest.fn(),
      getOrThrow: jest.fn(),
    } as unknown as ConfigService;
    const prisma = {
      session: {
        findUnique: sessionFindUnique,
        updateMany: sessionUpdateMany,
      },
    } as unknown as PrismaService;
    const cachedService = new AuthService(
      config,
      { verifyAsync } as unknown as JwtService,
      prisma,
      {} as unknown as SessionService,
      redisService as never,
    );
    verifyAsync.mockResolvedValue({
      id: 'user-1',
      sessionId: VALID_SESSION_ID,
    });
    sessionFindUnique.mockResolvedValue({
      id: VALID_SESSION_ID,
      revokedAt: null,
      expiresAt: new Date('2099-01-01T00:00:00.000Z'),
      refreshTokenHash: await argon2.hash(VALID_REFRESH_TOKEN),
      user: { id: 'user-1', status: 'active', role: 'user' },
    });
    sessionUpdateMany.mockResolvedValue({ count: 1 });

    // First verify populates L1+L2; logout must evict both.
    await expect(
      cachedService.verifyAccessToken('access-token'),
    ).resolves.toEqual({ id: 'user-1', status: 'active', role: 'user' });
    await cachedService.logout(VALID_REFRESH_TOKEN);
    expect(redisDel).toHaveBeenCalledWith(
      `auth:session:${VALID_SESSION_ID}`,
    );

    // L1 is gone: the next verify goes back to Redis/DB instead of the
    // in-process entry.
    sessionFindUnique.mockClear();
    await expect(
      cachedService.verifyAccessToken('access-token'),
    ).resolves.toEqual({ id: 'user-1', status: 'active', role: 'user' });
    expect(sessionFindUnique).toHaveBeenCalled();
  });

  it('rejects banned users from cache', async () => {
    const { verifyAsync } = createService();
    const redisService = {
      connection: {
        get: jest.fn().mockResolvedValue(
          JSON.stringify({
            userId: 'user-1',
            status: 'banned',
            role: 'user',
            expiresAt: new Date('2099-01-01T00:00:00.000Z').toISOString(),
          }),
        ),
        set: jest.fn(),
        del: jest.fn(),
      },
    };
    const config = {
      get: jest.fn(),
      getOrThrow: jest.fn(),
    } as unknown as ConfigService;
    const cachedService = new AuthService(
      config,
      { verifyAsync } as unknown as JwtService,
      {} as unknown as PrismaService,
      {} as unknown as SessionService,
      redisService as never,
    );
    verifyAsync.mockResolvedValue({ id: 'user-1', sessionId: 'session-1' });

    await expect(
      cachedService.verifyAccessToken('access-token'),
    ).rejects.toThrow('ACCOUNT_NOT_ALLOWED');
  });
});
