import { PrismaService } from '@app/core/prisma/prisma.service';
import { FanoutService } from '@app/realtime/fanout/fanout.service';
import { CharactersService } from '@app/modules/characters/characters.service';
import { HomeMembershipService } from '@app/modules/home/home-membership.service';
import { HomeInvitationService } from '@app/modules/home/home-invitation.service';
import { HomeJoinRequestService } from '@app/modules/home/home-join-request.service';
import { HomePolicyService } from '@app/modules/home/home-policy.service';
import { HomePresenceService } from '@app/modules/home/home-presence.service';
import { HomeService } from '@app/modules/home/home.service';
import { HomeVoiceService } from '@app/modules/home/voice/home-voice.service';
import { ProfilesService } from '@app/modules/profiles/profiles.service';
import { ToliService } from '@app/modules/toli/toli.service';
import { ThoughtsService } from '@app/modules/thoughts/thoughts.service';
import { RateLimitService } from '@app/common/rate-limit.service';
import { PresenceService } from '@app/realtime/presence/presence.service';
import {
  ConnectionStatus,
  HomeInvitationStatus,
  HomeJoinRequestStatus,
  HomeMemberRole,
} from '@prisma/client';

// DB integration: the 4-member cap under true concurrency (spec #119).
// Requires DATABASE_URL (dev/CI with Postgres). Two simultaneous joins into
// the last slot must admit exactly one — never five members.
jest.setTimeout(60000);

describe('Home concurrency (DB)', () => {
  let prisma: PrismaService;
  let homes: HomeService;
  let memberships: HomeMembershipService;
  let invitations: HomeInvitationService;
  let joinRequests: HomeJoinRequestService;
  let profiles: ProfilesService;
  let homeId: string | null = null;
  let loserId: string | null = null;
  const userIds: string[] = [];
  const toliIds: string[] = [];
  const suffix = Date.now().toString(36);

  async function createUsers(count: number) {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const user = await prisma.user.create({
        data: { publicUserId: `HT-E2E-${suffix}-${userIds.length}` },
        select: { id: true },
      });
      ids.push(user.id);
      userIds.push(user.id);
    }
    return ids;
  }

  async function connect(requesterId: string, receiverId: string) {
    const [userLowId, userHighId] = [requesterId, receiverId].sort();
    await prisma.connection.create({
      data: {
        requesterId,
        receiverId,
        userLowId,
        userHighId,
        status: ConnectionStatus.accepted,
      },
    });
  }

  async function createOccupiedHome(ownerId: string) {
    const home = await homes.getInvitationHome(ownerId);
    await memberships.joinHome(home.id, ownerId, HomeMemberRole.OWNER);
    return home;
  }

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();

    const fanout = {
      publishUserEvent: jest.fn(),
    } as unknown as FanoutService;
    const presence = {
      presenceMap: jest.fn(async (ids: string[]) => new Map(ids.map((id) => [id, 'online']))),
      offlineDurations: jest.fn(async () => new Map()),
    } as unknown as HomePresenceService;
    const voice = {
      closeVoiceHome: jest.fn(),
      removeVoiceParticipant: jest.fn(),
    } as unknown as HomeVoiceService;
    const rateLimit = {
      assertAllowed: jest.fn(),
    } as unknown as RateLimitService;

    const characters = {
      resolveLenient: (characterId: string) => ({
        definition: { id: characterId },
        loadout: { characterId, accessoryIds: [] },
      }),
    } as unknown as CharactersService;

    const policy = new HomePolicyService();
    const online = {
      isUserOnline: async () => true,
    } as unknown as PresenceService;
    homes = new HomeService(prisma, fanout, presence, voice, characters);
    memberships = new HomeMembershipService(
      prisma,
      homes,
      policy,
      fanout,
      voice,
      rateLimit,
    );
    invitations = new HomeInvitationService(
      prisma,
      homes,
      memberships,
      policy,
      online,
      rateLimit,
      fanout,
    );
    joinRequests = new HomeJoinRequestService(
      prisma,
      homes,
      memberships,
      policy,
      online,
      rateLimit,
      fanout,
    );
    const tolis = {
      findToliById: (id: string) => prisma.toli.findUnique({ where: { id } }),
    } as unknown as ToliService;
    profiles = new ProfilesService(prisma, tolis, {} as ThoughtsService, fanout);
    await createUsers(5);
  });

  afterAll(async () => {
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    if (toliIds.length > 0) {
      await prisma.toli.deleteMany({ where: { id: { in: toliIds } } });
    }
    await prisma.$disconnect();
  });

  it('admits exactly one of two simultaneous joiners into the last slot', async () => {
    const home = await createOccupiedHome(userIds[0]);
    await memberships.joinHome(home.id, userIds[1] as string);
    await memberships.joinHome(home.id, userIds[2] as string);
    expect(await memberships.countMembers(home.id)).toBe(3);

    const results = await Promise.allSettled([
      memberships.joinHome(home.id, userIds[3] as string),
      memberships.joinHome(home.id, userIds[4] as string),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason.message).toBe(
      'HOME_FULL',
    );
    expect(await memberships.countMembers(home.id)).toBe(4);

    const winnerId = (
      fulfilled[0] as PromiseFulfilledResult<{ userId: string }>
    ).value.userId;
    loserId = [userIds[3], userIds[4]].find((id) => id !== winnerId) ?? null;
    homeId = home.id;
    expect(loserId).not.toBeNull();
  });

  it('rejects a fifth joiner sequentially', async () => {
    expect(homeId).not.toBeNull();
    expect(loserId).not.toBeNull();

    await expect(
      memberships.joinHome(homeId as string, loserId as string),
    ).rejects.toThrow('HOME_FULL');
    expect(await memberships.countMembers(homeId as string)).toBe(4);
  });

  it('reissues expired invitations and serializes simultaneous duplicate sends', async () => {
    const [owner, guest, outsider] = await createUsers(3);
    await expect(invitations.createInvitation(outsider, guest)).rejects.toThrow(
      'NOT_A_CONNECTION',
    );
    expect(await homes.getHomeForUser(outsider)).toBeNull();
    await connect(owner, guest);
    const expired = await invitations.createInvitation(owner, guest);
    await prisma.homeInvitation.update({
      where: { id: expired.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await homes.getPendingOffers(guest)).invitations).toHaveLength(0);

    const results = await Promise.allSettled([
      invitations.createInvitation(owner, guest),
      invitations.createInvitation(owner, guest),
    ]);
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(
      1,
    );
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    expect(rejected?.reason.message).toBe('INVITATION_ALREADY_PENDING');
    const pending = (await homes.getPendingOffers(guest)).invitations;
    expect(pending).toHaveLength(1);
    expect(pending[0].id).not.toBe(expired.id);
    expect((await homes.getPendingOffers(outsider)).invitations).toHaveLength(
      0,
    );
  });

  it('lets a pending invitation succeed after a full Home has an opening', async () => {
    const [owner, first, second, third, guest] = await createUsers(5);
    await connect(owner, guest);
    const invitation = await invitations.createInvitation(owner, guest);
    for (const member of [first, second, third]) {
      await memberships.joinHome(invitation.homeId, member);
    }
    await expect(
      invitations.acceptInvitation(guest, invitation.id),
    ).rejects.toThrow('HOME_FULL');
    expect((await homes.getPendingOffers(guest)).invitations[0].id).toBe(
      invitation.id,
    );
    await memberships.leaveHome(first);
    await invitations.acceptInvitation(guest, invitation.id);
    expect(await memberships.countMembers(invitation.homeId)).toBe(4);
    expect((await homes.getPendingOffers(guest)).invitations).toHaveLength(0);
  });

  it('keeps membership consistent when invitation accept and reject race', async () => {
    const [owner, guest] = await createUsers(2);
    await connect(owner, guest);
    const invitation = await invitations.createInvitation(owner, guest);
    const results = await Promise.allSettled([
      invitations.acceptInvitation(guest, invitation.id),
      invitations.rejectInvitation(guest, invitation.id),
    ]);
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(
      1,
    );
    const response = await prisma.homeInvitation.findUniqueOrThrow({
      where: { id: invitation.id },
    });
    const joined =
      (await memberships.getMembership(guest))?.homeId === invitation.homeId;
    expect(response.status).toBe(
      joined ? HomeInvitationStatus.ACCEPTED : HomeInvitationStatus.REJECTED,
    );
  });

  it('reissues expired join requests and allows only the member they target to accept', async () => {
    const [owner, member, requester] = await createUsers(3);
    await connect(member, requester);
    const home = await createOccupiedHome(owner);
    await memberships.joinHome(home.id, member);
    const expired = await joinRequests.createJoinRequest(requester, member);
    await prisma.homeJoinRequest.update({
      where: { id: expired.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await expect(
      joinRequests.rejectJoinRequest(member, expired.id),
    ).rejects.toThrow('JOIN_REQUEST_EXPIRED');
    expect(
      (
        await prisma.homeJoinRequest.findUniqueOrThrow({
          where: { id: expired.id },
        })
      ).status,
    ).toBe(HomeJoinRequestStatus.EXPIRED);
    const outcomes = await Promise.allSettled([
      joinRequests.createJoinRequest(requester, member),
      joinRequests.createJoinRequest(requester, member),
    ]);
    expect(
      outcomes.filter(({ status }) => status === 'fulfilled'),
    ).toHaveLength(1);
    const [pending] = (await homes.getPendingOffers(member)).joinRequests;
    expect((await homes.getPendingOffers(owner)).joinRequests).toHaveLength(0);
    await expect(
      joinRequests.acceptJoinRequest(owner, pending.id),
    ).rejects.toThrow('JOIN_REQUEST_ACTION_NOT_ALLOWED');
    await joinRequests.acceptJoinRequest(member, pending.id);
    expect((await memberships.getMembership(requester))?.homeId).toBe(home.id);
    await memberships.leaveHome(owner);
    expect(await homes.getHomeForUser(requester)).toBeNull();
    expect(await homes.getHomeForUser(member)).toBeNull();
  });

  it('allows participant invitations, rejects cross-Home actions and cancels offers on removal', async () => {
    const [owner, member, guest, otherOwner] = await createUsers(4);
    const home = await createOccupiedHome(owner);
    await createOccupiedHome(otherOwner);
    await memberships.joinHome(home.id, member);
    await connect(member, guest);
    await connect(member, otherOwner);

    await expect(
      invitations.createInvitation(member, otherOwner),
    ).rejects.toThrow('USER_ALREADY_IN_ANOTHER_HOME');
    await expect(
      joinRequests.createJoinRequest(otherOwner, member),
    ).rejects.toThrow('ALREADY_IN_HOME');
    await expect(
      memberships.removeMember(home.id, member, owner),
    ).rejects.toThrow('NOT_HOME_OWNER');

    const pending = await invitations.createInvitation(member, guest);
    expect(pending.homeId).toBe(home.id);
    expect((await homes.getPendingOffers(guest)).invitations).toHaveLength(1);
    await memberships.removeMember(home.id, owner, member);
    expect((await homes.getPendingOffers(guest)).invitations).toHaveLength(0);
    await expect(
      invitations.acceptInvitation(guest, pending.id),
    ).rejects.toThrow('INVITATION_NOT_FOUND');
  });

  it('keeps online privacy and invitation opt-out independent and cancels pending invitations', async () => {
    const [owner, target] = await createUsers(2);
    await connect(owner, target);
    expect(await homes.getPrivacy(target)).toEqual({
      hideHomeOnline: false, allowHomeInvites: true, homeInvitesConnectionsOnly: false,
    });
    const invitation = await invitations.createInvitation(owner, target);
    expect((await homes.getPendingOffers(target)).invitations).toHaveLength(1);
    expect(await homes.updatePrivacy(target, { allowHomeInvites: false })).toEqual({
      hideHomeOnline: false, allowHomeInvites: false, homeInvitesConnectionsOnly: false,
    });
    expect((await homes.getHomeConnections(owner))[0]).toMatchObject({
      presence: 'online', canReceiveHomeInvites: false,
    });
    expect((await homes.getPendingOffers(target)).invitations).toHaveLength(0);
    await expect(invitations.acceptInvitation(target, invitation.id)).rejects.toThrow('INVITATION_EXPIRED');
    await expect(invitations.createInvitation(owner, target)).rejects.toThrow('HOME_INVITES_DISABLED');
    expect(await homes.updatePrivacy(target, { hideHomeOnline: true, allowHomeInvites: true })).toEqual({
      hideHomeOnline: true, allowHomeInvites: true, homeInvitesConnectionsOnly: false,
    });
    expect((await homes.getHomeConnections(owner))[0]).toMatchObject({
      presence: 'offline', canReceiveHomeInvites: false,
    });
    await expect(invitations.createInvitation(owner, target)).rejects.toThrow('TARGET_OFFLINE');
    await homes.updatePrivacy(target, { hideHomeOnline: false });
    expect((await homes.getHomeConnections(owner))[0]).toMatchObject({
      presence: 'online', canReceiveHomeInvites: true,
    });
    const nextInvitation = await invitations.createInvitation(owner, target);
    await invitations.acceptInvitation(target, nextInvitation.id);
    await homes.updatePrivacy(target, { hideHomeOnline: true });
    expect((await homes.getHomeState(owner))?.members.find((member) => member.userId === target)?.presence).toBe('offline');
    expect((await homes.getHomeState(target))?.members.find((member) => member.userId === target)?.presence).toBe('online');
  });

  it('enforces the display-name cooldown during concurrent edits and allows unrelated profile updates', async () => {
    const [userId] = await createUsers(1);
    const username = `home_name_${suffix}`;
    await prisma.profile.create({ data: {
      userId, username, displayName: username, displayNameNormalized: username, languages: [],
    } });
    const updates = await Promise.allSettled([
      profiles.updateOwnProfile(userId, { displayName: `First ${suffix}` }),
      profiles.updateOwnProfile(userId, { displayName: `Second ${suffix}` }),
    ]);
    expect(updates.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    const rejected = updates.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(rejected?.reason.message).toBe('DISPLAY_NAME_COOLDOWN');
    const current = await profiles.getOwnProfile(userId);
    await expect(profiles.updateOwnProfile(userId, { displayName: current.displayName, bio: 'Updated bio' }))
      .resolves.toMatchObject({ bio: 'Updated bio' });
    await prisma.profile.update({
      where: { userId },
      data: { displayNameChangedAt: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000) },
    });
    await expect(profiles.updateOwnProfile(userId, { displayName: `Later ${suffix}` }))
      .resolves.toMatchObject({ displayName: `Later ${suffix}` });
  });

  it('allows the first Toli selection and enforces the same cooldown for switching or leaving', async () => {
    const [userId] = await createUsers(1);
    const username = `home_toli_${suffix}`;
    await prisma.profile.create({ data: {
      userId, username, displayName: username, displayNameNormalized: username, languages: [],
    } });
    for (const title of ['One', 'Two']) {
      const toli = await prisma.toli.create({ data: {
        name: `Home E2E ${title} ${suffix}`, description: 'Test fixture', motto: 'Test fixture',
      } });
      toliIds.push(toli.id);
    }
    await expect(profiles.selectToli(userId, toliIds[0])).resolves.toMatchObject({ toliId: toliIds[0] });
    await expect(profiles.selectToli(userId, toliIds[0])).resolves.toMatchObject({ toliId: toliIds[0] });
    await expect(profiles.selectToli(userId, toliIds[1])).rejects.toThrow('TOLI_CHANGE_COOLDOWN');
    await expect(profiles.selectToli(userId, null)).rejects.toThrow('TOLI_CHANGE_COOLDOWN');
    await prisma.profile.update({
      where: { userId },
      data: { toliChangedAt: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000) },
    });
    await expect(profiles.selectToli(userId, toliIds[1])).resolves.toMatchObject({ toliId: toliIds[1] });
  });
});
