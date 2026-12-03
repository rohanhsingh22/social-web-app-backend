import { HOME_OFFER_CLEANUP_JOB } from '@app/common/queues';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { FanoutService } from '@app/realtime/fanout/fanout.service';
import { Job, Queue } from 'bullmq';
import { HomeOfferCleanupProcessor } from './home-offer-cleanup.processor';

describe('HomeOfferCleanupProcessor', () => {
  it('atomically expires pending offers and publishes each transition', async () => {
    const expireInvitations = jest.fn().mockResolvedValue([
      {
        id: 'invite-1',
        homeId: 'home-1',
        inviterId: 'owner',
        inviteeId: 'guest',
      },
    ]);
    const expireRequests = jest.fn().mockResolvedValue([
      {
        id: 'request-1',
        homeId: 'home-1',
        requesterId: 'guest',
        targetMemberId: 'owner',
      },
    ]);
    const prisma = {
      homeInvitation: { updateManyAndReturn: expireInvitations },
      homeJoinRequest: { updateManyAndReturn: expireRequests },
    } as unknown as PrismaService;
    const publishUserEvent = jest.fn();
    const worker = new HomeOfferCleanupProcessor(
      prisma,
      { publishUserEvent } as unknown as FanoutService,
      {} as Queue,
    );

    await worker.process({ name: HOME_OFFER_CLEANUP_JOB } as Job);
    for (const expire of [expireInvitations, expireRequests]) {
      expect(expire).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { status: 'PENDING', expiresAt: { lte: expect.any(Date) } },
          data: { status: 'EXPIRED', respondedAt: expect.any(Date) },
        }),
      );
    }
    expect(publishUserEvent).toHaveBeenCalledWith(
      ['owner', 'guest'],
      'home:invitation:expired',
      { homeId: 'home-1', offerId: 'invite-1' },
    );
    expect(publishUserEvent).toHaveBeenCalledWith(
      ['guest', 'owner'],
      'home:join-request:expired',
      { homeId: 'home-1', offerId: 'request-1' },
    );
  });
});
