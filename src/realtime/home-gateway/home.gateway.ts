import {
  ConnectedSocket,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Server } from 'socket.io';
import type Redis from 'ioredis';
import { RedisService } from '@app/core/redis/redis.service';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { notificationAllowed } from '@app/common/notification-preferences';
import {
  RealtimeAuthService,
  RealtimeSocket,
} from '@app/realtime/realtime-auth/realtime-auth.service';
import { PresenceService } from '@app/realtime/presence/presence.service';
import {
  REALTIME_FANOUT_CHANNEL,
  type FanoutUserEvent,
} from '@app/realtime/fanout/fanout.service';

// Home realtime fanout (Phase 6). Clients join `user:{id}` on connect; the
// API app publishes Home mutations over Redis (separate process) which are
// re-emitted here as domain events. Socket events are notifications only —
// clients converge on the authoritative state via GET /home (spec #48-49).
// Domain events and state invalidation both use the same user-scoped fanout.
@WebSocketGateway({
  namespace: '/home',
  cors: {
    origin: true,
    credentials: true,
  },
})
export class HomeGateway
  implements
    OnGatewayConnection,
    OnGatewayDisconnect,
    OnModuleInit,
    OnModuleDestroy
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(HomeGateway.name);
  private subscriber: Redis | null = null;

  constructor(
    private readonly auth: RealtimeAuthService,
    private readonly redis: RedisService,
    private readonly presence: PresenceService,
    private readonly config: ConfigService,
    @Optional()
    private readonly prisma?: PrismaService,
  ) {}

  async handleConnection(socket: RealtimeSocket) {
    if (!this.config.get<boolean>('home.enabled', true)) {
      socket.disconnect();
      return;
    }
    try {
      await this.auth.authenticate(socket);
    } catch {
      socket.emit('auth:error', {
        code: 'INVALID_ACCESS_TOKEN',
        message: 'Your session is invalid or expired.',
      });
      socket.disconnect();
      return;
    }

    const user = socket.data.user;

    if (!user) {
      socket.emit('auth:error', { code: 'AUTH_REQUIRED' });
      socket.disconnect();
      return;
    }

    await socket.join(`user:${user.id}`);
    // Presence is per-socket (spec #20 reuses this infra): without this,
    // users idling on Home never count as online and every connection reads
    // as offline. Offline still never means leaving (spec Rule 7).
    await this.presence.markOnline(user.id, socket.id);
    socket.emit('home:ready');
  }

  async handleDisconnect(socket: RealtimeSocket) {
    const user = socket.data.user;

    if (!user) {
      return;
    }

    await this.presence.markOffline(user.id, socket.id);
    await socket.leave(`user:${user.id}`);
  }

  // Heartbeat from the client (~30s) keeps the 60s presence TTL alive for
  // mostly-idle Home sockets. Same pattern as the channel gateway's refresh.
  @SubscribeMessage('home:heartbeat')
  async heartbeat(@ConnectedSocket() socket: RealtimeSocket) {
    const user = socket.data.user;

    if (!user) {
      return { ok: false };
    }

    await this.presence.refreshSocket(user.id, socket.id);
    return { ok: true };
  }

  async onModuleInit() {
    try {
      // A dedicated duplicate: a subscriber-mode connection cannot run
      // commands, so the shared client must never subscribe.
      const subscriber = this.redis.connection.duplicate();
      if (subscriber.status !== 'ready') {
        await subscriber.connect();
      }
      await subscriber.subscribe(REALTIME_FANOUT_CHANNEL);
      subscriber.on('message', (channel, message) => {
        if (channel === REALTIME_FANOUT_CHANNEL) {
          this.dispatch(message);
        }
      });
      subscriber.on('error', (error: Error) => {
        this.logger.warn(`Fanout subscriber error: ${error.message}`);
      });
      this.subscriber = subscriber;
      this.logger.log('Fanout subscriber established');
    } catch (error) {
      this.logger.warn(
        `Fanout subscriber unavailable: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }
  }

  async onModuleDestroy() {
    if (!this.subscriber) {
      return;
    }

    try {
      await this.subscriber.unsubscribe(REALTIME_FANOUT_CHANNEL);
      await this.subscriber.quit();
    } catch (error) {
      this.logger.debug(
        `Fanout subscriber teardown failed: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    } finally {
      this.subscriber = null;
    }
  }

  private dispatch(raw: string) {
    let payload: FanoutUserEvent;

    try {
      payload = JSON.parse(raw) as FanoutUserEvent;
    } catch {
      this.logger.debug('Ignoring malformed fanout message');
      return;
    }

    if (!payload || !Array.isArray(payload.userIds)) {
      this.logger.debug('Ignoring unknown fanout event');
      return;
    }

    switch (payload.event) {
      case 'home:member:joined':
      case 'home:member:left':
      case 'home:member:removed':
      case 'home:destroyed':
      case 'home:invitation:accepted':
      case 'home:invitation:rejected':
      case 'home:invitation:expired':
      case 'home:join-request:accepted':
      case 'home:join-request:rejected':
      case 'home:join-request:expired':
        for (const userId of payload.userIds) {
          this.server.to(`user:${userId}`).emit(payload.event, {
            homeId: payload.homeId,
            userId: payload.userId,
            offerId: payload.offerId,
          });
        }
        this.emitHomeState(payload.userIds);
        break;
      case 'home:changed':
        this.emitHomeState(payload.userIds);
        break;
      case 'home:chat:changed':
        for (const userId of payload.userIds) {
          this.server.local.to(`user:${userId}`).emit(payload.event, { homeId: payload.homeId });
        }
        break;
      case 'home:privacy:changed':
        for (const userId of payload.userIds) {
          this.server.to(`user:${userId}`).emit('home:privacy:changed');
        }
        this.emitHomeState(payload.userIds);
        break;
      case 'home:invitation:new':
        if (!isInvitationPayload(payload.invitation)) {
          this.logger.debug('Ignoring malformed home invitation event');
          return;
        }
        void this.sendInvitationAlerts(payload).catch(() => this.emitHomeState(payload.userIds));
        break;
      case 'home:join-request:new':
        if (!isJoinRequestPayload(payload.joinRequest)) {
          this.logger.debug('Ignoring malformed home join-request event');
          return;
        }
        for (const userId of payload.userIds) {
          this.server.to(`user:${userId}`).emit('home:join-request:new', {
            joinRequest: payload.joinRequest,
          });
        }
        break;
      default:
        this.logger.debug('Ignoring unknown fanout event');
    }
  }

  private async sendInvitationAlerts(payload: Extract<FanoutUserEvent, { event: 'home:invitation:new' }>) {
    const settings = this.prisma
      ? await this.prisma.userSettings.findMany({
          where: { userId: { in: payload.userIds } },
          select: { userId: true, notifications: true },
        })
      : [];
    const byUser = new Map(settings?.map((entry) => [entry.userId, entry.notifications]));
    for (const userId of payload.userIds) {
      if (notificationAllowed(byUser.get(userId), 'homeInvites')) {
        this.server.to(`user:${userId}`).emit('home:invitation:new', { invitation: payload.invitation });
      } else {
        this.emitHomeState([userId]);
      }
    }
  }

  private emitHomeState(userIds: string[]) {
    for (const userId of userIds) {
      this.server.to(`user:${userId}`).emit('home:state', { userIds });
    }
  }
}

function isInvitationPayload(
  value: unknown,
): value is Extract<
  FanoutUserEvent,
  { event: 'home:invitation:new' }
>['invitation'] {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record['id'] === 'string' &&
    typeof record['homeId'] === 'string' &&
    typeof record['inviterId'] === 'string' &&
    typeof record['inviteeId'] === 'string' &&
    typeof record['expiresAt'] === 'string'
  );
}

function isJoinRequestPayload(
  value: unknown,
): value is Extract<
  FanoutUserEvent,
  { event: 'home:join-request:new' }
>['joinRequest'] {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record['id'] === 'string' &&
    typeof record['homeId'] === 'string' &&
    typeof record['requesterId'] === 'string' &&
    typeof record['targetMemberId'] === 'string' &&
    typeof record['expiresAt'] === 'string'
  );
}
