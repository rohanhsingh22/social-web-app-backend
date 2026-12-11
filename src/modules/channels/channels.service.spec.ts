import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ChannelsService } from './channels.service';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { RedisService } from '@app/core/redis/redis.service';
import { ModerationService } from '@app/modules/moderation/moderation.service';
import { PresenceService } from '@app/realtime/presence/presence.service';
import { cityChannelSlug } from './channel-membership';

describe('ChannelsService', () => {
  const createService = () => {
    const channel = {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      upsert: jest.fn(),
    };
    const channelMessage = {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
    };
    const channelMessageReaction = {
      createMany: jest.fn(),
      deleteMany: jest.fn(),
      groupBy: jest.fn(),
      findMany: jest.fn(),
    };
    const profile = {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
    };
    const redisConnection = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue('OK'),
      del: jest.fn().mockResolvedValue(1),
      incr: jest.fn().mockResolvedValue(1),
      expire: jest.fn().mockResolvedValue(1),
    };
    const user = {
      findUnique: jest.fn(),
    };
    const userSettings = { findMany: jest.fn().mockResolvedValue([]) };
    const queryRaw = jest.fn().mockResolvedValue([]);
    const prisma = {
      channel,
      channelMessage,
      channelMessageReaction,
      profile,
      user,
      userSettings,
      homeMembership: { findUnique: jest.fn().mockResolvedValue(null) },
      $queryRaw: queryRaw,
      $transaction: jest.fn((run: (db: PrismaService) => unknown): unknown => run(prisma)),
    } as unknown as PrismaService;
    const config = {
      get: jest.fn().mockReturnValue('http://localhost:3000'),
    } as unknown as ConfigService;
    const redis = {
      connection: redisConnection,
    } as unknown as RedisService;
    const moderation = {
      moderateChatText: jest.fn(async (body: string) => body),
    } as unknown as ModerationService;
    const presence = { isUserOnline: jest.fn().mockResolvedValue(true) } as unknown as PresenceService;

    return {
      service: new ChannelsService(prisma, config, redis, moderation, presence),
      prisma,
      channel,
      channelMessage,
      channelMessageReaction,
      profile,
      user,
      queryRaw,
      redisConnection,
      moderation,
      presence,
    };
  };

  it('sets and removes one reaction per user and emoji, even on retry', async () => {
    const { service, channel, channelMessage, channelMessageReaction, user } = createService();
    channel.findFirst.mockResolvedValue({ type: 'region', visibility: 'public', slug: 'public-region', toliId: null });
    channelMessage.findFirst.mockResolvedValue({ id: 'message' });
    user.findUnique.mockResolvedValue({ status: 'active' });
    channelMessageReaction.createMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    channelMessageReaction.deleteMany.mockResolvedValue({ count: 1 });

    await expect(service.setMessageReaction('channel', 'message', 'viewer', 'heart', true)).resolves.toBe(true);
    await expect(service.setMessageReaction('channel', 'message', 'viewer', 'heart', true)).resolves.toBe(false);
    await expect(service.setMessageReaction('channel', 'message', 'viewer', 'heart', false)).resolves.toBe(true);
    const reaction = { messageId: 'message', userId: 'viewer', emoji: 'heart' };
    expect(channelMessageReaction.createMany).toHaveBeenCalledWith({ data: reaction, skipDuplicates: true });
    expect(channelMessageReaction.deleteMany).toHaveBeenCalledWith({ where: reaction });
  });

  it('rejects a new reaction on your own message but permits removing an existing one', async () => {
    const { service, channel, channelMessage, channelMessageReaction, user } = createService();
    channel.findFirst.mockResolvedValue({ type: 'region', visibility: 'public', slug: 'public-region', toliId: null });
    channelMessage.findFirst.mockResolvedValue({ id: 'message', senderId: 'viewer' });
    user.findUnique.mockResolvedValue({ status: 'active' });
    channelMessageReaction.deleteMany.mockResolvedValue({ count: 1 });
    await expect(service.setMessageReaction('channel', 'message', 'viewer', 'blob_thumbs_up', true)).rejects.toThrow('SELF_REACTION_NOT_ALLOWED');
    expect(channelMessageReaction.createMany).not.toHaveBeenCalled();
    await expect(service.setMessageReaction('channel', 'message', 'viewer', 'blob_thumbs_up', false)).resolves.toBe(true);
  });

  it('returns grouped counts and viewer selection only for accessible channel messages', async () => {
    const { service, channel, channelMessageReaction, profile, queryRaw } = createService();
    channel.findFirst.mockResolvedValue({ type: 'toli', visibility: 'private', slug: 'toli-room', toliId: 'toli' });
    await expect(service.getMessageReactions('channel', ['message'])).rejects.toThrow(NotFoundException);
    expect(channelMessageReaction.groupBy).not.toHaveBeenCalled();

    profile.findUnique.mockResolvedValue({ toliId: 'toli' });
    queryRaw.mockResolvedValue([{ otherUserId: 'blocked', unblockedAt: null, version: 'block' }]);
    channelMessageReaction.groupBy.mockResolvedValue([
      { messageId: 'message', emoji: 'heart', _count: { _all: 2 } },
      { messageId: 'message', emoji: 'fire', _count: { _all: 1 } },
    ]);
    channelMessageReaction.findMany.mockResolvedValue([{ messageId: 'message', emoji: 'heart' }]);

    await expect(service.getMessageReactions('channel', ['message'], 'viewer')).resolves.toEqual({
      message: [{ emoji: 'heart', count: 2, reacted: true }, { emoji: 'fire', count: 1, reacted: false }],
    });
    expect(channelMessageReaction.groupBy).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        message: expect.objectContaining({ channelId: 'channel', status: 'active', senderId: { notIn: ['blocked'] } }),
        NOT: [{ userId: 'blocked' }],
      }),
    }));
  });

  it('creates a private city room and isolates same-name cities by state', async () => {
    const { service, channel, profile, channelMessage } = createService();
    const location = { country: 'India', state: 'West Bengal', city: 'Kolkata' };
    profile.findUnique.mockResolvedValueOnce({ ...location, city: null });
    await expect(service.getMyCityChannel('viewer')).resolves.toBeNull();
    expect(channel.upsert).not.toHaveBeenCalled();

    profile.findUnique.mockResolvedValueOnce(location);
    channel.upsert.mockImplementation(({ create }) => ({ ...create, id: 'room', isActive: true }));
    const room = await service.getMyCityChannel('viewer');
    expect(room).toMatchObject({ type: 'region', visibility: 'private', name: 'Kolkata' });
    expect(room).not.toBeNull();
    if (!room) throw new Error('Expected a city room');

    profile.findMany.mockResolvedValue([
      { ...location, city: ' kolkata ', userId: 'same-city' },
      { ...location, state: 'Other state', userId: 'different-city' },
    ]);
    await expect(
      service.getMembershipChannelMemberIds(room.slug, ['same-city', 'different-city']),
    ).resolves.toEqual(new Set(['same-city']));

    channel.findFirst.mockResolvedValue(room);
    await expect(service.getMessages(room.slug, undefined, undefined, 'different-city'))
      .rejects.toThrow(NotFoundException);
    await expect(service.getMessages(room.slug)).rejects.toThrow(NotFoundException);
    expect(channelMessage.findMany).not.toHaveBeenCalled();
  });

  it('lists only matching profiles who share their city, and checks viewer access before listing', async () => {
    const { service, channel, profile } = createService();
    const city = { country: 'India', state: 'West Bengal', city: 'Kolkata' };
    const channelId = 'ab671b85-f20e-48d0-99c3-3eaca289e5d1';
    channel.findFirst.mockResolvedValue({ id: channelId, slug: cityChannelSlug(city), type: 'region', visibility: 'private' });
    profile.findMany.mockResolvedValueOnce([{ userId: 'viewer', ...city, state: 'Other' }]);
    await expect(service.getMembershipChannelRoster('viewer', channelId)).rejects.toThrow(NotFoundException);
    expect(profile.findMany).toHaveBeenCalledTimes(1);

    profile.findMany
      .mockResolvedValueOnce([{ userId: 'viewer', ...city }])
      .mockResolvedValueOnce([
        { userId: 'viewer', ...city },
        { userId: 'match', ...city, city: '  KOLKATA ' },
        { userId: 'different', ...city, state: 'Other' },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ userId: 'viewer', ...city }]);
    profile.count.mockResolvedValue(2);

    await expect(service.getMembershipChannelRoster('viewer', channelId)).resolves.toMatchObject({ totalCount: 2 });
    expect(profile.count).toHaveBeenCalledWith({ where: expect.objectContaining({
      userId: { in: ['viewer', 'match'] },
      AND: [{ OR: [{ userId: 'viewer' }, { user: { settings: { profileVisibility: { path: ['city'], equals: true } } } }] }],
    }) });
  });

  it('requires a birth date and limits an age room to the current age group', async () => {
    const { service, channel, profile, channelMessage } = createService();
    const currentYear = new Date().getUTCFullYear();
    const teenBirthDate = new Date(Date.UTC(currentYear - 16, 0, 1));
    profile.findUnique.mockResolvedValueOnce({ dob: null });
    await expect(service.getMyAgeChannel('viewer')).resolves.toBeNull();
    expect(channel.upsert).not.toHaveBeenCalled();

    profile.findUnique.mockResolvedValueOnce({ dob: teenBirthDate });
    channel.upsert.mockImplementation(({ create }) => ({ ...create, id: 'teen-room', isActive: true }));
    const room = await service.getMyAgeChannel('viewer');
    expect(room).toMatchObject({ type: 'age', visibility: 'private', slug: 'age-group-13-17' });
    if (!room) throw new Error('Expected an age room');

    profile.findMany.mockResolvedValue([
      { dob: teenBirthDate, userId: 'teen' },
      { dob: new Date(Date.UTC(currentYear - 18, 0, 1)), userId: 'adult' },
      { dob: null, userId: 'no-birth-date' },
    ]);
    await expect(
      service.getMembershipChannelMemberIds(room.slug, ['teen', 'adult', 'no-birth-date']),
    ).resolves.toEqual(new Set(['teen']));

    channel.findFirst.mockResolvedValue(room);
    await expect(service.getMessages(room.slug, undefined, undefined, 'adult'))
      .rejects.toThrow(NotFoundException);
    await expect(service.getMessages(room.slug)).rejects.toThrow(NotFoundException);
    expect(channelMessage.findMany).not.toHaveBeenCalled();
  });

  it('offers a Home invitation only while an eligible sender is online', async () => {
    const { service, channelMessage, presence } = createService();
    channelMessage.findFirst.mockResolvedValue({
      senderId: 'sender',
      createdAt: new Date(),
      channel: { toliId: null },
      sender: { homeMembership: null, settings: null },
    });
    jest.mocked(presence.isUserOnline).mockResolvedValueOnce(false);

    await expect(service.getMessageSenderPresence('viewer', 'message')).resolves.toMatchObject({
      online: false,
      homeAction: null,
    });
    await expect(service.getMessageSenderPresence('viewer', 'message')).resolves.toMatchObject({
      online: true,
      homeAction: 'invite',
    });
    expect(presence.isUserOnline).toHaveBeenCalledWith('sender');
    expect(channelMessage.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: 'message',
        senderId: { not: 'viewer' },
        sender: {
          status: 'active',
          OR: [{ settings: null }, { settings: { hideHomeOnline: false } }],
        },
      }),
    }));
  });

  it('does not check presence for a message hidden by an unblock cutoff', async () => {
    const { service, channelMessage, presence, queryRaw } = createService();
    const date = new Date();
    channelMessage.findFirst.mockResolvedValue({
      senderId: 'sender',
      createdAt: date,
      channel: { toliId: null },
    });
    queryRaw.mockResolvedValue([{ otherUserId: 'sender', unblockedAt: date }]);

    await expect(service.getMessageSenderPresence('viewer', 'message')).resolves.toMatchObject({
      online: false,
      homeMemberCount: null,
      homeAction: null,
    });
    expect(presence.isUserOnline).not.toHaveBeenCalled();
  });

  it.each([[3, 'join'], [4, null]])('reports a Home with %s members and action %s', async (count, homeAction) => {
    const { service, channelMessage } = createService();
    channelMessage.findFirst.mockResolvedValue({
      senderId: 'sender',
      createdAt: new Date(),
      channel: { toliId: null },
      sender: {
        homeMembership: { home: { _count: { memberships: count } } },
        settings: null,
      },
    });

    await expect(service.getMessageSenderPresence('viewer', 'message')).resolves.toEqual({
      online: true,
      homeMemberCount: count,
      homeAction,
    });
  });

  it('lists active public channels in stable order', async () => {
    const { service, channel } = createService();
    channel.findMany.mockResolvedValue([{ slug: 'general' }]);

    await expect(service.listPublicChannels()).resolves.toEqual([
      { slug: 'general' },
    ]);
    expect(channel.findMany).toHaveBeenCalledWith({
      where: {
        isActive: true,
        visibility: 'public',
        type: { not: 'toli' },
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
  });

  it('uses the signed-in member’s Toli and rejects another Toli’s channel ID', async () => {
    const { service, profile, channel } = createService();
    profile.findUnique.mockResolvedValue({ toliId: 'flux-id' });
    channel.findFirst.mockResolvedValue({
      id: 'flux-channel',
      toliId: 'flux-id',
    });

    await expect(
      service.getMyToliMembers('viewer', 'wave-channel'),
    ).rejects.toThrow('TOLI_CHANNEL_ACCESS_DENIED');
    expect(profile.findMany).not.toHaveBeenCalled();
    expect(profile.count).not.toHaveBeenCalled();
  });

  it('filters Toli history by current membership before pagination and bypasses stale message caches', async () => {
    const { service, profile, channel, channelMessage, redisConnection } =
      createService();
    profile.findUnique.mockResolvedValue({ toliId: 'flux-id' });
    channel.findFirst.mockResolvedValue({ id: 'flux-channel', toliId: 'flux-id' });
    channelMessage.findMany.mockResolvedValue([]);

    await service.getToliMessages('viewer', undefined, '50', 'flux-channel');
    expect(channelMessage.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        channelId: 'flux-channel',
        status: 'active',
        sender: { profile: { toliId: 'flux-id' } },
        channel: { toli: { profiles: { some: { userId: 'viewer' } } } },
      },
      take: 51,
    }));
    expect(redisConnection.get).not.toHaveBeenCalled();
    expect(redisConnection.set).not.toHaveBeenCalled();
  });

  it.each([false, true])('filters incoming and outgoing blocks before pagination (Toli: %s)', async (isToli) => {
    const { service, profile, channel, channelMessage, queryRaw, redisConnection } =
      createService();
    profile.findUnique.mockResolvedValue({ toliId: 'toli-id' });
    channel.findFirst.mockResolvedValue({
      id: 'room',
      toliId: isToli ? 'toli-id' : null,
    });
    const unblockedAt = new Date('2026-12-03T00:00:00Z');
    queryRaw.mockResolvedValue([
      { version: 'a', unblockedAt: null, otherUserId: 'outgoing' },
      { version: 'b', unblockedAt: null, otherUserId: 'incoming' },
      { version: 'c', unblockedAt, otherUserId: 'unblocked' },
    ]);
    channelMessage.findMany.mockResolvedValue([]);

    const page = isToli
      ? await service.getToliMessages('viewer', undefined, '2')
      : await service.getMessages('general', undefined, '2', 'viewer');

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(channelMessage.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        senderId: { notIn: ['outgoing', 'incoming'] },
        NOT: [{ senderId: 'unblocked', createdAt: { lte: unblockedAt } }],
      }),
      take: 3,
    }));
    expect(page.visibilityKey).toMatch(/^[a-f0-9]{64}$/);
    expect(redisConnection.get).not.toHaveBeenCalled();
    expect(redisConnection.set).not.toHaveBeenCalled();
  });

  it('paginates its own Toli roster and respects avatar and online visibility', async () => {
    const { service, profile, channel } = createService();
    profile.findUnique.mockResolvedValue({ toliId: 'flux-id' });
    channel.findFirst.mockResolvedValue({
      id: 'flux-channel',
      toliId: 'flux-id',
    });
    const profiles = Array.from({ length: 51 }, (_, index) => ({
      userId: `internal-${index}`,
      username: `username-${index}`,
      displayName: `Flux member ${index}`,
      displayNameNormalized: `member-${index}`,
      avatarUrl: '/avatar.png',
      profilePictureType: 'toli',
      toliAvatarKey: 'flux-avatar',
      user: {
        publicUserId: `public-${index}`,
        status: 'active',
        settings: { profileVisibility: { avatar: false }, hideHomeOnline: index === 1 },
      },
    }));
    profiles[49].displayName = 'Rohan';
    profiles[49].displayNameNormalized = 'rohan';
    profiles[50].displayName = 'rohan';
    profiles[50].displayNameNormalized = 'rohan';
    profile.findMany.mockResolvedValue(profiles);
    profile.count.mockResolvedValue(73);

    const result = await service.getMyToliMembers(
      'viewer',
      'flux-channel',
      'last',
    );
    expect(profile.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          toliId: 'flux-id',
          toli: { profiles: { some: { userId: 'viewer' } } },
          displayNameNormalized: { gt: 'last' },
          user: {
            status: { not: 'banned' },
            blocksMade: { none: { blockedUserId: 'viewer' } },
            blocksReceived: { none: { blockerId: 'viewer' } },
          },
        },
        orderBy: [{ displayNameNormalized: 'asc' }, { displayName: 'asc' }],
        take: 51,
      }),
    );
    expect(result.members).toHaveLength(50);
    expect(profile.count).toHaveBeenCalledWith({
      where: {
        toliId: 'flux-id',
        toli: { profiles: { some: { userId: 'viewer' } } },
        user: {
          status: { not: 'banned' },
          blocksMade: { none: { blockedUserId: 'viewer' } },
          blocksReceived: { none: { blockerId: 'viewer' } },
        },
      },
    });
    expect(result.totalCount).toBe(73);
    expect(result.nextCursor).toBe('TOLI:["rohan","Rohan"]');
    expect(result.members[0]).toMatchObject({
      id: 'public-0',
      displayName: 'Flux member 0',
      profilePicture: { avatarUrl: null, toliAvatarKey: null },
      online: true,
    });
    expect(result.members[1].online).toBe(false);
    expect(result.members[0]).not.toHaveProperty('userId');

    profile.findMany.mockResolvedValueOnce(profiles.slice(50));
    const next = await service.getMyToliMembers(
      'viewer',
      'flux-channel',
      result.nextCursor ?? undefined,
    );
    expect(profile.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [
            { displayNameNormalized: { gt: 'rohan' } },
            { displayNameNormalized: 'rohan', displayName: { gt: 'Rohan' } },
          ],
        }),
      }),
    );
    expect(next.members).toMatchObject([{ displayName: 'rohan' }]);
  });

  it('falls back to the first public channel when no default exists', async () => {
    const { service, channel } = createService();
    channel.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ slug: 'english' });

    await expect(service.getDefaultChannel()).resolves.toEqual({
      slug: 'english',
    });
    expect(channel.findFirst).toHaveBeenCalledTimes(2);
  });

  it('reuses channel metadata cached by the public channel list', async () => {
    const { service, channel, channelMessage } = createService();
    const cachedChannel = { id: 'channel-id', slug: 'general' };
    channel.findMany.mockResolvedValue([cachedChannel]);
    channelMessage.findMany.mockResolvedValue([]);

    await service.listPublicChannels();
    await service.getMessages('general', undefined, '50');

    expect(channel.findFirst).not.toHaveBeenCalled();
    expect(channelMessage.findMany).toHaveBeenCalledTimes(1);
  });

  it('throws when a requested channel does not exist', async () => {
    const { service, channel } = createService();
    channel.findFirst.mockResolvedValue(null);

    await expect(service.getBySlug('missing')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('returns channel messages with next cursor and safe sender profile', async () => {
    const { service, channel, channelMessage } = createService();
    channel.findFirst.mockResolvedValue({
      id: 'channel-id',
      slug: 'general',
    });
    channelMessage.findMany.mockResolvedValue([
      {
        id: 'message-2',
        createdAt: new Date('2026-05-16T06:02:00.000Z'),
        sender: { id: 'user-2', profile: { username: 'two' } },
      },
      {
        id: 'message-1',
        createdAt: new Date('2026-05-16T06:01:00.000Z'),
        sender: { id: 'user-1', profile: { username: 'one' } },
      },
    ]);

    await expect(service.getMessages('general', undefined, '1')).resolves.toEqual(
      {
        channel: {
          id: 'channel-id',
          slug: 'general',
        },
        messages: [
          {
            id: 'message-2',
            createdAt: new Date('2026-05-16T06:02:00.000Z'),
            sender: {
              id: 'user-2',
              profile: {
                username: 'two',
                displayName: 'Unknown',
                avatarUrl: null,
                profileUrl: 'http://localhost:3000/profiles/two',
                profilePicture: {
                  type: 'provider',
                  avatarUrl: null,
                  toliAvatarKey: null,
                },
                toli: null,
              },
            },
          },
        ],
        pageInfo: {
          hasMore: true,
          nextCursor: '2026-05-16T06:02:00.000Z',
        },
      },
    );
    expect(channelMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 2,
        include: {
          sender: {
            select: {
              id: true,
              publicUserId: true,
              profile: {
                select: {
                  username: true,
                  displayName: true,
                  avatarUrl: true,
                  profilePictureType: true,
                  toliAvatarKey: true,
                  toli: { select: { id: true, name: true } },
                },
              },
            },
          },
        },
      }),
    );
  });

  it('returns the unified identity card on channel messages', async () => {
    const { service, channel, channelMessage } = createService();
    channel.findFirst.mockResolvedValue({
      id: 'channel-id',
      slug: 'general',
    });
    channelMessage.findMany.mockResolvedValue([
      {
        id: 'message-1',
        createdAt: new Date('2026-05-16T06:01:00.000Z'),
        sender: {
          id: 'user-1',
          publicUserId: 'HT-7K4M9Q2X',
          profile: {
            username: 'one',
            displayName: 'One',
            avatarUrl: null,
            profilePictureType: 'toli',
            toliAvatarKey: 'vector_01',
            toli: { id: 'toli-id', name: 'Vector' },
          },
        },
      },
    ]);

    await expect(service.getMessages('general', undefined, '1')).resolves.toEqual(
      expect.objectContaining({
        messages: [
          expect.objectContaining({
            sender: expect.objectContaining({
              publicUserId: 'HT-7K4M9Q2X',
              profile: expect.objectContaining({
                displayName: 'One',
                avatarUrl: null,
                profilePicture: expect.objectContaining({
                  type: 'toli',
                  toliAvatarKey: 'vector_01',
                }),
                toli: { id: 'toli-id', name: 'Vector' },
              }),
            }),
          }),
        ],
      }),
    );
  });

  it('hides avatars of senders who disabled avatar visibility', async () => {
    const { service, channel, channelMessage, prisma } = createService();
    channel.findFirst.mockResolvedValue({
      id: 'channel-id',
      slug: 'general',
    });
    channelMessage.findMany.mockResolvedValue([
      {
        id: 'message-1',
        createdAt: new Date('2026-05-16T06:01:00.000Z'),
        sender: {
          id: 'user-9',
          profile: {
            username: 'nine',
            displayName: 'Nine',
            avatarUrl: 'https://example.com/nine.png',
            profilePictureType: 'toli',
            toliAvatarKey: 'vector_01',
            toli: { id: 'toli-id', name: 'Vector' },
          },
        },
      },
    ]);
    jest.mocked(prisma.userSettings.findMany).mockResolvedValue([
      { userId: 'user-9', profileVisibility: { avatar: false } },
    ] as never);

    const result = await service.getMessages('general', undefined, '1');

    expect(result.messages[0]?.sender.profile?.avatarUrl).toBeNull();
    expect(result.messages[0]?.sender.profile?.profilePicture).toEqual({
      type: 'provider',
      avatarUrl: null,
      toliAvatarKey: null,
    });
  });

  it('rejects invalid message cursors', async () => {
    const { service, channel } = createService();
    channel.findFirst.mockResolvedValue({
      id: 'channel-id',
      slug: 'general',
    });

    await expect(service.getMessages('general', 'not-a-date')).rejects.toThrow(
      BadRequestException,
    );
  });

  it('caches raw rows so Toli avatars survive cache reads', async () => {
    const { service, channel, channelMessage, redisConnection } =
      createService();
    channel.findFirst.mockResolvedValue({
      id: 'channel-id',
      slug: 'general',
    });
    channelMessage.findMany.mockResolvedValue([
      {
        id: 'message-1',
        createdAt: new Date('2026-05-16T06:01:00.000Z'),
        sender: {
          id: 'user-2',
          publicUserId: 'HT-7K4M9Q2X',
          profile: {
            username: 'two',
            displayName: 'Two',
            avatarUrl: 'https://provider.example/photo.png',
            profilePictureType: 'toli',
            toliAvatarKey: 'vector_01',
            toli: { id: 'toli-id', name: 'Vector' },
          },
        },
      },
    ]);

    const first = await service.getMessages('general', undefined, '50');
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0]).toEqual(
      expect.objectContaining({
        sender: expect.objectContaining({
          profile: expect.objectContaining({
            profilePicture: expect.objectContaining({
              type: 'toli',
              toliAvatarKey: 'vector_01',
            }),
          }),
        }),
      }),
    );

    // The cache must hold raw rows (scalars), not mapped cards: mapping
    // twice drops the Toli key and flips senders to provider/initial.
    expect(redisConnection.set).toHaveBeenCalledTimes(1);
    const stored = JSON.parse(
      redisConnection.set.mock.calls[0][1] as string,
    ) as {
      messages: Array<{ sender: { profile: Record<string, unknown> } }>;
    };
    expect(stored.messages[0].sender.profile).toEqual(
      expect.objectContaining({
        profilePictureType: 'toli',
        toliAvatarKey: 'vector_01',
      }),
    );
    expect(
      stored.messages[0].sender.profile.profilePicture,
    ).toBeUndefined();

    // Second call is served from cache without DB access, with the Toli
    // avatar still intact.
    redisConnection.get.mockResolvedValue(
      redisConnection.set.mock.calls[0][1],
    );
    channelMessage.findMany.mockClear();

    const second = await service.getMessages('general', undefined, '50');
    expect(channelMessage.findMany).not.toHaveBeenCalled();
    expect(second.messages).toHaveLength(1);
    expect(second.messages[0]).toEqual(
      expect.objectContaining({
        sender: expect.objectContaining({
          profile: expect.objectContaining({
            profilePicture: expect.objectContaining({
              type: 'toli',
              toliAvatarKey: 'vector_01',
            }),
          }),
        }),
      }),
    );
  });

  it('rejects sends from banned or muted users with a fresh status check', async () => {
    const { service, user } = createService();
    user.findUnique.mockResolvedValue({ id: 'user-9', status: 'banned' });

    await expect(
      service.persistChannelMessage('channel-1', 'user-9', 'hello'),
    ).rejects.toThrow('USER_BANNED');

    user.findUnique.mockResolvedValue({ id: 'user-9', status: 'muted' });

    await expect(
      service.persistChannelMessage('channel-1', 'user-9', 'hello'),
    ).rejects.toThrow('USER_MUTED');

    expect(user.findUnique).toHaveBeenCalledWith({
      where: { id: 'user-9' },
      select: { id: true, status: true },
    });
  });

  it('rejects oversized messages even when called outside the socket gateway', async () => {
    const { service, channelMessage } = createService();
    await expect(
      service.persistChannelMessage('channel-1', 'user-9', 'x'.repeat(151)),
    ).rejects.toThrow('MESSAGE_TOO_LONG');
    expect(channelMessage.create).not.toHaveBeenCalled();
  });

  it('persists and returns masked channel text', async () => {
    const { service, user, channelMessage, moderation } = createService();
    user.findUnique.mockResolvedValue({ id: 'sender', status: 'active' });
    jest.mocked(moderation.moderateChatText).mockResolvedValueOnce('Hello *');
    channelMessage.create.mockResolvedValue({
      id: 'message', channelId: 'channel', senderId: 'sender', body: 'Hello *',
      createdAt: new Date(), sender: { id: 'sender', profile: null },
    });

    await expect(service.persistChannelMessage('channel', 'sender', 'Hello sex'))
      .resolves.toMatchObject({ body: 'Hello *' });
    expect(channelMessage.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ body: 'Hello *' }),
    }));
  });

  it('requires a Toli before resolving the personal Toli room', async () => {
    const { service, profile } = createService();
    profile.findUnique.mockResolvedValue({ toliId: null });

    await expect(service.getMyToliChannel('user-1')).rejects.toThrow(
      'TOLI_REQUIRED',
    );
  });

  it('resolves the personal Toli room for members', async () => {
    const { service, channel, profile } = createService();
    profile.findUnique.mockResolvedValue({ toliId: 'vector-id' });
    channel.findFirst.mockResolvedValue({
      id: 'toli-channel-1',
      slug: 'toli-vector',
      toliId: 'vector-id',
    });

    await expect(service.getMyToliChannel('user-1')).resolves.toEqual(
      expect.objectContaining({ id: 'toli-channel-1' }),
    );
    expect(channel.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { toliId: 'vector-id', isActive: true } }),
    );
  });

  it('checks Toli room access without leaking other rooms', async () => {
    const { service, profile } = createService();

    await expect(
      service.hasToliChannelAccess(undefined, { toliId: 'vector-id' }),
    ).resolves.toBe(false);
    await expect(
      service.hasToliChannelAccess('user-1', { toliId: null }),
    ).resolves.toBe(true);

    profile.findUnique.mockResolvedValue({ toliId: 'vector-id' });
    await expect(
      service.hasToliChannelAccess('user-1', { toliId: 'vector-id' }),
    ).resolves.toBe(true);

    profile.findUnique.mockResolvedValue({ toliId: 'wave-id' });
    await expect(
      service.hasToliChannelAccess('user-1', { toliId: 'vector-id' }),
    ).resolves.toBe(false);
  });

  it('never serves a stale write that lands after an invalidation', async () => {
    // Map-backed Redis double with real incr semantics.
    const store = new Map<string, string>();
    const counters = new Map<string, number>();
    const redisConnection = {
      get: jest.fn((key: string) =>
        Promise.resolve(store.has(key) ? (store.get(key) as string) : null),
      ),
      set: jest.fn((key: string, value: string) => {
        store.set(key, value);
        return Promise.resolve('OK');
      }),
      del: jest.fn((...keys: string[]) => {
        let removed = 0;
        for (const key of keys) {
          if (store.delete(key)) {
            removed += 1;
          }
        }
        return Promise.resolve(removed);
      }),
      incr: jest.fn((key: string) => {
        // Real Redis persists the counter so later GETs observe it.
        const current = store.has(key)
          ? Number(store.get(key))
          : (counters.get(key) ?? 0);
        const next = current + 1;
        counters.set(key, next);
        store.set(key, String(next));
        return Promise.resolve(next);
      }),
      expire: jest.fn(() => Promise.resolve(1)),
    };
    const channel = { findMany: jest.fn(), findFirst: jest.fn() };
    const channelMessage = { findMany: jest.fn(), create: jest.fn() };
    const prisma = {
      channel,
      channelMessage,
      profile: { findUnique: jest.fn() },
      user: {
        findUnique: jest.fn().mockResolvedValue({ id: 'user-2', status: 'active' }),
      },
      userSettings: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;
    const config = {
      get: jest.fn().mockReturnValue('http://localhost:3000'),
    } as unknown as ConfigService;
    const redis = { connection: redisConnection } as unknown as RedisService;
    const moderation = {
      moderateChatText: jest.fn(async (body: string) => body),
    } as unknown as ModerationService;
    const service = new ChannelsService(prisma, config, redis, moderation, {} as PresenceService);

    const senderProfile = {
      username: 'one',
      displayName: 'One',
      avatarUrl: null,
      profilePictureType: 'provider',
      toliAvatarKey: null,
      toli: null,
    };
    const messageOne = {
      id: 'message-1',
      channelId: 'channel-id',
      senderId: 'user-1',
      body: 'hello',
      status: 'active',
      createdAt: new Date('2026-05-16T06:01:00.000Z'),
      deletedAt: null,
      deletedBy: null,
      sender: { id: 'user-1', publicUserId: 'HT-AAAA', profile: senderProfile },
    };
    const messageTwo = {
      ...messageOne,
      id: 'message-2',
      senderId: 'user-2',
      body: 'hello again',
      createdAt: new Date('2026-05-16T06:02:00.000Z'),
      sender: {
        id: 'user-2',
        publicUserId: 'HT-BBBB',
        profile: senderProfile,
      },
    };
    channel.findFirst.mockResolvedValue({ id: 'channel-id', slug: 'general' });

    // Request A misses the cache and stalls inside its DB read. The gate
    // proves A's generation was captured BEFORE B invalidates (in
    // production this ordering comes from real DB latency).
    let releaseDb!: (rows: unknown[]) => void;
    let dbStarted!: () => void;
    const dbStartedGate = new Promise<void>((resolve) => {
      dbStarted = resolve;
    });
    const slowDb = new Promise<unknown[]>((resolve) => {
      releaseDb = resolve;
    });
    channelMessage.findMany.mockImplementationOnce(() => {
      dbStarted();
      return slowDb;
    });
    const pendingFirst = service.getMessages('general', undefined, '50');
    await dbStartedGate;

    // Request B publishes a new message (bumps the cache generation).
    channelMessage.create.mockResolvedValue(messageTwo);
    channelMessage.findMany.mockImplementation((args: { take?: number }) =>
      Promise.resolve([messageTwo, messageOne].slice(0, args.take ?? 100)),
    );
    await service.createMessage('channel-id', 'user-2', 'hello again');

    // Request A's stale DB result lands AFTER the invalidation.
    releaseDb([messageOne]);
    const staleServed = await pendingFirst;
    expect(staleServed.messages.map((m) => m.id)).toEqual(['message-1']);

    // The stale write is fire-and-forget: wait until it lands, then prove
    // it went to the abandoned generation.
    for (let i = 0; i < 100 && ![...store.keys()].some((k) => k.includes(':g0:')); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const staleKeys = [...store.keys()].filter((key) => key.includes(':g0:'));
    expect(staleKeys.length).toBeGreaterThan(0);
    const fresh = await service.getMessages('general', undefined, '50');
    expect(fresh.messages.map((m) => m.id)).toEqual(['message-1', 'message-2']);
  });

  it('ignores non-UUID values for Toli channel lookup', async () => {
    const { service, channel } = createService();

    await expect(service.getToliChannelById('general')).resolves.toBeNull();
    expect(channel.findFirst).not.toHaveBeenCalled();
  });
});
