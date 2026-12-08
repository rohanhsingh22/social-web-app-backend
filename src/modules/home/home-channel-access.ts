import { ForbiddenException } from '@nestjs/common';
import { ChannelType, ChannelVisibility, MessageStatus, Prisma, UserStatus } from '@prisma/client';
import { isAgeRoom, isMembershipRoom, matchesMembershipRoom } from '@app/modules/channels/channel-membership';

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
  if (sharedChannel) return;

  // Roster actions in City and Age Group require current membership on both sides.
  if (!channel.messageId) {
    const membershipChannel = await db.channel.findFirst({
      where: { id: channel.id, isActive: true, visibility: ChannelVisibility.private },
      select: { slug: true, type: true, visibility: true },
    });
    if (membershipChannel && isMembershipRoom(membershipChannel)) {
      const profiles = await db.profile.findMany({
        where: {
          userId: { in: [viewerId, targetId] },
          user: { status: UserStatus.active },
          ...(!isAgeRoom(membershipChannel) && {
            OR: [
              { userId: viewerId },
              { user: { settings: { profileVisibility: { path: ['city'], equals: true } } } },
            ],
          }),
        },
        select: { country: true, state: true, city: true, dob: true },
      });
      const now = new Date();
      if (profiles.length === 2 && profiles.every((profile) => matchesMembershipRoom(profile, membershipChannel.slug, now))) return;
    }
  }
  throw new ForbiddenException('CHANNEL_INVITE_NOT_ALLOWED');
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
