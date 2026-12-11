import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ThoughtsService } from '@app/modules/thoughts/thoughts.service';
import { ToliService } from '@app/modules/toli/toli.service';
import { FanoutService } from '@app/realtime/fanout/fanout.service';
import { ProfilesService } from './profiles.service';
import { PrismaService } from '@app/core/prisma/prisma.service';

describe('ProfilesService', () => {
  it('shows the likes total only to the owner or when the owner opts in', async () => {
    const findUnique = jest.fn().mockResolvedValue({
      id: 'owner', status: 'active', settings: { profileVisibility: {} }, blocksMade: [], blocksReceived: [],
    });
    const query = jest.fn().mockResolvedValue([{ total: 7 }]);
    const prisma = { user: { findUnique }, $queryRaw: query } as unknown as PrismaService;
    const service = new ProfilesService(prisma, {} as ToliService, {} as ThoughtsService, {} as FanoutService);
    await expect(service.getMessageLikes('other', 'HT-OWNER')).resolves.toEqual({ totalLikes: null });
    expect(query).not.toHaveBeenCalled();
    await expect(service.getMessageLikes('owner')).resolves.toEqual({ totalLikes: 7 });
    findUnique.mockResolvedValueOnce({ id: 'owner', status: 'active', settings: { profileVisibility: { messageLikes: true } }, blocksMade: [], blocksReceived: [] });
    await expect(service.getMessageLikes('other', 'HT-OWNER')).resolves.toEqual({ totalLikes: 7 });
    findUnique.mockResolvedValueOnce({ id: 'owner', status: 'active', settings: { profileVisibility: { messageLikes: true } }, blocksMade: [{ id: 'block' }], blocksReceived: [] });
    await expect(service.getMessageLikes('other', 'HT-OWNER')).rejects.toThrow('PROFILE_NOT_FOUND');
  });
  it('returns visitor avatars only when the visitor allows them', async () => {
    const profile = {
      username: 'visitor', displayName: 'Visitor', avatarUrl: 'https://example.com/avatar.png',
      profilePictureType: 'toli', toliAvatarKey: 'vector_01', toli: null,
    };
    const findMany = jest.fn().mockResolvedValue([
      { visitedAt: new Date(), visitor: { publicUserId: 'visible', profile, settings: { profileVisibility: { avatar: true } } } },
      { visitedAt: new Date(), visitor: { publicUserId: 'hidden', profile, settings: { profileVisibility: { avatar: false } } } },
    ]);
    const prisma = { profileVisit: { findMany } } as unknown as PrismaService;
    const service = new ProfilesService(prisma, {} as ToliService, {} as ThoughtsService, {} as FanoutService);
    const visitors = await service.getVisitors('owner');
    expect(visitors[0].profilePicture).toEqual({ type: 'toli', avatarUrl: null, toliAvatarKey: 'vector_01' });
    expect(visitors[1]).toEqual(expect.objectContaining({
      avatarUrl: null, profilePicture: { type: 'provider', avatarUrl: null, toliAvatarKey: null },
    }));
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ visitor: expect.objectContaining({
        settings: { shareProfileVisits: true },
        blocksMade: { none: { blockedUserId: 'owner' } },
        blocksReceived: { none: { blockerId: 'owner' } },
      }) }),
    }));
  });

  const createService = () => {
    const profile = {
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    const user = {
      findUnique: jest.fn(),
    };
    const thought = { findFirst: jest.fn() };
    const wallet = { upsert: jest.fn() };
    const coinTransaction = { create: jest.fn() };
    const notification = { create: jest.fn() };
    const prisma: PrismaService = {
      profile,
      user,
      thought,
      eventCoinWallet: wallet,
      eventCoinTransaction: coinTransaction,
      notification,
      $transaction: (run: (tx: PrismaService) => unknown): unknown => run(prisma),
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: jest.fn().mockResolvedValue([{ count: 0, members: [] }]),
    } as unknown as PrismaService;
    const toliService = {
      findToliById: jest.fn(),
    } as unknown as ToliService;
    const thoughtsService = {
      recordEvent: jest.fn(),
    } as unknown as ThoughtsService;
    const fanout = {
      publishUserEvent: jest.fn().mockResolvedValue(undefined),
    } as unknown as FanoutService;

    return {
      service: new ProfilesService(prisma, toliService, thoughtsService, fanout),
      wallet,
      coinTransaction,
      notification,
      profile,
      user,
      thought,
      toliService,
      fanout,
    };
  };

  it('updates the current profile and marks it complete when required fields exist', async () => {
    const { service, profile } = createService();
    const storedProfile = {
      userId: 'user-id',
      username: 'new_name',
      displayName: 'New Name',
      displayNameNormalized: 'new name',
      avatarUrl: null,
      profilePictureType: 'provider',
      toliAvatarKey: null,
      bio: null,
      dob: new Date('2000-01-01T00:00:00.000Z'),
      ageGroup: '26-35',
      gender: null,
      characterConfig: null,
      region: 'Delhi',
      city: null,
      primaryLanguage: 'Hindi',
      languages: ['Hindi', 'English'],
      interests: [],
      isComplete: true,
      createdAt: new Date('2026-05-16T06:00:00.000Z'),
      updatedAt: new Date('2026-05-16T06:00:00.000Z'),
      toli: null,
      user: { publicUserId: 'HT-7K4M9Q2X' },
    };
    profile.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        userId: 'user-id',
        username: 'old_name',
        displayName: 'Old Name',
        avatarUrl: null,
        bio: null,
        dob: null,
        birthday: null,
        ageGroup: null,
        gender: null,
        region: null,
        city: null,
        primaryLanguage: null,
        languages: [],
        isComplete: false,
        createdAt: new Date('2026-05-16T06:00:00.000Z'),
        updatedAt: new Date('2026-05-16T06:00:00.000Z'),
        user: { publicUserId: 'HT-7K4M9Q2X' },
      })
      .mockResolvedValueOnce(storedProfile);
    profile.update.mockResolvedValue({ userId: 'user-id' });

    await expect(
      service.updateOwnProfile('user-id', {
        username: 'new_name',
        displayName: 'New Name',
        dob: '2000-01-01',
        region: 'Asia',
        country: 'India',
        state: 'Maharashtra',
        city: 'Mumbai',
        primaryLanguage: 'Hindi',
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        username: 'new_name',
        isComplete: true,
        publicUserId: 'HT-7K4M9Q2X',
        toli: null,
        profilePicture: {
          type: 'provider',
          avatarUrl: null,
          toliAvatarKey: null,
          toli: null,
        },
      }),
    );
    expect(profile.update).toHaveBeenCalledWith({
      where: expect.objectContaining({ userId: 'user-id', OR: expect.any(Array) }),
      data: expect.objectContaining({
        username: 'new_name',
        displayNameChangedAt: expect.any(Date),
        ageGroup: '26-35',
        region: 'Asia',
        country: 'India',
        state: 'Maharashtra',
        city: 'Mumbai',
      }),
    });
  });

  it('rejects usernames owned by another user', async () => {
    const { service, profile } = createService();
    profile.findUnique.mockResolvedValueOnce({ userId: 'other-user-id' });

    await expect(
      service.updateOwnProfile('user-id', {
        username: 'taken_name',
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('cannot pin an inactive Thought or a Thought authored by another account', async () => {
    const { service, profile, thought } = createService();
    profile.findUnique.mockResolvedValue({ user: { publicUserId: 'HT-7K4M9Q2X' } });
    thought.findFirst.mockResolvedValue(null);
    await expect(service.updateOwnProfile('user-id', { pinnedThoughtId: 'thought-id' }))
      .rejects.toThrow('THOUGHT_NOT_FOUND');
    expect(thought.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'thought-id', authorId: 'user-id', status: 'active' },
    }));
    expect(profile.update).not.toHaveBeenCalled();
  });

  it('awards 50 coins when the existing display name is confirmed during onboarding', async () => {
    const { service, profile, wallet, coinTransaction, notification, fanout } = createService();
    const existing = {
      userId: 'user-id',
      displayName: 'Rohan',
      displayNameChangedAt: null,
      dob: null,
      region: null,
      primaryLanguage: null,
      isComplete: false,
      user: { publicUserId: 'HT-7K4M9Q2X' },
    };
    profile.findUnique
      .mockResolvedValueOnce({ userId: 'user-id' })
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce({ ...existing, isComplete: true });

    await expect(service.updateOwnProfile('user-id', { displayName: 'Rohan' }))
      .resolves.toMatchObject({ displayName: 'Rohan', isComplete: true });
    expect(wallet.upsert).toHaveBeenCalledWith({
      where: { userId: 'user-id' },
      create: { userId: 'user-id', balance: 50 },
      update: { balance: { increment: 50 } },
    });
    expect(coinTransaction.create).toHaveBeenCalledWith({
      data: { userId: 'user-id', amount: 50, reason: 'profile_completion' },
    });
    expect(notification.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      recipientId: 'user-id',
      type: 'gift_received',
      metadata: { reason: 'profile_completion', amount: 50 },
    }) });
    expect(fanout.publishUserEvent).toHaveBeenCalledWith(['user-id'], 'notification:new');
    expect(profile.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ displayNameChangedAt: expect.any(Date) }),
    }));
  });

  it('does not credit twice when another request already completed the profile', async () => {
    const { service, profile, wallet, coinTransaction } = createService();
    const existing = {
      userId: 'user-id',
      displayName: 'Rohan',
      isComplete: false,
      user: { publicUserId: 'HT-7K4M9Q2X' },
    };
    profile.findUnique
      .mockResolvedValueOnce({ userId: 'user-id' })
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce({ ...existing, isComplete: true });
    profile.updateMany.mockResolvedValueOnce({ count: 0 });

    await service.updateOwnProfile('user-id', { displayName: 'Rohan' });
    expect(wallet.upsert).not.toHaveBeenCalled();
    expect(coinTransaction.create).not.toHaveBeenCalled();
  });

  it('does not credit edits to an already completed profile', async () => {
    const { service, profile, wallet } = createService();
    profile.findUnique.mockResolvedValue({
      userId: 'user-id',
      displayName: 'Rohan',
      isComplete: true,
      user: { publicUserId: 'HT-7K4M9Q2X' },
    });
    await service.updateOwnProfile('user-id', { displayName: 'Rohan' });
    expect(profile.updateMany).not.toHaveBeenCalled();
    expect(wallet.upsert).not.toHaveBeenCalled();
  });

  it('blocks a display name change during the two-week cooldown', async () => {
    const { service, profile } = createService();
    profile.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        displayName: 'Old Name',
        displayNameChangedAt: new Date(),
        isComplete: true,
        user: { publicUserId: 'HT-7K4M9Q2X' },
      });

    await expect(service.updateOwnProfile('user-id', { displayName: 'New Name' }))
      .rejects.toThrow('DISPLAY_NAME_COOLDOWN');
    expect(profile.update).not.toHaveBeenCalled();
  });

  it('rejects an exact display name owned by another user', async () => {
    const { service, profile } = createService();
    profile.findUnique.mockResolvedValue({ userId: 'other-user-id' });

    await expect(
      service.updateOwnProfile('user-id', { displayName: 'Rohan' }),
    ).rejects.toThrow(ConflictException);
    expect(profile.findUnique).toHaveBeenCalledWith({
      where: { displayName: 'Rohan' },
      select: { userId: true },
    });
  });

  it('trims display names and allows keeping your own', async () => {
    const { service, profile } = createService();
    const storedProfile = {
      userId: 'user-id',
      username: 'old_name',
      displayName: 'New Name',
      displayNameNormalized: 'new name',
      avatarUrl: null,
      profilePictureType: 'provider',
      toliAvatarKey: null,
      bio: null,
      dob: null,
      ageGroup: '26-35',
      gender: null,
      characterConfig: null,
      region: 'Delhi',
      city: null,
      primaryLanguage: 'Hindi',
      languages: [],
      interests: [],
      isComplete: true,
      toli: null,
      user: { publicUserId: 'HT-7K4M9Q2X' },
    };
    profile.findUnique
      .mockResolvedValueOnce({ userId: 'user-id' })
      .mockResolvedValueOnce({
        userId: 'user-id',
        username: 'old_name',
        displayName: 'Old Name',
        avatarUrl: null,
        bio: null,
        dob: null,
        ageGroup: '26-35',
        gender: null,
        region: 'Delhi',
        city: null,
        primaryLanguage: 'Hindi',
        languages: [],
        isComplete: true,
        user: { publicUserId: 'HT-7K4M9Q2X' },
      })
      .mockResolvedValueOnce(storedProfile);
    profile.update.mockResolvedValue({ userId: 'user-id' });

    await service.updateOwnProfile('user-id', { displayName: '  New Name  ' });

    expect(profile.update).toHaveBeenCalledWith({
      where: expect.objectContaining({ userId: 'user-id', OR: expect.any(Array) }),
      data: expect.objectContaining({
        displayName: 'New Name',
        displayNameNormalized: 'new name',
      }),
    });
  });

  it('maps a display-name write race to a conflict', async () => {
    const { service, profile } = createService();
    profile.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        userId: 'user-id',
        username: 'old_name',
        displayName: 'Old Name',
        avatarUrl: null,
        bio: null,
        dob: null,
        ageGroup: '26-35',
        gender: null,
        region: 'Delhi',
        city: null,
        primaryLanguage: 'Hindi',
        languages: [],
        isComplete: true,
        user: { publicUserId: 'HT-7K4M9Q2X' },
      });
    profile.update.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['display_name'] },
      }),
    );

    await expect(
      service.updateOwnProfile('user-id', { displayName: 'Rohan' }),
    ).rejects.toThrow(ConflictException);
  });

  it('checks availability by exact case and lets users keep their own name', async () => {
    const { service, profile } = createService();
    profile.findUnique.mockImplementation(({ where }) =>
      Promise.resolve(where.displayName === 'Rohan' ? { userId: 'owner' } : null),
    );

    await expect(
      service.checkDisplayNameAvailability('user-id', 'Rohan'),
    ).resolves.toEqual({ available: false, displayName: 'Rohan' });
    await expect(
      service.checkDisplayNameAvailability('user-id', 'rohan'),
    ).resolves.toEqual({ available: true, displayName: 'rohan' });
    await expect(
      service.checkDisplayNameAvailability('owner', ' Rohan '),
    ).resolves.toEqual({ available: true, displayName: 'Rohan' });
  });

  it('returns only safe public profile fields', async () => {
    const { service, user } = createService();
    user.findUnique.mockResolvedValue({
      publicUserId: 'HT-7K4M9Q2X',
      status: 'active',
      profile: {
        username: 'public_user',
        displayName: 'Public User',
        avatarUrl: 'https://example.com/avatar.png',
        profilePictureType: 'provider',
        toliAvatarKey: null,
        bio: null,
        dob: null,
        ageGroup: null,
        gender: null,
        characterConfig: null,
        region: null,
        city: null,
        primaryLanguage: null,
        languages: [],
        interests: ['music'],
        isComplete: false,
        createdAt: new Date('2026-05-16T06:00:00.000Z'),
        toli: null,
      },
      settings: null,
    });

    const result = await service.getUserProfile('HT-7K4M9Q2X');
    expect(result).not.toHaveProperty('languages');
    expect(result).not.toHaveProperty('interests');
    expect(result).toEqual(
      expect.objectContaining({
        publicUserId: 'HT-7K4M9Q2X',
        username: 'public_user',
        displayName: 'Public User',
        profilePicture: {
          type: 'provider',
          avatarUrl: 'https://example.com/avatar.png',
          toliAvatarKey: null,
          toli: null,
        },
        toli: null,
      }),
    );
    expect(user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { publicUserId: 'HT-7K4M9Q2X' },
      }),
    );
  });

  it.each([
    { showBirthday: false, birthday: null },
    { showBirthday: true, birthday: { day: 1, month: 1 } },
  ])('keeps the birth year private with birthday sharing $showBirthday', async ({ showBirthday, birthday }) => {
    const { service, user } = createService();
    user.findUnique.mockResolvedValue({
      publicUserId: 'HT-7K4M9Q2X',
      status: 'active',
      profile: {
        username: 'private_user',
        displayName: 'Private User',
        avatarUrl: 'https://example.com/avatar.png',
        profilePictureType: 'toli',
        toliAvatarKey: 'vector_01',
        bio: 'Secret bio',
        dob: new Date('2000-01-01T00:00:00.000Z'),
        ageGroup: '22-25',
        gender: 'female',
        characterConfig: { gender: 'female' },
        region: 'Europe',
        city: 'Paris',
        primaryLanguage: 'French',
        languages: ['French'],
        interests: ['music'],
        isComplete: true,
        createdAt: new Date('2026-05-16T06:00:00.000Z'),
        toli: { id: 'toli-id', name: 'Vector' },
      },
      settings: {
        profileVisibility: {
          avatar: false,
          bio: false,
          dob: true,
          birthday: showBirthday,
          age: false,
          gender: false,
          region: false,
          city: false,
          primaryLanguage: false,
          languages: false,
          interests: false,
        },
      },
    });

    await expect(
      service.getUserProfile('HT-7K4M9Q2X', 'viewer-id'),
    ).resolves.toEqual(
      expect.objectContaining({
        username: 'private_user',
        displayName: 'Private User',
        avatarUrl: null,
        profilePicture: {
          type: 'provider',
          avatarUrl: null,
          toliAvatarKey: null,
          toli: { id: 'toli-id', name: 'Vector' },
        },
        bio: null,
        dob: null,
        birthday,
        ageGroup: null,
        gender: null,
        characterConfig: null,
        region: null,
        city: null,
        primaryLanguage: null,
      }),
    );
  });

  it('does not expose a profile to someone its owner blocked', async () => {
    const { service, user } = createService();
    user.findUnique.mockResolvedValue(null);

    await expect(service.getUserProfile('HT-7K4M9Q2X', 'viewer-id')).rejects.toThrow(
      'PROFILE_NOT_FOUND',
    );
    expect(user.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        publicUserId: 'HT-7K4M9Q2X',
        blocksMade: { none: { blockedUserId: 'viewer-id' } },
      },
    }));
  });

  it('returns the current profile picture', async () => {
    const { service, profile } = createService();
    profile.findUnique.mockResolvedValue({
      profilePictureType: 'toli',
      toliAvatarKey: 'vector_03',
      avatarUrl: 'https://example.com/avatar.png',
      toli: { id: 'toli-id', name: 'Vector' },
    });

    await expect(service.getProfilePicture('user-id')).resolves.toEqual({
      type: 'toli',
      avatarUrl: null,
      toliAvatarKey: 'vector_03',
      toli: { id: 'toli-id', name: 'Vector' },
    });
  });

  it('switches the picture to a valid Toli avatar', async () => {
    const { service, profile } = createService();
    profile.findUnique.mockResolvedValue({
      avatarUrl: 'https://example.com/avatar.png',
      toli: { id: 'toli-id', name: 'Vector' },
    });
    profile.update.mockResolvedValue({
      profilePictureType: 'toli',
      toliAvatarKey: 'vector_03',
      avatarUrl: 'https://example.com/avatar.png',
      toli: { id: 'toli-id', name: 'Vector' },
    });

    await expect(
      service.updateProfilePicture('user-id', {
        type: 'toli',
        avatarKey: 'vector_03',
      }),
    ).resolves.toEqual({
      type: 'toli',
      avatarUrl: null,
      toliAvatarKey: 'vector_03',
      toli: { id: 'toli-id', name: 'Vector' },
    });
    expect(profile.update).toHaveBeenCalledWith({
      where: { userId: 'user-id' },
      data: { profilePictureType: 'toli', toliAvatarKey: 'vector_03' },
      select: expect.anything(),
    });
  });

  it('rejects Toli avatars without membership or from another Toli', async () => {
    const { service, profile } = createService();
    profile.findUnique
      .mockResolvedValueOnce({ avatarUrl: null, toli: null })
      .mockResolvedValueOnce({
        avatarUrl: null,
        toli: { id: 'toli-id', name: 'Vector' },
      });

    await expect(
      service.updateProfilePicture('user-id', {
        type: 'toli',
        avatarKey: 'vector_01',
      }),
    ).rejects.toThrow('TOLI_REQUIRED');
    await expect(
      service.updateProfilePicture('user-id', {
        type: 'toli',
        avatarKey: 'wave_01',
      }),
    ).rejects.toThrow('INVALID_AVATAR_KEY');
    expect(profile.update).not.toHaveBeenCalled();
  });

  it('rejects avatar keys on provider pictures and clears keys on switch', async () => {
    const { service, profile } = createService();
    profile.findUnique.mockResolvedValue({
      avatarUrl: 'https://example.com/avatar.png',
      toli: { id: 'toli-id', name: 'Vector' },
    });
    profile.update.mockResolvedValue({
      profilePictureType: 'provider',
      toliAvatarKey: null,
      avatarUrl: 'https://example.com/avatar.png',
      toli: { id: 'toli-id', name: 'Vector' },
    });

    await expect(
      service.updateProfilePicture('user-id', {
        type: 'provider',
        avatarKey: 'vector_01',
      }),
    ).rejects.toThrow('AVATAR_KEY_NOT_ALLOWED');

    await expect(
      service.updateProfilePicture('user-id', { type: 'provider' }),
    ).resolves.toEqual({
      type: 'provider',
      avatarUrl: 'https://example.com/avatar.png',
      toliAvatarKey: null,
      toli: { id: 'toli-id', name: 'Vector' },
    });
    expect(profile.update).toHaveBeenCalledWith({
      where: { userId: 'user-id' },
      data: { profilePictureType: 'provider', toliAvatarKey: null },
      select: expect.anything(),
    });
  });

  it('selects a Toli without touching a provider picture', async () => {
    const { service, profile, toliService } = createService();
    const findToliById = toliService.findToliById as jest.Mock;
    findToliById.mockResolvedValue({ id: 'vector-id', name: 'Vector' });
    profile.findUnique
      .mockResolvedValueOnce({
        toliId: null,
        profilePictureType: 'provider',
        toliAvatarKey: null,
      })
      .mockResolvedValueOnce({
        userId: 'user-id',
        username: 'user_name',
        displayName: 'User Name',
        avatarUrl: null,
        profilePictureType: 'provider',
        toliAvatarKey: null,
        toli: { id: 'vector-id', name: 'Vector' },
        user: { publicUserId: 'HT-7K4M9Q2X' },
      });
    profile.update.mockResolvedValue({});

    const result = await service.selectToli('user-id', 'vector-id');

    expect(profile.update).toHaveBeenCalledWith({
      where: expect.objectContaining({ userId: 'user-id', OR: expect.any(Array) }),
      data: { toliId: 'vector-id', toliChangedAt: expect.any(Date) },
    });
    expect(result).toEqual(
      expect.objectContaining({
        toli: { id: 'vector-id', name: 'Vector' },
      }),
    );
  });

  it('resets a stale Toli avatar when switching Tolies', async () => {
    const { service, profile, toliService } = createService();
    const findToliById = toliService.findToliById as jest.Mock;
    findToliById.mockResolvedValue({ id: 'wave-id', name: 'Wave' });
    profile.findUnique
      .mockResolvedValueOnce({
        toliId: 'vector-id',
        profilePictureType: 'toli',
        toliAvatarKey: 'vector_01',
      })
      .mockResolvedValueOnce({
        userId: 'user-id',
        username: 'user_name',
        displayName: 'User Name',
        avatarUrl: null,
        profilePictureType: 'provider',
        toliAvatarKey: null,
        toli: { id: 'wave-id', name: 'Wave' },
        user: { publicUserId: 'HT-7K4M9Q2X' },
      });
    profile.update.mockResolvedValue({});

    await service.selectToli('user-id', 'wave-id');

    expect(profile.update).toHaveBeenCalledWith({
      where: expect.objectContaining({ userId: 'user-id', OR: expect.any(Array) }),
      data: {
        toliId: 'wave-id',
        toliChangedAt: expect.any(Date),
        profilePictureType: 'provider',
        toliAvatarKey: null,
      },
    });
  });

  it('clears membership and Toli avatars on skip', async () => {
    const { service, profile } = createService();
    profile.findUnique
      .mockResolvedValueOnce({
        toliId: 'vector-id',
        profilePictureType: 'toli',
        toliAvatarKey: 'vector_02',
      })
      .mockResolvedValueOnce({
        userId: 'user-id',
        username: 'user_name',
        displayName: 'User Name',
        avatarUrl: null,
        profilePictureType: 'provider',
        toliAvatarKey: null,
        toli: null,
        user: { publicUserId: 'HT-7K4M9Q2X' },
      });
    profile.update.mockResolvedValue({});

    const result = await service.selectToli('user-id', null);

    expect(profile.update).toHaveBeenCalledWith({
      where: expect.objectContaining({ userId: 'user-id', OR: expect.any(Array) }),
      data: {
        toliId: null,
        toliChangedAt: expect.any(Date),
        profilePictureType: 'provider',
        toliAvatarKey: null,
      },
    });
    expect(result).toEqual(expect.objectContaining({ toli: null }));
  });

  it('rejects unknown Tolies and no-ops identical selection', async () => {
    const { service, profile, toliService } = createService();
    const findToliById = toliService.findToliById as jest.Mock;
    findToliById.mockResolvedValue(null);
    profile.findUnique.mockResolvedValue({
      toliId: 'vector-id',
      profilePictureType: 'provider',
      toliAvatarKey: null,
    });

    await expect(service.selectToli('user-id', 'missing-id')).rejects.toThrow(
      'TOLI_NOT_FOUND',
    );
    expect(profile.update).not.toHaveBeenCalled();
  });

  it('publishes a toli change so gateways evict stale room access', async () => {
    const { service, profile, toliService, fanout } = createService();
    const findToliById = toliService.findToliById as jest.Mock;
    findToliById.mockResolvedValue({ id: 'vector-id', name: 'Vector' });
    profile.findUnique
      .mockResolvedValueOnce({
        toliId: null,
        profilePictureType: 'provider',
        toliAvatarKey: null,
      })
      .mockResolvedValueOnce({
        userId: 'user-id',
        username: 'user_name',
        displayName: 'User Name',
        avatarUrl: null,
        profilePictureType: 'provider',
        toliAvatarKey: null,
        toli: { id: 'vector-id', name: 'Vector' },
        user: { publicUserId: 'HT-7K4M9Q2X' },
      });
    profile.update.mockResolvedValue({});

    await service.selectToli('user-id', 'vector-id');

    expect(fanout.publishUserEvent).toHaveBeenCalledWith(
      ['user-id'],
      'toli:changed',
      { previousToliId: null, toliId: 'vector-id' },
    );
  });

  it('does not publish when the Toli selection is unchanged', async () => {
    const { service, profile, toliService, fanout } = createService();
    const findToliById = toliService.findToliById as jest.Mock;
    findToliById.mockResolvedValue({ id: 'vector-id', name: 'Vector' });
    profile.findUnique
      .mockResolvedValueOnce({
        toliId: 'vector-id',
        profilePictureType: 'provider',
        toliAvatarKey: null,
      })
      .mockResolvedValueOnce({
        userId: 'user-id',
        username: 'user_name',
        displayName: 'User Name',
        avatarUrl: null,
        profilePictureType: 'provider',
        toliAvatarKey: null,
        toli: { id: 'vector-id', name: 'Vector' },
        user: { publicUserId: 'HT-7K4M9Q2X' },
      });

    await service.selectToli('user-id', 'vector-id');

    expect(profile.update).not.toHaveBeenCalled();
    expect(fanout.publishUserEvent).not.toHaveBeenCalled();
  });
});
