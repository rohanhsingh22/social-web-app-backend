import { Injectable, Logger } from '@nestjs/common';
import type { Notification } from '@prisma/client';
import { RedisService } from '@app/core/redis/redis.service';

// Cross-process realtime bridge. The API app (REST mutations) and the
// realtime app (sockets) are separate processes: mutations publish here,
// the notifications gateway subscribes and emits into per-user rooms.
export const REALTIME_FANOUT_CHANNEL = 'realtime:fanout';

export type BroadcastActivity = {
  id: string;
  kind: 'thought_posted' | 'thought_liked' | 'toli_join' | 'age_join' | 'city_join';
  actor: string;
  target: string;
  membership?: true;
};

export type FanoutUserEvent =
  | { event: 'connection:changed'; userIds: string[] }
  | { event: 'notification:new'; userIds: string[]; notification?: Notification }
  | { event: 'broadcast:activity'; userIds: string[]; activity: BroadcastActivity }
  | { event: 'dm:gifts:changed' | 'dm:reactions:changed'; userIds: string[]; conversationId: string }
  | { event: 'account:deleted'; userIds: string[]; sessionIds: string[] }
  | { event: 'sessions:revoked'; userIds: string[]; sessionIds: string[] }
  | { event: 'age-group:changed'; userIds: string[] }
  | {
      event: 'toli:changed';
      userIds: string[];
      previousToliId?: string | null;
      toliId?: string | null;
    }
  | { event: 'home:changed'; userIds: string[] }
  | { event: 'home:chat:changed'; userIds: string[]; homeId: string }
  | { event: 'home:privacy:changed'; userIds: string[] }
  | {
      event:
        | 'home:member:joined'
        | 'home:member:left'
        | 'home:member:removed'
        | 'home:destroyed'
        | 'home:invitation:accepted'
        | 'home:invitation:rejected'
        | 'home:invitation:expired'
        | 'home:join-request:accepted'
        | 'home:join-request:rejected'
        | 'home:join-request:expired';
      userIds: string[];
      homeId: string;
      userId?: string;
      offerId?: string;
    }
  | {
      event: 'home:invitation:new';
      userIds: string[];
      invitation: {
        id: string;
        homeId: string;
        inviterId: string;
        inviteeId: string;
        expiresAt: string;
      };
    }
  | {
      event: 'home:join-request:new';
      userIds: string[];
      joinRequest: {
        id: string;
        homeId: string;
        requesterId: string;
        targetMemberId: string;
        expiresAt: string;
      };
    };

@Injectable()
export class FanoutService {
  private readonly logger = new Logger(FanoutService.name);

  constructor(private readonly redis: RedisService) {}

  // Fire-and-forget by design: callers `void` this. A Redis outage must
  // never fail the mutation; clients still converge via polling.
  // `data` carries event-specific payloads (e.g. a new invitation) so the
  // realtime app can push them without another database read.
  async publishUserEvent(
    userIds: Array<string | null | undefined>,
    event: FanoutUserEvent['event'],
    data?: Record<string, unknown>,
  ): Promise<void> {
    const unique = [
      ...new Set(userIds.filter((id): id is string => Boolean(id))),
    ];

    if (unique.length === 0) {
      return;
    }

    try {
      const payload = { event, userIds: unique, ...data } as FanoutUserEvent;
      await this.redis.connection.publish(
        REALTIME_FANOUT_CHANNEL,
        JSON.stringify(payload),
      );
    } catch (error) {
      this.logger.debug(
        `Fanout publish failed for ${event}: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }
  }
}
