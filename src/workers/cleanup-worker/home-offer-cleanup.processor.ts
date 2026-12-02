import {
  InjectQueue,
  OnWorkerEvent,
  Processor,
  WorkerHost,
} from '@nestjs/bullmq';
import { Logger, OnModuleInit } from '@nestjs/common';
import { HomeInvitationStatus, HomeJoinRequestStatus } from '@prisma/client';
import { captureException, metrics } from '@sentry/nestjs';
import { Job, Queue } from 'bullmq';
import {
  HOME_OFFER_CLEANUP_EVERY_MS,
  HOME_OFFER_CLEANUP_JOB,
  HOME_OFFER_CLEANUP_QUEUE,
  HOME_METRICS_JOB,
} from '@app/common/queues';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { FanoutService } from '@app/realtime/fanout/fanout.service';
import { MAX_HOME_MEMBERS } from '@app/modules/home/home.constants';

@Processor(HOME_OFFER_CLEANUP_QUEUE)
export class HomeOfferCleanupProcessor
  extends WorkerHost
  implements OnModuleInit
{
  private readonly logger = new Logger(HomeOfferCleanupProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly fanout: FanoutService,
    @InjectQueue(HOME_OFFER_CLEANUP_QUEUE) private readonly queue: Queue,
  ) {
    super();
  }

  async onModuleInit() {
    try {
      await this.schedule(HOME_OFFER_CLEANUP_JOB, HOME_OFFER_CLEANUP_EVERY_MS);
      if (process.env.SENTRY_DSN) await this.schedule(HOME_METRICS_JOB, 60_000);
    } catch (error) {
      this.logger.error('Could not schedule Home offer cleanup', error);
    }
  }

  async process(job: Job) {
    if (job.name === HOME_METRICS_JOB && process.env.SENTRY_DSN) {
      await this.collectMetrics();
      return;
    }
    if (job.name !== HOME_OFFER_CLEANUP_JOB) return;
    const now = new Date();
    const [invitations, requests] = await Promise.all([
      this.prisma.homeInvitation.updateManyAndReturn({
        where: {
          status: HomeInvitationStatus.PENDING,
          expiresAt: { lte: now },
        },
        data: { status: HomeInvitationStatus.EXPIRED, respondedAt: now },
        select: { id: true, homeId: true, inviterId: true, inviteeId: true },
        limit: 500,
      }),
      this.prisma.homeJoinRequest.updateManyAndReturn({
        where: {
          status: HomeJoinRequestStatus.PENDING,
          expiresAt: { lte: now },
        },
        data: { status: HomeJoinRequestStatus.EXPIRED, respondedAt: now },
        select: {
          id: true,
          homeId: true,
          requesterId: true,
          targetMemberId: true,
        },
        limit: 500,
      }),
    ]);
    await Promise.all([
      ...invitations.map(({ id, homeId, inviterId, inviteeId }) =>
        this.fanout.publishUserEvent(
          [inviterId, inviteeId],
          'home:invitation:expired',
          { homeId, offerId: id },
        ),
      ),
      ...requests.map(({ id, homeId, requesterId, targetMemberId }) =>
        this.fanout.publishUserEvent(
          [requesterId, targetMemberId],
          'home:join-request:expired',
          { homeId, offerId: id },
        ),
      ),
    ]);
    if (invitations.length || requests.length) {
      this.logger.log({
        event: 'home.offers.expired',
        invitations: invitations.length,
        joinRequests: requests.length,
      });
    }
    if (invitations.length) {
      metrics.count('home.offer.expired', invitations.length, {
        attributes: { type: 'invitation' },
      });
    }
    if (requests.length) {
      metrics.count('home.offer.expired', requests.length, {
        attributes: { type: 'join_request' },
      });
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error) {
    this.logger.error(
      `Home worker job ${job?.name ?? 'unknown'} failed`,
      error,
    );
    captureException(error, { tags: { feature: 'home', operation: 'worker' } });
  }

  private async schedule(name: string, every: number) {
    await this.queue.upsertJobScheduler(
      name,
      { every },
      {
        name,
        data: {},
        opts: { removeOnComplete: 50, removeOnFail: 50 },
      },
    );
  }

  private async collectMetrics() {
    const counts = await this.prisma.$queryRaw<
      Array<{ members: number; homes: number }>
    >`
      SELECT members, COUNT(*)::int AS homes
      FROM (
        SELECT COUNT(*)::int AS members FROM home_memberships GROUP BY home_id
      ) occupancy
      GROUP BY members
    `;
    metrics.gauge(
      'home.active',
      counts.reduce((total, row) => total + row.homes, 0),
    );
    const homesBySize = new Map(
      counts.map(({ members, homes }) => [members, homes]),
    );
    for (let size = 1; size <= MAX_HOME_MEMBERS; size += 1) {
      metrics.gauge('home.occupancy', homesBySize.get(size) ?? 0, {
        attributes: { members: size },
      });
    }
  }
}
