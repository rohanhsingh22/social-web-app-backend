import { randomUUID } from 'crypto';
import { generatePublicUserId } from '@app/common/public-user-id';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { CharactersService } from '@app/modules/characters/characters.service';
import { HomePresenceService } from '@app/modules/home/home-presence.service';
import { HomeService } from '@app/modules/home/home.service';
import { HomeVoiceService } from '@app/modules/home/voice/home-voice.service';
import { UserSettingsService } from '@app/modules/user-settings/user-settings.service';
import { FanoutService } from '@app/realtime/fanout/fanout.service';

describe('Home visits (DB)', () => {
  const prisma = new PrismaService();
  const settings = new UserSettingsService(prisma);
  const homes = new HomeService(
    prisma,
    {} as FanoutService,
    {} as HomePresenceService,
    {} as HomeVoiceService,
    {} as CharactersService,
  );
  const userIds: string[] = [];

  async function createUser() {
    const publicUserId = generatePublicUserId();
    const user = await prisma.user.create({
      data: { publicUserId },
      select: { id: true, publicUserId: true },
    });
    userIds.push(user.id);
    return user;
  }

  beforeAll(() => prisma.$connect());
  afterAll(async () => {
    try {
      if (userIds.length) {
        await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  it('enforces audience, blocks and visibility on a read-only showcase', async () => {
    const owner = await createUser();
    const viewer = await createUser();
    const visit = (viewerId = viewer.id) =>
      homes.getHomeVisit(viewerId, owner.publicUserId.toLowerCase());

    await prisma.profile.create({
      data: {
        userId: owner.id,
        username: owner.publicUserId,
        displayName: owner.publicUserId,
        displayNameNormalized: owner.publicUserId.toLowerCase(),
        languages: [],
        bio: 'A profile bio',
        ageGroup: '25-34',
      },
    });

    await expect(visit()).rejects.toThrow('HOME_VISIT_UNAVAILABLE');
    await expect(visit(owner.id)).resolves.toMatchObject({ ageGroup: null });
    await expect(settings.getOwnSettings(owner.id)).resolves.toMatchObject({
      homeVisitAudience: 'off',
    });
    await settings.updateOwnSettings(owner.id, { homeVisitAudience: 'connections' });
    await expect(visit()).rejects.toThrow('HOME_VISIT_UNAVAILABLE');

    const [userLowId, userHighId] = [owner.id, viewer.id].sort();
    const connection = await prisma.connection.create({
      data: {
        requesterId: viewer.id, receiverId: owner.id, userLowId, userHighId, status: 'pending',
      },
    });
    await expect(visit()).rejects.toThrow('HOME_VISIT_UNAVAILABLE');
    await prisma.connection.update({ where: { id: connection.id }, data: { status: 'accepted' } });

    const publicThought = await prisma.thought.create({
      data: { authorId: owner.id, body: 'Public thought', likes: { create: { userId: viewer.id } } },
    });
    const privateThought = await prisma.thought.create({
      data: { authorId: owner.id, body: 'Connections only', audience: 'connections' },
    });
    await prisma.profile.update({
      where: { userId: owner.id },
      data: { pinnedThoughtId: privateThought.id },
    });

    await settings.updateOwnSettings(owner.id, {
      profileVisibility: { bio: false, age: true, avatar: false },
    });
    await expect(visit()).resolves.toMatchObject({
      bio: null,
      ageGroup: '25-34',
      characterVisible: false,
      appreciationPoints: null,
      thoughts: [{ id: publicThought.id, pinned: false, likeCount: 1 }],
    });

    await prisma.connection.delete({ where: { id: connection.id } });
    await settings.updateOwnSettings(owner.id, { homeVisitAudience: 'signed_in' });
    await prisma.userSettings.update({
      where: { userId: owner.id },
      data: { showGiftTotals: true },
    });
    await prisma.socialGift.createMany({
      data: [3, 7].map((appreciationPoints) => ({
        senderId: viewer.id,
        recipientId: owner.id,
        requestId: randomUUID(),
        giftKey: 'test-gift',
        coinCost: 1,
        appreciationPoints,
        source: 'profile',
      })),
    });
    await prisma.thoughtHide.create({ data: { thoughtId: publicThought.id, userId: viewer.id } });
    await expect(visit()).resolves.toMatchObject({ appreciationPoints: 10, thoughts: [] });

    for (const [blockerId, blockedUserId] of [[owner.id, viewer.id], [viewer.id, owner.id]]) {
      const block = await prisma.block.create({ data: { blockerId, blockedUserId } });
      await expect(visit()).rejects.toThrow('HOME_VISIT_UNAVAILABLE');
      await prisma.block.delete({ where: { id: block.id } });
    }
    await settings.updateOwnSettings(owner.id, { homeVisitAudience: 'off' });
    await expect(visit()).rejects.toThrow('HOME_VISIT_UNAVAILABLE');
    expect(await prisma.home.count({ where: { ownerId: owner.id } })).toBe(0);
    expect(await prisma.homeMembership.count({ where: { userId: viewer.id } })).toBe(0);
    expect(await prisma.profileVisit.count({ where: { profileUserId: owner.id } })).toBe(0);
  });
});
