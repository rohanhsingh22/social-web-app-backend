import { ForbiddenException } from '@nestjs/common';
import { ChannelType, ChannelVisibility, MessageStatus, Prisma } from '@prisma/client';

export type HomeChannelContext = { id: string; messageId?: string };

export async function assertSharedHomeChannel(
  db: Prisma.TransactionClient,
  viewerId: string,
  targetId: string,
  channel: HomeChannelContext,
) {
  const sharedChannel = await db.channel.findFirst({
    where: {
      id: channel.id,
      isActive: true,
      OR: [
        {
          type: ChannelType.toli,
          AND: [viewerId, targetId].map((userId) => ({
            toli: { profiles: { some: { userId } } },
          })),
        },
        ...(channel.messageId
          ? [
              {
                type: { not: ChannelType.toli },
                visibility: ChannelVisibility.public,
                messages: {
                  some: {
                    id: channel.messageId,
                    senderId: targetId,
                    status: MessageStatus.active,
                  },
                },
              },
            ]
          : []),
      ],
    },
    select: { id: true },
  });
  if (!sharedChannel) {
    throw new ForbiddenException('CHANNEL_INVITE_NOT_ALLOWED');
  }
}

export async function assertHomeUsersNotBlocked(
  db: Prisma.TransactionClient,
  viewerId: string,
  targetId: string,
) {
  const block = await db.block.findFirst({
    where: {
      OR: [
        { blockerId: viewerId, blockedUserId: targetId },
        { blockerId: targetId, blockedUserId: viewerId },
      ],
    },
    select: { id: true },
  });
  if (block) throw new ForbiddenException('USER_UNAVAILABLE');
}
