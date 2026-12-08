import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import { randomBytes, randomUUID } from 'crypto';
import { StringValue } from 'ms';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { AccessTokenPayload } from '@app/modules/auth/auth.types';
import type { User } from '@prisma/client';

export type SessionContext = {
  ipAddress?: string;
  userAgent?: string;
};

export type CreatedSession = {
  accessToken: string;
  refreshToken: string;
  refreshExpiresAt: Date;
};

@Injectable()
export class SessionService {
  constructor(
    private readonly config: ConfigService,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  async createSession(
    userId: string,
    context: SessionContext,
    user: Pick<User, 'status' | 'role'>,
    signInProvider?: string | null,
    authIdentityId?: string | null,
  ): Promise<CreatedSession> {
    const sessionId = randomUUID();
    const { refreshToken, refreshTokenHash, expiresAt } =
      await this.refreshCredentials(sessionId);
    const accessToken = await this.signAccessToken(
      userId,
      user,
      sessionId,
      signInProvider,
    );

    await this.prisma.session.create({
      data: {
        id: sessionId,
        userId,
        refreshTokenHash,
        signInProvider,
        authIdentityId,
        ipAddress: context.ipAddress,
        userAgent: context.userAgent,
        expiresAt,
      },
    });

    return { accessToken, refreshToken, refreshExpiresAt: expiresAt };
  }

  async rotateSession(
    session: {
      id: string;
      userId: string;
      refreshTokenHash: string;
      signInProvider: string | null;
    },
    context: SessionContext,
    user: Pick<User, 'status' | 'role'>,
  ): Promise<CreatedSession> {
    const { refreshToken, refreshTokenHash, expiresAt } =
      await this.refreshCredentials(session.id);
    const accessToken = await this.signAccessToken(
      session.userId,
      user,
      session.id,
      session.signInProvider,
    );
    const updated = await this.prisma.session.updateMany({
      where: {
        id: session.id,
        refreshTokenHash: session.refreshTokenHash,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: {
        refreshTokenHash,
        expiresAt,
        ipAddress: context.ipAddress,
        userAgent: context.userAgent,
      },
    });
    if (!updated.count)
      throw new UnauthorizedException('INVALID_REFRESH_TOKEN');
    return { accessToken, refreshToken, refreshExpiresAt: expiresAt };
  }

  private async refreshCredentials(sessionId: string) {
    const refreshToken = `${sessionId}.${randomBytes(48).toString('base64url')}`;
    const refreshTokenHash = await argon2.hash(refreshToken);
    return {
      refreshToken,
      refreshTokenHash,
      expiresAt: this.refreshExpiresAt(),
    };
  }

  private signAccessToken(
    userId: string,
    user: Pick<User, 'status' | 'role'>,
    sessionId: string,
    signInProvider?: string | null,
  ) {
    return this.jwt.signAsync(
      {
        id: userId,
        status: user.status,
        role: user.role,
        sessionId,
        ...(signInProvider ? { signInProvider } : {}),
      } satisfies AccessTokenPayload,
      {
        secret: this.config.getOrThrow<string>('auth.jwtAccessSecret'),
        issuer: this.config.get<string>('auth.jwtIssuer') ?? 'hirotoli-api',
        audience:
          this.config.get<string>('auth.jwtAudience') ?? 'hirotoli-client',
        expiresIn: this.config.getOrThrow<StringValue>('auth.accessTokenTtl'),
      },
    );
  }

  private refreshExpiresAt(): Date {
    const ttl = this.config.getOrThrow<string>('auth.refreshTokenTtl');
    const match = ttl.match(/^(\d+)([dhms])$/);

    if (!match) {
      throw new Error('INVALID_REFRESH_TOKEN_TTL');
    }

    const amount = Number(match[1]);
    const unit = match[2];
    const millisecondsByUnit: Record<string, number> = {
      d: 24 * 60 * 60 * 1000,
      h: 60 * 60 * 1000,
      m: 60 * 1000,
      s: 1000,
    };

    return new Date(Date.now() + amount * millisecondsByUnit[unit]);
  }
}
