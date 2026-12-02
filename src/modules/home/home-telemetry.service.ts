import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { captureMessage, metrics } from '@sentry/nestjs';
import { RateLimitService } from '@app/common/rate-limit.service';
import { PrismaService } from '@app/core/prisma/prisma.service';
import {
  HOME_ACTION_RATE_WINDOW_SECONDS,
  type HomeClientEvent,
} from './home.constants';

@Injectable()
export class HomeTelemetryService {
  private readonly logger = new Logger(HomeTelemetryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly rateLimit: RateLimitService,
  ) {}

  async record(userId: string, event: HomeClientEvent) {
    await this.rateLimit.assertAllowed(
      `home:events:${userId}`,
      20,
      HOME_ACTION_RATE_WINDOW_SECONDS,
    );
    if (
      event.startsWith('voice.') &&
      !(await this.prisma.homeMembership.findUnique({
        where: { userId },
        select: { id: true },
      }))
    ) {
      throw new ForbiddenException('NOT_HOME_MEMBER');
    }

    this.logger.log({ event: `home.${event}`, source: 'client' });
    metrics.count(`home.${event}`, 1, { attributes: { source: 'client' } });
    if (event === 'render.scene_failed' || event === 'render.model_failed') {
      captureMessage('Home rendering failed', {
        level: 'warning',
        tags: { feature: 'home', operation: event },
      });
    }
  }
}
