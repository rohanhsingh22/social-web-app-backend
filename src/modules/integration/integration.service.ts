import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomBytes, randomUUID } from 'crypto';
import { generatePublicUserId } from '@app/common/public-user-id';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { SessionService, SessionContext } from '@app/core/session/session.service';
import { ProviderRegistry } from './providers/provider.registry';
import { LinkProvider, NormalizedProfile, ProviderInfo } from './providers/oauth-provider.interface';

const PUBLIC_USER_ID_CREATE_ATTEMPTS = 5;

type LoginResult = {
  user: {
    id: string;
    status: string;
    role: string;
    profile: {
      username: string;
      displayName: string;
      avatarUrl: string | null;
    } | null;
  };
  accessToken: string;
  refreshToken: string;
  refreshExpiresAt: Date;
};

@Injectable()
export class IntegrationService {
  private readonly logger = new Logger(IntegrationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessionService: SessionService,
    private readonly providerRegistry: ProviderRegistry,
  ) {}

  getAvailableProviders(): ProviderInfo[] {
    return this.providerRegistry.getAvailableProviders();
  }

  async profileFromCode(providerId: string, code: string, verifier?: string) {
    const provider = this.providerRegistry.getProvider(providerId);
    const accessToken = await provider.exchangeCode(code, undefined, provider.id === 'google' ? verifier : undefined);
    return provider.fetchProfile(accessToken);
  }

  async loginWithProfile(providerId: string, profile: NormalizedProfile, context: SessionContext, differentFromUserId?: string): Promise<LoginResult> {
    const { user, identityId } = await this.upsertUser(providerId, profile);

    if (user.status === 'banned' || user.status === 'deleted') {
      throw new ForbiddenException('ACCOUNT_NOT_ALLOWED');
    }
    if (user.id === differentFromUserId) throw new ConflictException('SAME_HIROTOLI_ACCOUNT');

    const tokens = await this.sessionService.createSession(
      user.id,
      context,
      {
        status: user.status,
        role: user.role,
      },
      providerId,
      identityId,
    );

    return {
      user,
      ...tokens,
    };
  }

  async linkedSignIns(userId: string) {
    return this.prisma.authIdentity.findMany({
      where: { userId },
      select: { id: true, provider: true, providerEmail: true, providerDisplayName: true, isAdditional: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  async identityOwner(provider: string, providerUserId: string) {
    return this.prisma.authIdentity.findUnique({
      where: { provider_providerUserId: { provider, providerUserId } },
      select: { id: true, userId: true },
    });
  }

  async linkSignIn(userId: string, provider: LinkProvider, profile: NormalizedProfile, verifiedIdentityId: string) {
    if (provider === 'google' && (!profile.email || !profile.emailVerified)) {
      throw new ForbiddenException('VERIFIED_GOOGLE_EMAIL_REQUIRED');
    }
    try {
      await this.prisma.$transaction(async (tx) => {
        await this.lockAllowedUser(tx, userId);
        const verified = await tx.authIdentity.findFirst({ where: { id: verifiedIdentityId, userId }, select: { id: true } });
        if (!verified) throw new ForbiddenException('CONFIRM_EXISTING_SIGN_IN');
        const existing = await tx.authIdentity.findUnique({
          where: { provider_providerUserId: { provider, providerUserId: profile.providerUserId } },
          select: { userId: true },
        });
        if (existing?.userId === userId) throw new ConflictException('SIGN_IN_ALREADY_LINKED');
        if (existing) throw new ConflictException('SIGN_IN_IN_USE');
        await tx.authIdentity.create({ data: {
          userId, provider, providerUserId: profile.providerUserId,
          providerEmail: profile.email, providerDisplayName: profile.displayName, isAdditional: true,
        } });
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('SIGN_IN_IN_USE');
      }
      throw error;
    }
  }

  async unlinkSignIn(userId: string, identityId: string, verifiedIdentityId: string) {
    if (identityId === verifiedIdentityId) throw new ForbiddenException('USE_ANOTHER_SIGN_IN');
    return this.prisma.$transaction(async (tx) => {
      await this.lockAllowedUser(tx, userId);
      const verified = await tx.authIdentity.findFirst({ where: { id: verifiedIdentityId, userId } });
      if (!verified) throw new ForbiddenException('CONFIRM_EXISTING_SIGN_IN');
      const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM auth_identities
        WHERE id = ${identityId}::uuid AND user_id = ${userId}::uuid AND is_additional FOR UPDATE`;
      if (!locked.length) throw new ForbiddenException('SIGN_IN_CANNOT_BE_REMOVED');
      const sessions = await tx.session.findMany({ where: { authIdentityId: identityId }, select: { id: true } });
      await tx.authIdentity.delete({ where: { id: identityId } });
      return sessions.map(({ id }) => id);
    });
  }

  private async lockAllowedUser(tx: Prisma.TransactionClient, userId: string) {
    const [user] = await tx.$queryRaw<{ status: string }[]>`SELECT status::text FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    if (!user || user.status === 'banned' || user.status === 'deleted') throw new UnauthorizedException('ACCOUNT_NOT_ALLOWED');
  }

  private async upsertUser(providerId: string, profile: NormalizedProfile) {
    for (let attempt = 0; attempt < PUBLIC_USER_ID_CREATE_ATTEMPTS; attempt += 1) {
      try {
        return await this.prisma.$transaction(async (tx) => {
          const existingIdentity = await tx.authIdentity.findUnique({
            where: {
              provider_providerUserId: {
                provider: providerId,
                providerUserId: profile.providerUserId,
              },
            },
            include: {
              user: {
                include: {
                  profile: true,
                },
              },
            },
          });

          if (existingIdentity) {
            const previousProviderAvatarUrl =
              existingIdentity.providerAvatarUrl;
            const currentProfileAvatarUrl =
              existingIdentity.user.profile?.avatarUrl ?? null;

            await tx.authIdentity.update({
              where: { id: existingIdentity.id },
              data: {
                providerEmail: profile.email,
                providerDisplayName: profile.displayName,
                providerAvatarUrl: profile.avatarUrl,
              },
            });

            // HiRotoli-owned fields (displayName, bio, Toli, interests,
            // profile-picture choice, 3D character) must never be overwritten
            // by provider data. Only keep tracking the provider avatar while
            // the profile is still using it; a custom/Toli avatar is left alone
            // (full profilePictureType split lands in Phase 2).
            const tracksProviderAvatar = !existingIdentity.isAdditional && (
              !currentProfileAvatarUrl ||
              (previousProviderAvatarUrl !== null &&
                currentProfileAvatarUrl === previousProviderAvatarUrl));

            const user = await tx.user.update({
              where: { id: existingIdentity.userId },
              data: {
                lastLoginAt: new Date(),
                ...(tracksProviderAvatar &&
                profile.avatarUrl !== currentProfileAvatarUrl
                  ? {
                      profile: {
                        update: {
                          avatarUrl: profile.avatarUrl,
                        },
                      },
                    }
                  : {}),
              },
              include: {
                profile: {
                  omit: { languages: true, interests: true },
                  include: {
                    toli: { select: { id: true, name: true } },
                  },
                },
              },
            });
            return { user, identityId: existingIdentity.id };
          }

          const displayName = await this.createUniqueDisplayName(
            tx,
            profile.displayName,
          );

          const identityId = randomUUID();
          const user = await tx.user.create({
            data: {
              publicUserId: generatePublicUserId(),
              lastLoginAt: new Date(),
              identities: {
                create: {
                  id: identityId,
                  provider: providerId,
                  providerUserId: profile.providerUserId,
                  providerEmail: profile.email,
                  providerDisplayName: profile.displayName,
                  providerAvatarUrl: profile.avatarUrl,
                },
              },
              profile: {
                create: {
                  username: await this.createUniqueUsername(tx, displayName),
                  displayName,
                  displayNameNormalized: displayName.toLowerCase(),
                  avatarUrl: profile.avatarUrl,
                  languages: [],
                  isComplete: false,
                },
              },
            },
            include: {
              profile: {
                omit: { languages: true, interests: true },
                include: {
                  toli: { select: { id: true, name: true } },
                },
              },
            },
          });
          return { user, identityId };
        });
      } catch (error) {
        if (
          (this.isPublicUserIdUniqueConflict(error) ||
            this.isDisplayNameUniqueConflict(error)) &&
          attempt < PUBLIC_USER_ID_CREATE_ATTEMPTS - 1
        ) {
          this.logger.warn(
            `Unique conflict on OAuth signup; retrying (attempt ${attempt + 1})`,
          );
          continue;
        }

        throw error;
      }
    }

    throw new Error('Failed to allocate unique publicUserId');
  }

  private isPublicUserIdUniqueConflict(error: unknown): boolean {
    if (
      !(error instanceof Prisma.PrismaClientKnownRequestError) ||
      error.code !== 'P2002'
    ) {
      return false;
    }

    const target = error.meta?.target;
    if (typeof target === 'string') {
      return target.includes('public_user_id') || target.includes('publicUserId');
    }

    if (Array.isArray(target)) {
      return target.some(
        (value) =>
          value === 'public_user_id' ||
          value === 'publicUserId' ||
          (typeof value === 'string' && value.includes('public_user_id')),
      );
    }

    return false;
  }

  private isDisplayNameUniqueConflict(error: unknown): boolean {
    if (
      !(error instanceof Prisma.PrismaClientKnownRequestError) ||
      error.code !== 'P2002'
    ) {
      return false;
    }

    const target = error.meta?.target;
    const values =
      typeof target === 'string'
        ? [target]
        : Array.isArray(target)
          ? target
          : [];

    return values.some(
      (value) =>
        value === 'displayName' ||
        (typeof value === 'string' && value.includes('display_name')),
    );
  }

  private async createUniqueDisplayName(
    tx: Prisma.TransactionClient,
    displayName: string,
  ): Promise<string> {
    const base = displayName.trim().slice(0, 60) || 'HiRotoli User';

    const existing = await tx.profile.findUnique({
      where: { displayName: base },
      select: { userId: true },
    });

    if (!existing) {
      return base;
    }

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = `${base.slice(0, 50)}_${randomBytes(3).toString('hex')}`;
      const clash = await tx.profile.findUnique({
        where: { displayName: candidate },
        select: { userId: true },
      });

      if (!clash) {
        return candidate;
      }
    }

    return `${base.slice(0, 40)}_${randomBytes(8).toString('hex')}`;
  }

  private async createUniqueUsername(
    tx: Prisma.TransactionClient,
    displayName: string,
  ): Promise<string> {
    const base = displayName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 20) || 'user';

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const username =
        attempt === 0
          ? `${base}_${randomBytes(3).toString('hex')}`
          : `${base}_${randomBytes(5).toString('hex')}`;

      const existing = await tx.profile.findUnique({
        where: { username },
      });

      if (!existing) {
        return username;
      }
    }

    return `user_${randomBytes(8).toString('hex')}`;
  }
}
