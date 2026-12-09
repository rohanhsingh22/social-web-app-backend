import { HomeMemberRole, Prisma } from '@prisma/client';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { FanoutService } from '@app/realtime/fanout/fanout.service';
import { HomePresenceService } from './home-presence.service';
import { CharactersService } from '@app/modules/characters/characters.service';
import { HomeVoiceService } from './voice/home-voice.service';
import { HomeService } from './home.service';

describe('HomeService', () => {
  const createService = () => {
    const findHome = jest.fn();
    const deleteHome = jest.fn();
    const findMembers = jest.fn();
    const tx = {
      home: {
        findUnique: findHome,
        delete: deleteHome,
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      homeMembership: {
        findMany: findMembers,
      },
    };
    const prisma = {
      home: {
        findUnique: findHome,
        delete: deleteHome,
        upsert: jest.fn(),
      },
      connection: {
        findMany: jest.fn(),
      },
      user: {
        findMany: jest.fn(),
        findFirst: jest.fn(),
      },
      thought: { findFirst: jest.fn(), findMany: jest.fn() },
      socialGift: { aggregate: jest.fn() },
      homeMembership: {
        findUnique: jest.fn(),
        findMany: findMembers,
        groupBy: jest.fn(),
      },
      $transaction: jest.fn((callback: (transaction: typeof tx) => unknown) =>
        callback(tx),
      ),
    } as unknown as PrismaService;
    const fanout = {
      publishUserEvent: jest.fn().mockResolvedValue(undefined),
    } as unknown as FanoutService;
    const presence = {
      presenceMap: jest.fn(),
      offlineDurations: jest.fn().mockResolvedValue(new Map()),
    } as unknown as HomePresenceService;
    const voice = {
      closeVoiceHome: jest.fn().mockResolvedValue(undefined),
    } as unknown as HomeVoiceService;
    const characters = {
      resolveCharacter: jest.fn(
        (characterId: string, loadout?: Record<string, unknown>) => ({
          definition: { id: characterId },
          loadout: { characterId, accessoryIds: [], ...(loadout ?? {}) },
        }),
      ),
      resolveLenient: jest.fn(
        (characterId: string, loadout?: Record<string, unknown>) => ({
          definition: { id: characterId },
          loadout: { characterId, accessoryIds: [], ...(loadout ?? {}) },
        }),
      ),
    } as unknown as CharactersService;

    return {
      service: new HomeService(prisma, fanout, presence, voice, characters),
      prisma,
      tx,
      fanout,
      presence,
      voice,
      characters,
    };
  };

  describe('Home visits', () => {
    const publicUserId = 'HT-7K4M9Q2X';
    const owner = {
      id: 'owner-id',
      profile: {
        displayName: 'Asha',
        bio: 'I like hiking.',
        ageGroup: '25-34',
        region: 'India',
        primaryLanguage: 'Hindi',
        toli: { id: 'toli-id', name: 'Orbit' },
        avatarUrl: 'https://example.com/avatar.png',
        profilePictureType: 'toli',
        toliAvatarKey: 'toli-avatar',
        characterConfig: { characterId: 'kai', hairColor: '#000000' },
        statusText: 'Exploring',
        statusExpiresAt: new Date('2100-01-01'),
        pinnedThoughtId: 'pinned-id',
      },
    };

    it('requires owner access, an opted-in audience, or an accepted connection and filters blocks both ways', async () => {
      const { service, prisma } = createService();
      (prisma.user.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(service.getHomeVisit('viewer', 'ht-7k4m9q2x'))
        .rejects.toThrow('HOME_VISIT_UNAVAILABLE');

      expect(prisma.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: {
          publicUserId,
          status: { notIn: ['banned', 'deleted'] },
          blocksMade: { none: { blockedUserId: 'viewer' } },
          blocksReceived: { none: { blockerId: 'viewer' } },
          OR: [
            { id: 'viewer' },
            { settings: { homeVisitAudience: 'signed_in' } },
            {
              settings: { homeVisitAudience: 'connections' },
              OR: [
                { connectionsSent: { some: { receiverId: 'viewer', status: 'accepted' } } },
                { connectionsGot: { some: { requesterId: 'viewer', status: 'accepted' } } },
              ],
            },
          ],
        },
      }));
      expect(prisma.thought.findMany).not.toHaveBeenCalled();
      expect(prisma.socialGift.aggregate).not.toHaveBeenCalled();
    });

    it.each([
      { count: 4, points: 28 },
      { count: 0, points: null },
    ])('shows public highlights and shared appreciation for $count gifts without using a live Home', async ({ count, points }) => {
      const { service, prisma, fanout, voice } = createService();
      (prisma.user.findFirst as jest.Mock).mockResolvedValue({
        ...owner,
        settings: { showGiftTotals: true },
      });
      (prisma.socialGift.aggregate as jest.Mock).mockResolvedValue({
        _count: { _all: count },
        _sum: { appreciationPoints: points },
      });
      (prisma.thought.findFirst as jest.Mock).mockResolvedValue({
        id: 'pinned-id', body: 'Pinned', _count: { likes: 1 },
      });
      (prisma.thought.findMany as jest.Mock).mockResolvedValue(
        [12, 9, 5].map((likes) => ({ id: String(likes), body: 'Thought', _count: { likes } })),
      );

      const visit = await service.getHomeVisit('viewer', publicUserId);
      expect(visit).toMatchObject({
        bio: 'I like hiking.',
        ageGroup: null,
        region: 'India',
        primaryLanguage: 'Hindi',
        toli: { name: 'Orbit' },
        character: { definitionId: 'kai' },
        characterConfig: { hairColor: '#000000' },
        statusText: 'Exploring',
        giftsReceived: count,
        appreciationPoints: points ?? 0,
        thoughts: [
          { id: 'pinned-id', pinned: true, likeCount: 1 },
          { id: '12', pinned: false, likeCount: 12 },
          { id: '9', pinned: false, likeCount: 9 },
        ],
      });
      const publicThought = {
        authorId: owner.id,
        audience: 'public',
        status: 'active',
        deletedAt: null,
        hides: { none: { userId: 'viewer' } },
        reports: { none: { reporterId: 'viewer' } },
      };
      expect(prisma.thought.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: { ...publicThought, id: 'pinned-id' },
      }));
      expect(prisma.thought.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { ...publicThought, likes: { some: {} }, id: { not: 'pinned-id' } },
        orderBy: [{ likes: { _count: 'desc' } }, { createdAt: 'desc' }, { id: 'desc' }],
        take: 3,
      }));
      expect(prisma.socialGift.aggregate).toHaveBeenCalledWith({
        where: { recipientId: owner.id },
        _count: { _all: true },
        _sum: { appreciationPoints: true },
      });
      expect(prisma.home.findUnique).not.toHaveBeenCalled();
      expect(prisma.home.upsert).not.toHaveBeenCalled();
      expect(prisma.homeMembership.findUnique).not.toHaveBeenCalled();
      expect(fanout.publishUserEvent).not.toHaveBeenCalled();
      expect(voice.closeVoiceHome).not.toHaveBeenCalled();
      expect(visit).not.toHaveProperty('id');
    });

    it('uses visitor visibility in owner previews', async () => {
      const { service, prisma } = createService();
      (prisma.user.findFirst as jest.Mock).mockResolvedValue({
        ...owner,
        settings: {
          profileVisibility: {
            avatar: false, status: false, bio: false, age: true, region: false, primaryLanguage: false,
          },
          showGiftTotals: false,
        },
      });
      (prisma.thought.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.thought.findMany as jest.Mock).mockResolvedValue([]);

      await expect(service.getHomeVisit(owner.id, publicUserId)).resolves.toMatchObject({
        bio: null,
        ageGroup: '25-34',
        region: null,
        primaryLanguage: null,
        profilePicture: { avatarUrl: null, toliAvatarKey: null },
        characterVisible: false,
        characterConfig: null,
        character: null,
        statusText: null,
        statusExpiresAt: null,
        giftsReceived: null,
        appreciationPoints: null,
        thoughts: [],
      });
      expect(prisma.socialGift.aggregate).not.toHaveBeenCalled();
    });
  });

  it('reuses the existing Home when the user has membership', async () => {
    const { service, prisma } = createService();
    const home = { id: 'home-a', ownerId: 'user-1' };
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue({
      homeId: 'home-a',
      userId: 'user-1',
      home,
    });

    await expect(service.getInvitationHome('user-1')).resolves.toBe(home);
    expect(prisma.home.upsert).not.toHaveBeenCalled();
  });

  it('keeps a solo inviter out of Home while an invitation is pending', async () => {
    const { service, prisma, fanout } = createService();
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue(null);
    const created = { id: 'home-a', ownerId: 'user-1' };
    (prisma.home.upsert as jest.Mock).mockResolvedValue(created);

    await expect(service.getInvitationHome('user-1')).resolves.toBe(created);
    expect(prisma.home.upsert).toHaveBeenCalledWith({
      where: { ownerId: 'user-1' },
      create: { ownerId: 'user-1' },
      update: {},
    });
    await expect(service.getHomeState('user-1')).resolves.toBeNull();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(fanout.publishUserEvent).not.toHaveBeenCalled();
  });

  it('survives concurrent creation races via P2002 retry', async () => {
    const { service, prisma } = createService();
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue(null);
    (prisma.home.findUnique as jest.Mock).mockResolvedValue({
      id: 'home-a',
      ownerId: 'user-1',
    });
    (prisma.home.upsert as jest.Mock).mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );

    await expect(service.getInvitationHome('user-1')).resolves.toEqual({
      id: 'home-a',
      ownerId: 'user-1',
    });
  });

  it('returns null when the user has no Home', async () => {
    const { service, prisma } = createService();
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue(null);

    await expect(service.getHomeForUser('user-1')).resolves.toBeNull();
  });

  it('keeps the default Home state for a legacy solo membership', async () => {
    const { service, prisma } = createService();
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue({
      homeId: 'home-a',
      home: { memberships: [{ userId: 'user-1' }] },
    });

    await expect(service.getHomeState('user-1')).resolves.toBeNull();
  });

  it('destroys only via the owner and notifies all members', async () => {
    const { service, prisma, fanout } = createService();
    (prisma.home.findUnique as jest.Mock).mockResolvedValue({
      id: 'home-a',
      memberships: [
        { userId: 'owner-1', role: HomeMemberRole.OWNER },
        { userId: 'user-2', role: HomeMemberRole.PARTICIPANT },
      ],
    });
    (prisma.homeMembership.findMany as jest.Mock).mockResolvedValue([
      { userId: 'owner-1' },
      { userId: 'user-2' },
    ]);

    await expect(service.destroyHome('home-a', 'owner-1')).resolves.toEqual({
      homeId: 'home-a',
      removedUserIds: ['owner-1', 'user-2'],
    });
    expect(prisma.home.delete).toHaveBeenCalledWith({
      where: { id: 'home-a' },
    });
    expect(fanout.publishUserEvent).toHaveBeenCalledWith(
      ['owner-1', 'user-2'],
      'home:destroyed',
      { homeId: 'home-a', userId: 'owner-1' },
    );
  });

  it('closes the voice room on destroy, fail-open on SFU outage', async () => {
    const { service, prisma, voice } = createService();
    (prisma.home.findUnique as jest.Mock).mockResolvedValue({
      id: 'home-a',
      memberships: [{ userId: 'owner-1', role: HomeMemberRole.OWNER }],
    });
    (prisma.homeMembership.findMany as jest.Mock).mockResolvedValue([
      { userId: 'owner-1' },
    ]);
    (voice.closeVoiceHome as jest.Mock).mockResolvedValue(undefined);

    await expect(service.destroyHome('home-a', 'owner-1')).resolves.toEqual({
      homeId: 'home-a',
      removedUserIds: ['owner-1'],
    });
    expect(voice.closeVoiceHome).toHaveBeenCalledWith('home-a');

    (voice.closeVoiceHome as jest.Mock).mockRejectedValue(
      new Error('sfu down'),
    );
    await expect(service.destroyHome('home-a', 'owner-1')).resolves.toEqual(
      expect.objectContaining({ homeId: 'home-a' }),
    );
  });

  it('rejects destroy by participants and strangers', async () => {
    const { service, prisma } = createService();
    (prisma.home.findUnique as jest.Mock)
      .mockResolvedValueOnce({
        memberships: [{ userId: 'user-2', role: HomeMemberRole.PARTICIPANT }],
      })
      .mockResolvedValueOnce({ memberships: [] });

    await expect(service.destroyHome('home-a', 'user-2')).rejects.toThrow(
      'NOT_HOME_OWNER',
    );
    await expect(service.destroyHome('home-a', 'stranger')).rejects.toThrow(
      'NOT_HOME_MEMBER',
    );
    expect(prisma.home.delete).not.toHaveBeenCalled();
  });

  it('throws HOME_NOT_FOUND for unknown Homes', async () => {
    const { service, prisma } = createService();
    (prisma.home.findUnique as jest.Mock).mockResolvedValue(null);

    await expect(service.destroyHome('missing', 'user-1')).rejects.toThrow(
      'HOME_NOT_FOUND',
    );
  });

  it('returns null Home state when homeless', async () => {
    const { service, prisma } = createService();
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue(null);

    await expect(service.getHomeState('user-1')).resolves.toBeNull();
  });

  it('returns render-ready Home state in one call', async () => {
    const { service, prisma, presence } = createService();
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue({
      homeId: 'home-a',
      home: {
        id: 'home-a',
        ownerId: 'owner-1',
        memberships: [
          {
            userId: 'owner-1',
            role: HomeMemberRole.OWNER,
            joinedAt: new Date('2026-10-05T00:00:00.000Z'),
          },
          {
            userId: 'user-2',
            role: HomeMemberRole.PARTICIPANT,
            joinedAt: new Date('2026-10-05T00:01:00.000Z'),
          },
        ],
      },
    });
    (prisma.user.findMany as jest.Mock).mockResolvedValue([
      {
        id: 'owner-1',
        publicUserId: 'HT-OWNER001',
        settings: { profileVisibility: { avatar: false } },
        profile: {
          displayName: 'Owner',
          profilePictureType: 'toli',
          toliAvatarKey: 'flux_01',
          characterConfig: { gender: 'female' },
        },
      },
      {
        id: 'user-2',
        publicUserId: 'HT-USER0002',
        settings: { profileVisibility: { avatar: false } },
        profile: {
          displayName: 'Guest',
          profilePictureType: 'provider',
          avatarUrl: '/avatars/guest.png',
          characterConfig: { gender: 'male' },
        },
      },
    ]);
    (presence.presenceMap as jest.Mock).mockResolvedValue(
      new Map([
        ['owner-1', 'online'],
        ['user-2', 'offline'],
      ]),
    );
    (prisma.connection.findMany as jest.Mock).mockResolvedValue([]);

    const state = await service.getHomeState('owner-1');

    expect(state).toEqual({
      id: 'home-a',
      ownerId: 'owner-1',
      memberCount: 2,
      members: [
        {
          userId: 'owner-1',
          publicUserId: 'HT-OWNER001',
          displayName: 'Owner',
          avatarUrl: null,
          profilePicture: { type: 'toli', avatarUrl: null, toliAvatarKey: 'flux_01' },
          role: HomeMemberRole.OWNER,
          isOwner: true,
          isSelf: true,
          connectionStatus: 'self',
          presence: 'online',
          characterConfig: { gender: 'female' },
          character: null,
          joinedAt: new Date('2026-10-05T00:00:00.000Z'),
        },
        {
          userId: 'user-2',
          publicUserId: 'HT-USER0002',
          displayName: 'Guest',
          avatarUrl: null,
          profilePicture: { type: 'provider', avatarUrl: null, toliAvatarKey: null },
          role: HomeMemberRole.PARTICIPANT,
          isOwner: false,
          isSelf: false,
          connectionStatus: 'none',
          presence: 'offline',
          characterConfig: { gender: 'male' },
          character: null,
          joinedAt: new Date('2026-10-05T00:01:00.000Z'),
        },
      ],
    });
  });

  it('only classifies connections as in a Home when it has two or more members', async () => {
    const { service, prisma, presence } = createService();
    const futureStatus = new Date(Date.now() + 60_000);
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue({
      homeId: 'home-a',
      userId: 'viewer-1',
    });
    (prisma.connection.findMany as jest.Mock).mockResolvedValue([
      { requesterId: 'viewer-1', receiverId: 'free-1' },
      { requesterId: 'mate-1', receiverId: 'viewer-1' },
      { requesterId: 'viewer-1', receiverId: 'busy-1' },
      { requesterId: 'viewer-1', receiverId: 'private-1' },
    ]);
    (prisma.user.findMany as jest.Mock).mockResolvedValue([
      {
        id: 'free-1',
        publicUserId: 'HT-FREE0001',
        profile: {
          displayName: 'Free',
          characterConfig: null,
          avatarUrl: '/avatars/free.png',
          profilePictureType: 'provider',
          statusText: 'Open to Home invites',
          statusExpiresAt: futureStatus,
        },
      },
      {
        id: 'mate-1',
        publicUserId: 'HT-MATE0001',
        profile: {
          displayName: 'Mate',
          characterConfig: null,
          profilePictureType: 'toli',
          toliAvatarKey: 'mate-avatar',
        },
      },
      {
        id: 'busy-1',
        publicUserId: 'HT-BUSY0001',
        profile: { displayName: 'Busy', characterConfig: null, statusText: 'Taking a break', statusExpiresAt: new Date(0) },
      },
      {
        id: 'private-1',
        settings: { hideHomeOnline: true, profileVisibility: { avatar: false, status: false } },
        profile: {
          displayName: 'Private',
          avatarUrl: '/avatars/private.png',
          profilePictureType: 'toli',
          toliAvatarKey: 'private-avatar',
          statusText: 'Open to chat',
          statusExpiresAt: futureStatus,
        },
      },
    ]);
    (prisma.homeMembership.findMany as jest.Mock).mockResolvedValue([
      { userId: 'free-1', homeId: 'home-solo' },
      { userId: 'mate-1', homeId: 'home-a' },
      { userId: 'busy-1', homeId: 'home-b' },
    ]);
    (prisma.homeMembership.groupBy as jest.Mock).mockResolvedValue([
      { homeId: 'home-solo', _count: { homeId: 1 } },
      { homeId: 'home-a', _count: { homeId: 2 } },
      { homeId: 'home-b', _count: { homeId: 3 } },
    ]);
    (presence.presenceMap as jest.Mock).mockResolvedValue(
      new Map([
        ['free-1', 'online'],
        ['mate-1', 'online'],
        ['busy-1', 'offline'],
        ['private-1', 'offline'],
      ]),
    );

    jest.mocked(presence.offlineDurations).mockResolvedValue(new Map([['busy-1', 7200]]));
    const connections = await service.getHomeConnections('viewer-1');

    expect(presence.offlineDurations).toHaveBeenCalledWith(['busy-1']);
    expect(connections).toEqual([
      expect.objectContaining({
        userId: 'free-1',
        statusText: 'Open to Home invites',
        statusExpiresAt: futureStatus,
        profilePicture: { type: 'provider', avatarUrl: '/avatars/free.png', toliAvatarKey: null },
        presence: 'online',
        offlineForSeconds: null,
        homeState: 'AVAILABLE',
        homeMemberCount: null,
        canReceiveHomeInvites: false,
      }),
      expect.objectContaining({
        userId: 'mate-1',
        statusText: null,
        statusExpiresAt: null,
        profilePicture: { type: 'toli', avatarUrl: null, toliAvatarKey: 'mate-avatar' },
        homeState: 'MY_HOME',
        homeMemberCount: null,
      }),
      expect.objectContaining({
        userId: 'busy-1',
        statusText: null,
        statusExpiresAt: null,
        presence: 'offline',
        offlineForSeconds: 7200,
        homeState: 'OTHER_HOME',
        homeMemberCount: 3,
      }),
      expect.objectContaining({
        userId: 'private-1',
        statusText: null,
        statusExpiresAt: null,
        avatarUrl: null,
        profilePicture: { type: 'provider', avatarUrl: null, toliAvatarKey: null },
        presence: 'offline',
        offlineForSeconds: null,
      }),
    ]);
  });

  it('returns an empty connection list without connections', async () => {
    const { service, prisma } = createService();
    (prisma.homeMembership.findUnique as jest.Mock).mockResolvedValue(null);
    (prisma.connection.findMany as jest.Mock).mockResolvedValue([]);

    await expect(service.getHomeConnections('user-1')).resolves.toEqual([]);
  });
});
