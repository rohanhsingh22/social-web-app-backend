import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConnectionStatus, Prisma, UserStatus } from '@prisma/client';
import { normalizePublicUserId } from '@app/common/public-user-id';
import { profileCardSelect } from '@app/common/profile-card';
import { applyPublicProfileDetails } from '@app/common/public-profile-details';
import {
  applyAvatarVisibility,
  fetchAvatarVisibility,
} from '@app/common/avatar-visibility';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { FanoutService } from '@app/realtime/fanout/fanout.service';

type BlockWithUser = Prisma.BlockGetPayload<{
  include: {
    blockedUser: {
      select: {
        id: true;
        publicUserId: true;
        settings: { select: { profileVisibility: true } };
        profile: {
          select: ReturnType<BlocksService['publicProfileSelect']>;
        };
      };
    };
  };
}>;

@Injectable()
export class BlocksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly fanout: FanoutService,
  ) {}

  async list(blockerId: string) {
    const blocks = await this.prisma.block.findMany({
      where: { blockerId },
      orderBy: { createdAt: 'desc' },
      include: this.blockInclude(),
    });

    const avatars = await fetchAvatarVisibility(
      this.prisma,
      blocks.map((block) => block.blockedUserId),
    );

    return blocks.map((block) =>
      this.mapBlock(block, avatars.get(block.blockedUserId) ?? true),
    );
  }

  async create(blockerId: string, blockedPublicUserId: string) {
    const publicUserId = normalizePublicUserId(blockedPublicUserId);

    if (!publicUserId) {
      throw new NotFoundException('USER_NOT_FOUND');
    }

    const blockedUser = await this.prisma.user.findUnique({
      where: { publicUserId },
      select: { id: true, status: true, publicUserId: true },
    });

    if (!blockedUser || blockedUser.status === UserStatus.deleted) {
      throw new NotFoundException('USER_NOT_FOUND');
    }

    if (blockerId === blockedUser.id) {
      throw new BadRequestException('CANNOT_BLOCK_SELF');
    }

    const blockedUserId = blockedUser.id;

    const { userLowId, userHighId } = this.normalizedPair(
      blockerId,
      blockedUserId,
    );

    const block = await this.prisma.$transaction(async (tx) => {
      const created = await tx.block.upsert({
        where: {
          blockerId_blockedUserId: {
            blockerId,
            blockedUserId,
          },
        },
        create: {
          blockerId,
          blockedUserId,
        },
        update: {},
        include: this.blockInclude(),
      });

      await tx.connection.updateMany({
        where: {
          userLowId,
          userHighId,
          status: { in: [ConnectionStatus.pending, ConnectionStatus.accepted] },
        },
        data: { status: ConnectionStatus.blocked },
      });

      return created;
    });

    // Blocking flips any pending/accepted connection between the pair.
    void this.fanout.publishUserEvent(
      [blockerId, blockedUserId],
      'connection:changed',
    );

    const avatars = await fetchAvatarVisibility(this.prisma, [blockedUserId]);

    return this.mapBlock(block, avatars.get(blockedUserId) ?? true);
  }

  async remove(blockerId: string, blockedPublicUserId: string) {
    const publicUserId = normalizePublicUserId(blockedPublicUserId);

    if (!publicUserId) {
      throw new NotFoundException('USER_NOT_FOUND');
    }

    const blockedUser = await this.prisma.user.findUnique({
      where: { publicUserId },
      select: { id: true },
    });

    if (!blockedUser) {
      throw new NotFoundException('USER_NOT_FOUND');
    }

    const blockedUserId = blockedUser.id;

    const pair = this.normalizedPair(blockerId, blockedUserId);
    const removed = await this.prisma.$transaction(async (tx) => {
      const deleted = await tx.block.deleteMany({
        where: { blockerId, blockedUserId },
      });
      if (!deleted.count) {
        return false;
      }

      await tx.connection.updateMany({
        where: { ...pair, status: ConnectionStatus.blocked },
        data: { status: ConnectionStatus.cancelled },
      });

      // Round up to the precision of JavaScript dates so dropping PostgreSQL's
      // sub-millisecond precision cannot expose a pre-unblock message.
      await tx.$executeRaw`
        INSERT INTO "channel_message_cutoffs"
          ("user_low_id", "user_high_id", "unblocked_at", "visibility_version")
        VALUES (${pair.userLowId}::uuid, ${pair.userHighId}::uuid,
          date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond',
          ${randomUUID()}::uuid)
        ON CONFLICT ("user_low_id", "user_high_id") DO UPDATE SET
          "unblocked_at" = GREATEST("channel_message_cutoffs"."unblocked_at",
            date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond'),
          "visibility_version" = EXCLUDED."visibility_version"
      `;
      return true;
    });

    if (removed) {
      void this.fanout.publishUserEvent(
        [blockerId, blockedUserId],
        'connection:changed',
      );
    }
    return { blockedUserId: publicUserId, removed };
  }

  private normalizedPair(firstUserId: string, secondUserId: string) {
    const [userLowId, userHighId] = [firstUserId, secondUserId].sort();
    return { userLowId, userHighId };
  }

  private blockInclude() {
    return {
      blockedUser: {
        select: {
          id: true,
          // Needed by clients to unblock (DELETE takes the public ID).
          publicUserId: true,
          settings: { select: { profileVisibility: true } },
          profile: { select: this.publicProfileSelect() },
        },
      },
    } satisfies Prisma.BlockInclude;
  }

  private publicProfileSelect() {
    return {
      userId: true,
      ...profileCardSelect,
      bio: true,
      ageGroup: true,
      region: true,
      primaryLanguage: true,
      languages: true,
    } satisfies Prisma.ProfileSelect;
  }

  private mapBlock(block: BlockWithUser, avatarVisible = true) {
    const { settings, profile, ...identity } = block.blockedUser;
    return {
      id: block.id,
      blockerId: block.blockerId,
      blockedUserId: block.blockedUserId,
      createdAt: block.createdAt,
      blockedUser: {
        ...identity,
        profile: profile
          ? applyAvatarVisibility(applyPublicProfileDetails(profile, settings?.profileVisibility), avatarVisible)
          : profile,
      },
    };
  }
}
