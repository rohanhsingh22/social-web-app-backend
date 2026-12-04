import {
  ConnectionStatus,
  HomeInvitationStatus,
  HomeMemberRole,
  UserStatus,
} from '@prisma/client';
import { RateLimitService } from '@app/common/rate-limit.service';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { FanoutService } from '@app/realtime/fanout/fanout.service';
import { PresenceService } from '@app/realtime/presence/presence.service';
import { HomeInvitationService } from './home-invitation.service';
import { HomeMembershipService } from './home-membership.service';
import { HomePolicyService } from './home-policy.service';
import { HomeService } from './home.service';

describe('HomeInvitationService', () => {
  const createService = () => {
    const offer = {
      count: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    const connection = {
      findUnique: jest
        .fn()
        .mockResolvedValue({ status: ConnectionStatus.accepted }),
    };
    const block = { findFirst: jest.fn().mockResolvedValue(null) };
    const tx = {
      connection,
      block,
      home: { update: jest.fn() },
      homeMembership: {
        findUnique: jest.fn(
          ({ where: { userId } }: { where: { userId: string } }) =>
            Promise.resolve(
              userId === 'user-1' ? { homeId: 'home-a', userId } : null,
            ),
        ),
      },
      homeInvitation: {
        ...offer,
        findUnique: jest.fn(),
        update: jest.fn(),
      },
    };
    const prisma = {
      user: {
        findUnique: jest.fn(),
      },
      connection,
      block,
      channel: { findFirst: jest.fn() },
      home: {
        findUnique: jest.fn(),
      },
      homeMembership: {
        findUnique: jest.fn(),
      },
      homeInvitation: offer,
      $transaction: jest.fn((callback: (transaction: typeof tx) => unknown) =>
        callback(tx),
      ),
    } as unknown as PrismaService;
    const homes = {
      getHomeById: jest.fn(),
      lockHomeInTx: jest.fn().mockResolvedValue(undefined),
      getInvitationHome: jest.fn().mockResolvedValue({
        id: 'home-a',
        ownerId: 'user-1',
      }),
    } as unknown as HomeService;
    const memberships = {
      joinHomeInTx: jest.fn(),
    } as unknown as HomeMembershipService;
    const presence = {
      isUserOnline: jest.fn(),
    } as unknown as PresenceService;
    const rateLimit = {
      assertAllowed: jest.fn().mockResolvedValue(undefined),
    } as unknown as RateLimitService;
    const fanout = {
      publishUserEvent: jest.fn().mockResolvedValue(undefined),
    } as unknown as FanoutService;

    const service = new HomeInvitationService(
      prisma,
      homes,
      memberships,
      new HomePolicyService(),
      presence,
      rateLimit,
      fanout,
    );
    return {
      service,
      prisma,
      tx,
      homes,
      memberships,
      presence,
      fanout,
      rateLimit,
    };
  };

  const activeUser = (id: string) => ({ id, status: UserStatus.active });

  const mockCreateSuccess = (
    prisma: PrismaService,
    presence: PresenceService,
    homes: HomeService,
  ) => {
    (prisma.user.findUnique as jest.Mock).mockImplementation(
      ({ where: { id } }: { where: { id: string } }) =>
        Promise.resolve(activeUser(id)),
    );
    (prisma.homeMembership.findUnique as jest.Mock).mockImplementation(
      ({ where: { userId } }: { where: { userId: string } }) =>
        Promise.resolve(
          userId === 'invitee-1'
            ? null
            : { homeId: 'home-a', userId, role: 'OWNER' },
        ),
    );
    (prisma.connection.findUnique as jest.Mock).mockResolvedValue({
      status: ConnectionStatus.accepted,
    });
    (presence.isUserOnline as jest.Mock).mockResolvedValue(true);
    (homes.getInvitationHome as jest.Mock).mockResolvedValue({
      id: 'home-a',
      ownerId: 'user-1',
    });
    (prisma.home.findUnique as jest.Mock).mockResolvedValue({ id: 'home-a' });
    (prisma.homeInvitation.count as jest.Mock).mockResolvedValue(0);
    (prisma.homeInvitation.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.homeInvitation.create as jest.Mock).mockImplementation(
      ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: 'invite-1', ...data }),
    );
  };

  it('creates an invitation when all checks pass', async () => {
    const { service, prisma, presence, homes, fanout } = createService();
    mockCreateSuccess(prisma, presence, homes);

    const invitation = await service.createInvitation('user-1', 'invitee-1');

    expect(invitation).toEqual(
      expect.objectContaining({
        homeId: 'home-a',
        inviterId: 'user-1',
        inviteeId: 'invitee-1',
        status: HomeInvitationStatus.PENDING,
      }),
    );
    expect(invitation.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(fanout.publishUserEvent).toHaveBeenCalledWith(
      ['user-1', 'invitee-1'],
      'home:invitation:new',
      {
        invitation: expect.objectContaining({
          homeId: 'home-a',
          inviterId: 'user-1',
          inviteeId: 'invitee-1',
        }),
      },
    );
  });

  it('allows an online channel sender to be invited without a connection', async () => {
    const { service, prisma, presence, homes } = createService();
    mockCreateSuccess(prisma, presence, homes);
    jest.mocked(prisma.user.findUnique).mockResolvedValueOnce(activeUser('user-1') as never)
      .mockResolvedValueOnce(activeUser('invitee-1') as never);
    jest.mocked(prisma.channel.findFirst).mockResolvedValue({ id: 'channel-1' } as never);

    await expect(service.createInvitation('user-1', 'public-id', {
      id: 'channel-1',
      messageId: 'message-1',
    })).resolves.toMatchObject({ inviteeId: 'invitee-1', fromChannel: true });
    expect(prisma.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { publicUserId: 'public-id' },
    }));
    expect(prisma.channel.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: 'channel-1',
        isActive: true,
        OR: expect.arrayContaining([expect.objectContaining({
          visibility: 'public',
          messages: { some: { id: 'message-1', senderId: 'invitee-1', status: 'active' } },
        })]),
      }),
    }));
    expect(prisma.connection.findUnique).not.toHaveBeenCalled();
  });

  it('rejects a channel invite when the channel does not authorize the pair', async () => {
    const { service, prisma, presence, homes } = createService();
    mockCreateSuccess(prisma, presence, homes);
    jest.mocked(prisma.user.findUnique)
      .mockResolvedValueOnce(activeUser('user-1') as never)
      .mockResolvedValueOnce(activeUser('invitee-1') as never);
    jest.mocked(prisma.channel.findFirst).mockResolvedValue(null);

    await expect(service.createInvitation('user-1', 'public-id', { id: 'channel-1' }))
      .rejects.toThrow('CHANNEL_INVITE_NOT_ALLOWED');
    expect(prisma.homeInvitation.create).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'checks the connections-only audience from chat (connected: %s)',
    async (connected) => {
      const { service, prisma, presence, homes } = createService();
      mockCreateSuccess(prisma, presence, homes);
      jest.mocked(prisma.user.findUnique)
        .mockResolvedValueOnce(activeUser('user-1') as never)
        .mockResolvedValueOnce({
          ...activeUser('invitee-1'),
          settings: { homeInvitesConnectionsOnly: true },
        } as never);
      jest.mocked(prisma.channel.findFirst).mockResolvedValue({ id: 'channel-1' } as never);
      jest.mocked(prisma.connection.findUnique).mockResolvedValue(
        (connected ? { status: ConnectionStatus.accepted } : null) as never,
      );

      const invitation = service.createInvitation('user-1', 'public-id', { id: 'channel-1' });
      if (connected) {
        await expect(invitation).resolves.toMatchObject({ fromChannel: true });
      } else {
        await expect(invitation).rejects.toThrow('HOME_INVITES_DISABLED');
      }
    },
  );

  it('rejects self-invites', async () => {
    const { service } = createService();

    await expect(service.createInvitation('user-1', 'user-1')).rejects.toThrow(
      'CANNOT_INVITE_SELF',
    );
  });

  it('lets a solo user invite without joining a Home', async () => {
    const { service, prisma, tx, presence, homes, fanout, memberships } =
      createService();
    mockCreateSuccess(prisma, presence, homes);
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue(null);
    tx.homeMembership.findUnique.mockResolvedValue(null);

    const invitation = await service.createInvitation('user-1', 'invitee-1');

    expect(homes.getInvitationHome).toHaveBeenCalledWith('user-1');
    expect(memberships.joinHomeInTx).not.toHaveBeenCalled();
    expect(invitation).toEqual(
      expect.objectContaining({ homeId: 'home-a', inviterId: 'user-1' }),
    );
    expect(fanout.publishUserEvent).toHaveBeenCalledWith(
      ['user-1', 'invitee-1'],
      'home:invitation:new',
      expect.anything(),
    );
  });

  it('requires an accepted connection', async () => {
    const { service, prisma, presence } = createService();
    (prisma.user.findUnique as jest.Mock).mockImplementation(
      ({ where: { id } }: { where: { id: string } }) =>
        Promise.resolve(activeUser(id)),
    );
    (prisma.homeMembership.findUnique as jest.Mock).mockImplementation(
      ({ where: { userId } }: { where: { userId: string } }) =>
        Promise.resolve(
          userId === 'invitee-1'
            ? null
            : { homeId: 'home-a', userId, role: 'OWNER' },
        ),
    );
    (prisma.connection.findUnique as jest.Mock).mockResolvedValue(null);
    (presence.isUserOnline as jest.Mock).mockResolvedValue(true);

    await expect(
      service.createInvitation('user-1', 'invitee-1'),
    ).rejects.toThrow('NOT_A_CONNECTION');
  });

  it('rejects offline invitees', async () => {
    const { service, prisma, presence } = createService();
    (prisma.user.findUnique as jest.Mock).mockImplementation(
      ({ where: { id } }: { where: { id: string } }) =>
        Promise.resolve(activeUser(id)),
    );
    (prisma.homeMembership.findUnique as jest.Mock).mockImplementation(
      ({ where: { userId } }: { where: { userId: string } }) =>
        Promise.resolve(
          userId === 'invitee-1'
            ? null
            : { homeId: 'home-a', userId, role: 'OWNER' },
        ),
    );
    (prisma.connection.findUnique as jest.Mock).mockResolvedValue({
      status: ConnectionStatus.accepted,
    });
    (presence.isUserOnline as jest.Mock).mockResolvedValue(false);

    await expect(
      service.createInvitation('user-1', 'invitee-1'),
    ).rejects.toThrow('TARGET_OFFLINE');
  });

  it('blocks invites across two occupied Homes', async () => {
    const { service, prisma, presence } = createService();
    (prisma.user.findUnique as jest.Mock).mockImplementation(
      ({ where: { id } }: { where: { id: string } }) =>
        Promise.resolve(activeUser(id)),
    );
    (prisma.homeMembership.findUnique as jest.Mock).mockImplementation(
      ({ where: { userId } }: { where: { userId: string } }) =>
        Promise.resolve({
          homeId: userId === 'invitee-1' ? 'home-b' : 'home-a',
          userId,
          role: 'OWNER',
        }),
    );
    (prisma.connection.findUnique as jest.Mock).mockResolvedValue({
      status: ConnectionStatus.accepted,
    });
    (presence.isUserOnline as jest.Mock).mockResolvedValue(true);

    await expect(
      service.createInvitation('user-1', 'invitee-1'),
    ).rejects.toThrow('USER_ALREADY_IN_ANOTHER_HOME');
  });

  it('rejects duplicate pending invitations', async () => {
    const { service, prisma, presence, homes } = createService();
    mockCreateSuccess(prisma, presence, homes);
    (prisma.homeInvitation.findFirst as jest.Mock).mockResolvedValue({
      id: 'invite-old',
    });

    await expect(
      service.createInvitation('user-1', 'invitee-1'),
    ).rejects.toThrow('INVITATION_ALREADY_PENDING');
  });

  const pendingInvitation = () => ({
    id: 'invite-1',
    homeId: 'home-a',
    inviterId: 'user-1',
    inviteeId: 'invitee-1',
    status: HomeInvitationStatus.PENDING,
    expiresAt: new Date(Date.now() + 10_000),
    home: { ownerId: 'user-1' },
  });

  it.each([false, true])('accepts and returns the Home (from channel: %s)', async (fromChannel) => {
    const { service, prisma, tx, homes, memberships, rateLimit } =
      createService();
    (prisma.homeInvitation.findUnique as jest.Mock).mockResolvedValue(
      { ...pendingInvitation(), fromChannel },
    );
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue({
      homeId: 'home-a',
      userId: 'user-1',
      role: 'OWNER',
    });
    (tx.homeInvitation.findUnique as jest.Mock).mockResolvedValue(
      {
        ...pendingInvitation(),
        fromChannel,
        inviter: { status: UserStatus.active },
        invitee: { status: UserStatus.active },
      },
    );
    (tx.homeMembership.findUnique as jest.Mock).mockResolvedValue({
      homeId: 'home-a',
      userId: 'user-1',
    });
    (memberships.joinHomeInTx as jest.Mock).mockResolvedValue({
      homeId: 'home-a',
      userId: 'invitee-1',
    });
    (homes.getHomeById as jest.Mock).mockResolvedValue({
      id: 'home-a',
      memberships: [{ userId: 'user-1' }, { userId: 'invitee-1' }],
    });

    const home = await service.acceptInvitation('invitee-1', 'invite-1');

    expect(home).toEqual(
      expect.objectContaining({ id: 'home-a', memberships: expect.any(Array) }),
    );
    expect(tx.connection.findUnique).toHaveBeenCalledTimes(fromChannel ? 0 : 1);
    expect(tx.homeInvitation.update).toHaveBeenCalledWith({
      where: { id: 'invite-1', status: HomeInvitationStatus.PENDING },
      data: {
        status: HomeInvitationStatus.ACCEPTED,
        respondedAt: expect.any(Date),
      },
    });
    expect(rateLimit.assertAllowed).toHaveBeenCalledWith(
      'home:actions:rate:invitee-1',
      60,
      60,
    );
  });

  it('expires stale invitations on accept', async () => {
    const { service, prisma } = createService();
    (prisma.homeInvitation.findUnique as jest.Mock).mockResolvedValue({
      ...pendingInvitation(),
      expiresAt: new Date(Date.now() - 1000),
    });

    await expect(
      service.acceptInvitation('invitee-1', 'invite-1'),
    ).rejects.toThrow('INVITATION_EXPIRED');
    expect(prisma.homeInvitation.updateMany).toHaveBeenCalledWith({
      where: { id: 'invite-1', status: HomeInvitationStatus.PENDING },
      data: {
        status: HomeInvitationStatus.EXPIRED,
        respondedAt: expect.any(Date),
      },
    });
  });

  it('joins both solo users in the same transaction when the invitation is accepted', async () => {
    const { service, prisma, tx, homes, memberships } = createService();
    const invitation = pendingInvitation();
    (prisma.homeInvitation.findUnique as jest.Mock).mockResolvedValue(invitation);
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue(null);
    tx.homeInvitation.findUnique.mockResolvedValue(invitation);
    tx.homeMembership.findUnique.mockResolvedValue(null);
    (homes.getHomeById as jest.Mock).mockResolvedValue({
      id: invitation.homeId,
      memberships: [
        { userId: invitation.inviterId },
        { userId: invitation.inviteeId },
      ],
    });

    await service.acceptInvitation(invitation.inviteeId, invitation.id);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(memberships.joinHomeInTx).toHaveBeenCalledWith(
      tx,
      invitation.homeId,
      invitation.inviterId,
      HomeMemberRole.OWNER,
    );
    expect(memberships.joinHomeInTx).toHaveBeenCalledWith(
      tx,
      invitation.homeId,
      invitation.inviteeId,
      HomeMemberRole.PARTICIPANT,
    );
    expect(tx.home.update).toHaveBeenCalledWith({
      where: { id: invitation.homeId },
      data: { createdAt: expect.any(Date) },
    });
  });

  it('rejects double responses and foreign users', async () => {
    const { service, prisma } = createService();
    (prisma.homeInvitation.findUnique as jest.Mock).mockImplementation(
      ({ where: { id } }: { where: { id: string } }) => {
        if (id === 'accepted-1') {
          return Promise.resolve({
            ...pendingInvitation(),
            id,
            status: HomeInvitationStatus.ACCEPTED,
          });
        }
        return Promise.resolve(pendingInvitation());
      },
    );
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue({
      homeId: 'home-a',
      userId: 'user-1',
    });

    await expect(
      service.acceptInvitation('invitee-1', 'accepted-1'),
    ).rejects.toThrow('INVITATION_ALREADY_RESPONDED');
    await expect(
      service.acceptInvitation('stranger', 'invite-1'),
    ).rejects.toThrow('INVITATION_ACTION_NOT_ALLOWED');
  });

  it('keeps the invitation pending when the Home is full', async () => {
    const { service, prisma, tx, memberships } = createService();
    (prisma.homeInvitation.findUnique as jest.Mock).mockResolvedValue(
      pendingInvitation(),
    );
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue({
      homeId: 'home-a',
      userId: 'user-1',
    });
    (tx.homeInvitation.findUnique as jest.Mock).mockResolvedValue(
      pendingInvitation(),
    );
    (tx.homeMembership.findUnique as jest.Mock).mockResolvedValue({
      homeId: 'home-a',
      userId: 'user-1',
    });
    (memberships.joinHomeInTx as jest.Mock).mockRejectedValue(
      new Error('HOME_FULL'),
    );

    await expect(
      service.acceptInvitation('invitee-1', 'invite-1'),
    ).rejects.toThrow('HOME_FULL');
    expect(tx.homeInvitation.update).not.toHaveBeenCalled();
  });

  it('rejects an invitation', async () => {
    const { service, prisma, fanout, memberships } = createService();
    (prisma.homeInvitation.findUnique as jest.Mock).mockResolvedValue(
      pendingInvitation(),
    );

    const rejected = await service.rejectInvitation('invitee-1', 'invite-1');

    expect(rejected.status).toBe(HomeInvitationStatus.REJECTED);
    expect(memberships.joinHomeInTx).not.toHaveBeenCalled();
    expect(fanout.publishUserEvent).toHaveBeenCalledWith(
      ['user-1', 'invitee-1'],
      'home:invitation:rejected',
      { homeId: 'home-a', offerId: 'invite-1' },
    );
  });

  it('does not overwrite a concurrent response', async () => {
    const { service, prisma, fanout } = createService();
    (prisma.homeInvitation.findUnique as jest.Mock).mockResolvedValue(
      pendingInvitation(),
    );
    (prisma.homeInvitation.updateMany as jest.Mock).mockResolvedValue({
      count: 0,
    });
    await expect(
      service.rejectInvitation('invitee-1', 'invite-1'),
    ).rejects.toThrow('INVITATION_ALREADY_RESPONDED');
    expect(prisma.homeInvitation.updateMany).toHaveBeenCalledWith({
      where: { id: 'invite-1', status: HomeInvitationStatus.PENDING },
      data: {
        status: HomeInvitationStatus.REJECTED,
        respondedAt: expect.any(Date),
      },
    });
    expect(fanout.publishUserEvent).not.toHaveBeenCalled();
  });
});
