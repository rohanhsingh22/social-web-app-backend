import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HomeMemberRole, Prisma } from '@prisma/client';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { CharactersService } from '../characters/characters.service';
import { HomeMembershipService } from '../home/home-membership.service';
import { AdminAuditService } from './auth/admin-audit.service';
import type { AdminRequestUser } from './auth/admin-auth.guard';
import { isStaffRole } from './auth/admin-permissions';
import type { GrantRewardDto } from './dto/admin-support.dto';

const HISTORY_LIMIT = 25;

@Injectable()
export class AdminSupportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly characters: CharactersService,
    private readonly memberships: HomeMembershipService,
    private readonly audit: AdminAuditService,
  ) {}

  async economy(userId: string) {
    await this.requireUser(userId);
    const [wallet, transactions, gifts, inventory] = await Promise.all([
      this.prisma.eventCoinWallet.findUnique({
        where: { userId },
        select: { balance: true },
      }),
      this.prisma.eventCoinTransaction.findMany({
        where: { userId },
        take: HISTORY_LIMIT,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true, amount: true, reason: true, createdAt: true },
      }),
      this.prisma.socialGift.findMany({
        where: { OR: [{ senderId: userId }, { recipientId: userId }] },
        take: HISTORY_LIMIT,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          senderId: true,
          giftKey: true,
          coinCost: true,
          appreciationPoints: true,
          source: true,
          createdAt: true,
        },
      }),
      this.prisma.userCharacterItem.findMany({
        where: { userId },
        take: HISTORY_LIMIT,
        orderBy: [{ acquiredAt: 'desc' }, { itemId: 'asc' }],
        select: { itemId: true, eventId: true, acquiredAt: true },
      }),
    ]);
    return {
      balance: wallet?.balance ?? 0,
      transactions,
      gifts: gifts.map(({ senderId, ...gift }) => ({
        ...gift,
        direction: senderId === userId ? 'sent' : 'received',
      })),
      inventory,
    };
  }

  async rewardCatalog() {
    const items = await this.characters.listItems();
    return { items: items.map(({ id, category }) => ({ id, category })) };
  }

  async grantReward(
    admin: AdminRequestUser,
    userId: string,
    dto: GrantRewardDto,
  ) {
    const action =
      dto.kind === 'coins' ? 'economy.coins_granted' : 'economy.item_granted';
    const key = `economy:${admin.id}:${dto.requestId}`;
    try {
      return await this.prisma.$transaction(async (tx) => {
        const user = await this.requireUser(userId, tx);
        if (
          userId === admin.id ||
          isStaffRole(user.role) ||
          user.status !== 'active'
        ) {
          throw new ForbiddenException('REWARD_TARGET_INELIGIBLE');
        }
        await this.audit.log(
          {
            actorId: admin.id,
            actorRole: admin.role,
            action,
            targetType: 'user',
            targetId: userId,
            reason: dto.reason.trim(),
            metadata:
              dto.kind === 'coins'
                ? { amount: dto.amount }
                : { itemId: dto.itemId },
            idempotencyKey: key,
          },
          tx,
        );
        if (dto.kind === 'coins') {
          const balance = await this.characters.grantCoins(
            userId,
            dto.amount!,
            'admin_grant',
            undefined,
            tx,
          );
          return { granted: true, balance };
        }
        await this.characters.grantItem(userId, dto.itemId!, undefined, tx);
        return { granted: true };
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const prior = await this.prisma.adminAuditEvent.findUnique({
          where: { idempotencyKey: key },
        });
        if (prior)
          throw new ConflictException('REWARD_REQUEST_ALREADY_APPLIED');
      }
      throw error;
    }
  }

  async home(userId: string) {
    await this.requireUser(userId);
    const now = new Date();
    const [membership, settings, invitations, joinRequests] = await Promise.all(
      [
        this.memberships.getMembership(userId),
        this.prisma.userSettings.findUnique({
          where: { userId },
          select: { homeVisitAudience: true },
        }),
        this.prisma.homeInvitation.count({
          where: {
            OR: [{ inviterId: userId }, { inviteeId: userId }],
            status: 'PENDING',
            expiresAt: { gt: now },
          },
        }),
        this.prisma.homeJoinRequest.count({
          where: {
            OR: [{ requesterId: userId }, { targetMemberId: userId }],
            status: 'PENDING',
            expiresAt: { gt: now },
          },
        }),
      ],
    );
    return {
      enabled: this.config.get<boolean>('home.enabled') ?? false,
      voiceConfigured: Boolean(
        this.config.get('voice.livekitUrl') &&
        this.config.get('voice.livekitApiKey') &&
        this.config.get('voice.livekitApiSecret'),
      ),
      visitAudience: settings?.homeVisitAudience ?? 'off',
      membership: membership
        ? {
            homeId: membership.homeId,
            role: membership.role,
            joinedAt: membership.joinedAt,
          }
        : null,
      pendingInvitations: invitations,
      pendingJoinRequests: joinRequests,
    };
  }

  async removeHomeParticipant(
    admin: AdminRequestUser,
    userId: string,
    homeId: string,
    reason: string,
  ) {
    const user = await this.requireUser(userId);
    if (userId === admin.id || isStaffRole(user.role)) {
      throw new ForbiddenException('HOME_MODERATION_TARGET_INELIGIBLE');
    }
    const membership = await this.memberships.getMembership(userId);
    if (
      membership?.homeId !== homeId ||
      membership.role !== HomeMemberRole.PARTICIPANT
    ) {
      throw new ConflictException('HOME_MEMBERSHIP_CHANGED');
    }
    await this.memberships.removeParticipantForModeration(
      homeId,
      userId,
      admin.id,
      (tx) =>
        this.audit.log(
          {
            actorId: admin.id,
            actorRole: admin.role,
            action: 'home.participant_removed',
            targetType: 'user',
            targetId: userId,
            reason: reason.trim(),
            metadata: { homeId },
          },
          tx,
        ),
    );
    return { removed: true };
  }

  private async requireUser(
    userId: string,
    client: Prisma.TransactionClient = this.prisma,
  ) {
    const user = await client.user.findUnique({
      where: { id: userId },
      select: { role: true, status: true },
    });
    if (!user) throw new NotFoundException('USER_NOT_FOUND');
    return user;
  }
}
