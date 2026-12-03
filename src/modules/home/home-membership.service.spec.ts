import { HomeMemberRole, Prisma } from '@prisma/client';
import { RateLimitService } from '@app/common/rate-limit.service';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { FanoutService } from '@app/realtime/fanout/fanout.service';
import { HomeMembershipService } from './home-membership.service';
import { HomePolicyService } from './home-policy.service';
import { HomeService } from './home.service';
import { HomeVoiceService } from './voice/home-voice.service';

describe('HomeMembershipService', () => {
  const createService = () => {
    const findMembers = jest.fn();
    const deleteMembership = jest.fn().mockResolvedValue({ count: 1 });
    const tx = {
      home: {
        findUnique: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      homeMembership: {
        findUnique: jest.fn(),
        count: jest.fn(),
        create: jest.fn(),
        findMany: findMembers,
        deleteMany: deleteMembership,
      },
      homeInvitation: { updateMany: jest.fn() },
      homeJoinRequest: { updateMany: jest.fn() },
    };
    const prisma = {
      homeMembership: {
        findUnique: jest.fn(),
        findMany: findMembers,
        count: jest.fn(),
        create: jest.fn(),
        deleteMany: deleteMembership,
      },
      $transaction: jest.fn((callback: (transaction: typeof tx) => unknown) =>
        callback(tx),
      ),
    } as unknown as PrismaService;
    const homes = {
      destroyHome: jest.fn(),
      finishHomeDestruction: jest.fn(),
      lockHomeInTx: jest.fn(),
    } as unknown as HomeService;
    const fanout = {
      publishUserEvent: jest.fn().mockResolvedValue(undefined),
    } as unknown as FanoutService;
    const voice = {
      removeVoiceParticipant: jest.fn().mockResolvedValue(undefined),
    } as unknown as HomeVoiceService;
    const rateLimit = {
      assertAllowed: jest.fn().mockResolvedValue(undefined),
    } as unknown as RateLimitService;

    const service = new HomeMembershipService(
      prisma,
      homes,
      new HomePolicyService(),
      fanout,
      voice,
      rateLimit,
    );
    return { service, prisma, tx, homes, fanout, voice, rateLimit };
  };

  it('joins with a row lock and enforces capacity', async () => {
    const { service, prisma, tx } = createService();
    (tx.home.findUnique as jest.Mock).mockResolvedValue({ id: 'home-a' });
    (tx.homeMembership.findUnique as jest.Mock).mockResolvedValue(null);
    (tx.homeMembership.count as jest.Mock).mockResolvedValue(3);
    (tx.homeMembership.create as jest.Mock).mockResolvedValue({
      homeId: 'home-a',
      userId: 'user-4',
    });
    (prisma.homeMembership.findMany as jest.Mock).mockResolvedValue([
      { userId: 'user-4' },
    ]);

    await expect(service.joinHome('home-a', 'user-4')).resolves.toEqual({
      homeId: 'home-a',
      userId: 'user-4',
    });
    expect(tx.home.update).toHaveBeenCalledWith({
      where: { id: 'home-a' },
      data: { updatedAt: expect.any(Date) },
    });
  });

  it('rejects joining a full Home', async () => {
    const { service, tx } = createService();
    (tx.home.findUnique as jest.Mock).mockResolvedValue({ id: 'home-a' });
    (tx.homeMembership.findUnique as jest.Mock).mockResolvedValue(null);
    (tx.homeMembership.count as jest.Mock).mockResolvedValue(4);

    await expect(service.joinHome('home-a', 'user-5')).rejects.toThrow(
      'HOME_FULL',
    );
  });

  it('rejects joining when already in a Home', async () => {
    const { service, tx } = createService();
    (tx.home.findUnique as jest.Mock).mockResolvedValue({ id: 'home-a' });
    (tx.homeMembership.findUnique as jest.Mock).mockResolvedValue({
      homeId: 'home-b',
      userId: 'user-1',
    });
    (tx.homeMembership.count as jest.Mock).mockResolvedValue(1);

    await expect(service.joinHome('home-a', 'user-1')).rejects.toThrow(
      'ALREADY_IN_HOME',
    );
  });

  it('maps unique-constraint races to ALREADY_IN_HOME', async () => {
    const { service, tx } = createService();
    (tx.home.findUnique as jest.Mock).mockResolvedValue({ id: 'home-a' });
    (tx.homeMembership.findUnique as jest.Mock).mockResolvedValue(null);
    (tx.homeMembership.count as jest.Mock).mockResolvedValue(1);
    (tx.homeMembership.create as jest.Mock).mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );

    await expect(service.joinHome('home-a', 'user-1')).rejects.toThrow(
      'ALREADY_IN_HOME',
    );
  });

  it('keeps a Home open while at least two members remain', async () => {
    const { service, prisma, tx, homes, rateLimit, fanout } = createService();
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue({
      homeId: 'home-a',
      userId: 'user-2',
      role: HomeMemberRole.PARTICIPANT,
    });
    (prisma.homeMembership.findMany as jest.Mock).mockResolvedValue([
      { userId: 'owner-1' },
      { userId: 'user-3' },
    ]);

    await expect(service.leaveHome('user-2')).resolves.toEqual({
      homeId: 'home-a',
      userId: 'user-2',
    });
    expect(prisma.homeMembership.deleteMany).toHaveBeenCalledWith({
      where: {
        homeId: 'home-a',
        userId: 'user-2',
        role: HomeMemberRole.PARTICIPANT,
      },
    });
    expect(tx.home.delete).not.toHaveBeenCalled();
    expect(homes.finishHomeDestruction).not.toHaveBeenCalled();
    expect(fanout.publishUserEvent).toHaveBeenCalledWith(
      ['user-2', 'owner-1', 'user-3'],
      'home:member:left',
      { homeId: 'home-a', userId: 'user-2' },
    );
    expect(rateLimit.assertAllowed).toHaveBeenCalledWith(
      'home:actions:rate:user-2',
      60,
      60,
    );
  });

  it.each(['leave', 'remove'] as const)(
    'closes a two-person Home when the last guest is the target of %s',
    async (action) => {
      const { service, prisma, tx, homes, voice } = createService();
      (prisma.homeMembership.findUnique as jest.Mock).mockImplementation(
        ({ where: { userId } }: { where: { userId: string } }) =>
          Promise.resolve({
            homeId: 'home-a',
            userId,
            role:
              userId === 'owner-1'
                ? HomeMemberRole.OWNER
                : HomeMemberRole.PARTICIPANT,
          }),
      );
      tx.homeMembership.findMany.mockResolvedValue([{ userId: 'owner-1' }]);
      const createdAt = new Date();
      tx.home.delete.mockResolvedValue({ createdAt });
      const removedUserIds = ['user-2', 'owner-1'];
      (homes.finishHomeDestruction as jest.Mock).mockResolvedValue({
        homeId: 'home-a',
        removedUserIds,
      });

      const result =
        action === 'leave'
          ? await service.leaveHome('user-2')
          : await service.removeMember('home-a', 'owner-1', 'user-2');

      expect(result).toEqual({
        homeId: 'home-a',
        userId: 'user-2',
        removedUserIds,
      });
      expect(homes.lockHomeInTx).toHaveBeenCalledWith(tx, 'home-a');
      expect(tx.home.delete).toHaveBeenCalledWith({
        where: { id: 'home-a' },
        select: { createdAt: true },
      });
      expect(homes.finishHomeDestruction).toHaveBeenCalledWith(
        'home-a',
        action === 'leave' ? 'user-2' : 'owner-1',
        { createdAt, removedUserIds },
      );
      expect(voice.removeVoiceParticipant).not.toHaveBeenCalled();
    },
  );

  it('destroys the Home when the owner leaves', async () => {
    const { service, prisma, homes } = createService();
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue({
      homeId: 'home-a',
      userId: 'owner-1',
      role: HomeMemberRole.OWNER,
    });
    (homes.destroyHome as jest.Mock).mockResolvedValue({
      homeId: 'home-a',
      removedUserIds: ['owner-1', 'user-2'],
    });

    await expect(service.leaveHome('owner-1')).resolves.toEqual({
      homeId: 'home-a',
      removedUserIds: ['owner-1', 'user-2'],
    });
    expect(homes.destroyHome).toHaveBeenCalledWith('home-a', 'owner-1');
    expect(prisma.homeMembership.deleteMany).not.toHaveBeenCalled();
  });

  it('rejects leaving without membership', async () => {
    const { service, prisma } = createService();
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue(null);

    await expect(service.leaveHome('stranger')).rejects.toThrow(
      'NOT_HOME_MEMBER',
    );
  });

  it('lets the owner remove a participant', async () => {
    const { service, prisma, voice } = createService();
    (prisma.homeMembership.findUnique as jest.Mock).mockImplementation(
      ({ where: { userId } }: { where: { userId: string } }) =>
        Promise.resolve(
          userId === 'owner-1'
            ? { homeId: 'home-a', userId, role: HomeMemberRole.OWNER }
            : { homeId: 'home-a', userId, role: HomeMemberRole.PARTICIPANT },
        ),
    );
    (prisma.homeMembership.findMany as jest.Mock).mockResolvedValue([
      { userId: 'owner-1' },
      { userId: 'user-3' },
    ]);

    await expect(
      service.removeMember('home-a', 'owner-1', 'user-2'),
    ).resolves.toEqual({ homeId: 'home-a', userId: 'user-2' });
    expect(prisma.homeMembership.deleteMany).toHaveBeenCalledWith({
      where: {
        homeId: 'home-a',
        userId: 'user-2',
        role: HomeMemberRole.PARTICIPANT,
      },
    });
    expect(voice.removeVoiceParticipant).toHaveBeenCalledWith(
      'home-a',
      'user-2',
    );
  });

  it('removes membership even when the SFU is unreachable', async () => {
    const { service, prisma, voice } = createService();
    (prisma.homeMembership.findUnique as jest.Mock).mockImplementation(
      ({ where: { userId } }: { where: { userId: string } }) =>
        Promise.resolve(
          userId === 'owner-1'
            ? { homeId: 'home-a', userId, role: HomeMemberRole.OWNER }
            : { homeId: 'home-a', userId, role: HomeMemberRole.PARTICIPANT },
        ),
    );
    (prisma.homeMembership.findMany as jest.Mock).mockResolvedValue([
      { userId: 'owner-1' },
      { userId: 'user-3' },
    ]);
    (voice.removeVoiceParticipant as jest.Mock).mockRejectedValue(
      new Error('sfu down'),
    );

    await expect(
      service.removeMember('home-a', 'owner-1', 'user-2'),
    ).resolves.toEqual({ homeId: 'home-a', userId: 'user-2' });
    expect(prisma.homeMembership.deleteMany).toHaveBeenCalled();
  });

  it('disconnects voice server-side when a participant leaves', async () => {
    const { service, prisma, voice } = createService();
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue({
      homeId: 'home-a',
      userId: 'user-2',
      role: HomeMemberRole.PARTICIPANT,
    });
    (prisma.homeMembership.findMany as jest.Mock).mockResolvedValue([
      { userId: 'owner-1' },
      { userId: 'user-3' },
    ]);

    await service.leaveHome('user-2');

    expect(voice.removeVoiceParticipant).toHaveBeenCalledWith(
      'home-a',
      'user-2',
    );
  });

  it('rejects removal by participants', async () => {
    const { service, prisma } = createService();
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue({
      homeId: 'home-a',
      userId: 'user-2',
      role: HomeMemberRole.PARTICIPANT,
    });

    await expect(
      service.removeMember('home-a', 'user-2', 'user-3'),
    ).rejects.toThrow('NOT_HOME_OWNER');
    expect(prisma.homeMembership.deleteMany).not.toHaveBeenCalled();
  });
});
