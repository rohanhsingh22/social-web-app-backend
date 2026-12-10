import { ForbiddenException } from '@nestjs/common';
import { ChannelGateway } from './channel.gateway';
import { ChannelsService } from '@app/modules/channels/channels.service';
import { RedisService } from '@app/core/redis/redis.service';
import { PresenceService } from '@app/realtime/presence/presence.service';
import { RealtimeAuthService } from '@app/realtime/realtime-auth/realtime-auth.service';
import { RealtimeRateLimitService } from '@app/realtime/realtime-rate-limit/realtime-rate-limit.service';
import { RealtimeSocket } from '@app/realtime/realtime-auth/realtime-auth.service';

describe('ChannelGateway', () => {
  const createGateway = () => {
    const authenticate = jest.fn();
    const getBySlugOrId = jest.fn();
    const getToliChannelById = jest.fn();
    const getToliChannelByToliId = jest.fn();
    const hasToliChannelAccess = jest.fn().mockResolvedValue(true);
    const broadcastSharedRoomJoin = jest.fn().mockResolvedValue(undefined);
    const getMembershipChannel = jest.fn();
    const hasMembershipChannelAccess = jest.fn();
    const getMembershipChannelMemberIds = jest.fn();
    const persistChannelMessage = jest.fn();
    const setMessageReaction = jest.fn();
    const getChatRestrictions = jest.fn().mockResolvedValue([]);
    const markOnline = jest.fn();
    const markOffline = jest.fn();
    const joinChannel = jest.fn();
    const leaveChannel = jest.fn();
    const onlineCount = jest.fn();
    const checkChannelMessage = jest.fn();
    const checkChannelReaction = jest.fn().mockResolvedValue({ allowed: true });

    const auth = { authenticate } as unknown as RealtimeAuthService;
    const channels = {
      getBySlugOrId,
      getToliChannelById,
      getToliChannelByToliId,
      hasToliChannelAccess,
      broadcastSharedRoomJoin,
      getMembershipChannel,
      hasMembershipChannelAccess,
      getMembershipChannelMemberIds,
      persistChannelMessage,
      setMessageReaction,
      getChatRestrictions,
    } as unknown as ChannelsService;
    const presence = {
      markOnline,
      markOffline,
      joinChannel,
      leaveChannel,
      onlineCount,
    } as unknown as PresenceService;
    const rateLimit = {
      checkChannelMessage,
      checkChannelReaction,
    } as unknown as RealtimeRateLimitService;
    const subscriber = {
      status: 'ready',
      subscribe: jest.fn(),
      unsubscribe: jest.fn(),
      quit: jest.fn(),
      on: jest.fn(),
    };
    const redis = {
      connection: { duplicate: jest.fn().mockReturnValue(subscriber) },
    } as unknown as RedisService;

    const gateway = new ChannelGateway(auth, channels, presence, rateLimit, redis);
    const sendMembershipEvent = jest.fn();
    const toLocal = jest.fn().mockReturnValue({ emit: sendMembershipEvent });
    const emitMessage = jest.fn();
    const emitToFilteredRoom = jest.fn();
    const except = jest.fn().mockReturnValue({ emit: emitToFilteredRoom });
    const fetchRoomSockets = jest.fn();
    gateway.server = {
      to: jest.fn().mockReturnValue({ emit: emitMessage, except }),
      in: jest.fn().mockReturnValue({ fetchSockets: fetchRoomSockets }),
      local: { to: toLocal },
      fetchSockets: jest.fn().mockResolvedValue([]),
    } as unknown as ChannelGateway['server'];

    return {
      gateway,
      authenticate,
      getBySlugOrId,
      getToliChannelById,
      getToliChannelByToliId,
      sendMembershipEvent,
      toLocal,
      hasToliChannelAccess,
      broadcastSharedRoomJoin,
      getMembershipChannel,
      hasMembershipChannelAccess,
      getMembershipChannelMemberIds,
      fetchRoomSockets,
      persistChannelMessage,
      setMessageReaction,
      getChatRestrictions,
      emitMessage,
      emitToFilteredRoom,
      except,
      markOnline,
      markOffline,
      joinChannel,
      leaveChannel,
      onlineCount,
      checkChannelMessage,
    };
  };

  const createJoinedSocket = (
    user: RealtimeSocket['data']['user'],
    channelIds: string[] = [],
  ) => {
    const socket = createSocket(user);
    for (const channelId of channelIds) {
      socket.data.joinedChannelIds.add(channelId);
      (socket.rooms as Set<string>).add(`channel:${channelId}`);
    }
    return socket;
  };

  it('broadcasts a refresh to other channel sockets only when a reaction changes', async () => {
    const { gateway, setMessageReaction } = createGateway();
    const sender = createSocket({ id: 'sender', role: 'user', status: 'active' });
    const emit = jest.fn();
    sender.to = jest.fn().mockReturnValue({ emit });
    const channelId = '73ca775a-7a61-4a1f-8104-efd236dddc9a';
    const messageId = 'a590308c-b6ad-4636-acdc-46fbb97e22f1';
    const payload = { channelId, messageId, emoji: 'blob_thumbs_up', reacted: true };
    setMessageReaction.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await expect(gateway.setReaction(createSocket(), payload)).resolves.toEqual({ ok: false, code: 'AUTH_REQUIRED' });
    await expect(gateway.setReaction(sender, { ...payload, emoji: 'heart' })).resolves.toEqual({ ok: false, code: 'INVALID_REACTION' });
    await expect(gateway.setReaction(sender, payload)).resolves.toEqual({ ok: true });
    await expect(gateway.setReaction(sender, payload)).resolves.toEqual({ ok: true });
    expect(setMessageReaction).toHaveBeenCalledWith(channelId, messageId, 'sender', 'blob_thumbs_up', true);
    expect(sender.to).toHaveBeenCalledWith(`channel:${channelId}`);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith('channel:reactions:changed', { channelId });
  });

  const createSocket = (user?: RealtimeSocket['data']['user']) => {
    const joinedChannelIds = new Set<string>();
    const socket = {
      data: { user, isGuest: !user, joinedChannelIds },
      rooms: new Set<string>(),
      emit: jest.fn(),
      join: jest.fn(),
      leave: jest.fn(),
      disconnect: jest.fn(),
    } as unknown as RealtimeSocket & { rooms: Set<string> };

    return socket;
  };

  it.each([false, true])('excludes blocked users from live messages (Toli: %s)', async (isToli) => {
    const {
      gateway,
      getBySlugOrId,
      persistChannelMessage,
      checkChannelMessage,
      getChatRestrictions,
      emitMessage,
      emitToFilteredRoom,
      except,
    } = createGateway();
    getBySlugOrId.mockResolvedValue({ id: 'room', toliId: isToli ? 'toli' : null });
    const createdAt = new Date('2026-12-03T00:00:01Z');
    const message = { id: 'message', body: 'Hello', createdAt };
    persistChannelMessage.mockResolvedValue(message);
    checkChannelMessage.mockResolvedValue({ allowed: true });
    getChatRestrictions.mockResolvedValue([
      { otherUserId: 'blocked-user', unblockedAt: null },
      { otherUserId: 'unblocked-after-send', unblockedAt: createdAt },
      { otherUserId: 'unblocked-before-send', unblockedAt: new Date(createdAt.getTime() - 1) },
    ]);

    const sender = createSocket({ id: 'sender', role: 'user', status: 'active' });
    await expect(
      gateway.sendChannelMessage(sender, { channelId: 'room', body: 'Hello' }),
    ).resolves.toMatchObject({ ok: true });

    expect(getChatRestrictions).toHaveBeenCalledWith('sender');
    expect(except).toHaveBeenCalledWith(['user:blocked-user', 'user:unblocked-after-send']);
    expect(emitToFilteredRoom).toHaveBeenCalledWith('channel:message:new', message);
    expect(emitMessage).not.toHaveBeenCalled();
  });

  it.each([
    { slug: 'city-kolkata', type: 'region' },
    { slug: 'age-group-13-17', type: 'age' },
  ])('blocks nonmembers from $type joins and sends, and skips stale sockets during delivery', async ({ slug, type }) => {
    const setup = createGateway();
    const { gateway } = setup;
    const channel = { id: 'private-room', slug, type, visibility: 'private', toliId: null };
    const sender = createSocket({ id: 'sender', role: 'user', status: 'active' });
    const formerMember = createSocket({ id: 'former', role: 'user', status: 'active' });
    setup.getMembershipChannel.mockResolvedValue(channel);
    setup.hasMembershipChannelAccess.mockImplementation(async (userId) => userId === 'sender');
    await expect(gateway.joinChannel(formerMember, { channelId: channel.id }))
      .resolves.toEqual({ ok: false, code: 'CHANNEL_NOT_FOUND' });
    await expect(gateway.sendChannelMessage(formerMember, { channelId: channel.id, body: 'Hello' }))
      .resolves.toEqual({ ok: false, code: 'CHANNEL_NOT_FOUND' });
    expect(setup.persistChannelMessage).not.toHaveBeenCalled();

    setup.checkChannelMessage.mockResolvedValue({ allowed: true });
    const message = { id: 'message', createdAt: new Date() };
    setup.persistChannelMessage.mockResolvedValue(message);
    setup.fetchRoomSockets.mockResolvedValue([
      { id: 'current-socket', data: sender.data },
      { id: 'stale-socket', data: formerMember.data },
    ]);
    setup.getMembershipChannelMemberIds.mockResolvedValue(new Set(['sender']));
    await expect(gateway.sendChannelMessage(sender, { channelId: channel.id, body: 'Hello' }))
      .resolves.toEqual({ ok: true, message });
    expect(gateway.server.to).toHaveBeenCalledWith(['current-socket']);
    expect(setup.emitMessage).toHaveBeenCalledWith('channel:message:new', message);
  });

  it('marks an authenticated socket online on connect', async () => {
    const { gateway, authenticate, markOnline } = createGateway();
    const socket = createSocket();
    authenticate.mockImplementation(async (s: RealtimeSocket) => {
      s.data.user = { id: 'user-1', status: 'active', role: 'user' };
    });

    await gateway.handleConnection(socket);

    expect(markOnline).toHaveBeenCalledWith('user-1', undefined);
  });

  it('disconnects a socket with an invalid token', async () => {
    const { gateway, authenticate } = createGateway();
    const socket = createSocket();
    authenticate.mockRejectedValue(new Error('invalid'));

    await gateway.handleConnection(socket);

    expect(socket.disconnect).toHaveBeenCalledWith(true);
    expect(socket.emit).toHaveBeenCalledWith('auth:error', expect.any(Object));
  });

  it('joins a channel and records authenticated presence', async () => {
    const { gateway, getBySlugOrId, joinChannel } = createGateway();
    getBySlugOrId.mockResolvedValue({ id: 'channel-1' });
    const socket = createSocket({
      id: 'user-1',
      status: 'active',
      role: 'user',
    });

    await expect(
      gateway.joinChannel(socket, { channelId: 'channel-1' }),
    ).resolves.toEqual({ ok: true, channelId: 'channel-1' });

    expect(socket.join).toHaveBeenCalledWith('channel:channel-1');
    expect(socket.join).toHaveBeenNthCalledWith(1, 'user:user-1');
    expect(socket.data.joinedChannelIds.has('channel-1')).toBe(true);
    expect(joinChannel).toHaveBeenCalledWith('channel-1', 'user-1');
  });

  it('does not double-count presence on duplicate join', async () => {
    const { gateway, getBySlugOrId, joinChannel } = createGateway();
    getBySlugOrId.mockResolvedValue({ id: 'channel-1' });
    const socket = createSocket({
      id: 'user-1',
      status: 'active',
      role: 'user',
    });

    await gateway.joinChannel(socket, { channelId: 'channel-1' });
    await gateway.joinChannel(socket, { channelId: 'channel-1' });

    expect(joinChannel).toHaveBeenCalledTimes(1);
  });

  it('leaves a channel and clears presence', async () => {
    const { gateway, getBySlugOrId, leaveChannel } = createGateway();
    getBySlugOrId.mockResolvedValue({ id: 'channel-1' });
    const socket = createSocket({
      id: 'user-1',
      status: 'active',
      role: 'user',
    });

    await gateway.joinChannel(socket, { channelId: 'channel-1' });
    await gateway.leaveChannel(socket, { channelId: 'channel-1' });

    expect(socket.leave).toHaveBeenCalledWith('channel:channel-1');
    expect(socket.data.joinedChannelIds.has('channel-1')).toBe(false);
    expect(leaveChannel).toHaveBeenCalledWith('channel-1', 'user-1');
  });

  it('rejects a guest message send', async () => {
    const { gateway } = createGateway();
    const socket = createSocket();

    await expect(
      gateway.sendChannelMessage(socket, {
        channelId: 'channel-1',
        body: 'hello',
      }),
    ).resolves.toEqual({ ok: false, code: 'AUTH_REQUIRED' });
  });

  it('rejects an empty message body', async () => {
    const { gateway } = createGateway();
    const socket = createSocket({ id: 'user-1', status: 'active', role: 'user' });

    await expect(
      gateway.sendChannelMessage(socket, { channelId: 'channel-1', body: '   ' }),
    ).resolves.toEqual({ ok: false, code: 'MESSAGE_REQUIRED' });
  });

  it.each(['  hello  ', 'x'.repeat(150)])('persists and broadcasts a valid channel message', async (body) => {
    const {
      gateway,
      getBySlugOrId,
      persistChannelMessage,
      checkChannelMessage,
    } = createGateway();
    getBySlugOrId.mockResolvedValue({ id: 'channel-1', toliId: null });
    persistChannelMessage.mockResolvedValue({ id: 'message-1', body: body.trim() });
    checkChannelMessage.mockResolvedValue({ allowed: true });
    const socket = createSocket({ id: 'user-1', status: 'active', role: 'user' });

    await expect(
      gateway.sendChannelMessage(socket, {
        channelId: 'channel-1',
        body,
      }),
    ).resolves.toEqual({ ok: true, message: { id: 'message-1', body: body.trim() } });

    expect(persistChannelMessage).toHaveBeenCalledWith(
      'channel-1',
      'user-1',
      body.trim(),
    );
    expect(checkChannelMessage).toHaveBeenCalledWith('user-1', 'channel-1');
  });

  it('rejects a 151-character channel message before persistence', async () => {
    const { gateway, persistChannelMessage } = createGateway();
    const socket = createSocket({ id: 'user-1', status: 'active', role: 'user' });

    await expect(gateway.sendChannelMessage(socket, {
      channelId: 'toli-channel', body: 'x'.repeat(151),
    })).resolves.toEqual({ ok: false, code: 'MESSAGE_TOO_LONG' });
    expect(persistChannelMessage).not.toHaveBeenCalled();
  });

  it('cleans up channel presence on disconnect using tracked joins', async () => {
    const { gateway, getBySlugOrId, markOffline, leaveChannel } = createGateway();
    getBySlugOrId.mockResolvedValue({ id: 'channel-1' });
    const socket = createSocket({ id: 'user-1', status: 'active', role: 'user' });

    await gateway.joinChannel(socket, { channelId: 'channel-1' });
    await gateway.handleDisconnect(socket);

    expect(markOffline).toHaveBeenCalledWith('user-1', undefined);
    expect(leaveChannel).toHaveBeenCalledWith('channel-1', 'user-1');
  });

  it('rejects Toli room joins for guests and other Tolies', async () => {
    const {
      gateway,
      getBySlugOrId,
      getToliChannelById,
      hasToliChannelAccess,
      broadcastSharedRoomJoin,
    } = createGateway();
    getBySlugOrId.mockRejectedValue(new Error('not public'));
    getToliChannelById.mockResolvedValue({
      id: 'toli-channel-1',
      toliId: 'vector-id',
    });

    const guest = createSocket();
    await expect(
      gateway.joinChannel(guest, { channelId: 'toli-channel-1' }),
    ).resolves.toEqual({ ok: false, code: 'AUTH_REQUIRED' });

    hasToliChannelAccess.mockResolvedValue(false);
    const outsider = createSocket({
      id: 'user-2',
      status: 'active',
      role: 'user',
    });
    await expect(
      gateway.joinChannel(outsider, { channelId: 'toli-channel-1' }),
    ).resolves.toEqual({ ok: false, code: 'TOLI_FORBIDDEN' });
    expect(outsider.join).not.toHaveBeenCalled();

    hasToliChannelAccess.mockResolvedValue(true);
    const member = createSocket({
      id: 'user-1',
      status: 'active',
      role: 'user',
    });
    await expect(
      gateway.joinChannel(member, { channelId: 'toli-channel-1' }),
    ).resolves.toEqual({ ok: true, channelId: 'toli-channel-1' });
    expect(broadcastSharedRoomJoin).toHaveBeenCalledTimes(1);
    expect(broadcastSharedRoomJoin).toHaveBeenCalledWith(expect.objectContaining({ toliId: 'vector-id' }), 'user-1');
  });

  it('rejects Toli room sends from other Tolies', async () => {
    const {
      gateway,
      getBySlugOrId,
      getToliChannelById,
      hasToliChannelAccess,
      persistChannelMessage,
    } = createGateway();
    getBySlugOrId.mockRejectedValue(new Error('not public'));
    getToliChannelById.mockResolvedValue({
      id: 'toli-channel-1',
      toliId: 'vector-id',
    });
    hasToliChannelAccess.mockResolvedValue(false);
    const socket = createSocket({
      id: 'user-2',
      status: 'active',
      role: 'user',
    });

    await expect(
      gateway.sendChannelMessage(socket, {
        channelId: 'toli-channel-1',
        body: 'hello',
      }),
    ).resolves.toEqual({ ok: false, code: 'TOLI_FORBIDDEN' });
    expect(socket.emit).toHaveBeenCalledWith(
      'channel:error',
      expect.objectContaining({ code: 'TOLI_FORBIDDEN' }),
    );
    expect(persistChannelMessage).not.toHaveBeenCalled();
  });

  it('notifies only the affected rooms when a member switches Tolies', async () => {
    const { gateway, getToliChannelByToliId, sendMembershipEvent, toLocal } =
      createGateway();
    getToliChannelByToliId
      .mockResolvedValueOnce({ id: 'flux-room' })
      .mockResolvedValueOnce({ id: 'orbit-room' });

    await gateway['dispatchFanout'](JSON.stringify({
      event: 'toli:changed',
      userIds: ['sender'],
      previousToliId: 'flux',
      toliId: 'orbit',
    }));
    expect(toLocal.mock.calls).toEqual([['channel:flux-room'], ['channel:orbit-room']]);
    expect(sendMembershipEvent.mock.calls).toEqual([
      ['channel:toli-membership', { channelId: 'flux-room', userId: 'sender', member: false }],
      ['channel:toli-membership', { channelId: 'orbit-room', userId: 'sender', member: true }],
    ]);
  });

  it('maps fresh USER_BANNED enforcement to the banned event and ack', async () => {
    const { gateway, getBySlugOrId, persistChannelMessage, checkChannelMessage } =
      createGateway();
    getBySlugOrId.mockResolvedValue({ id: 'channel-1', toliId: null });
    checkChannelMessage.mockResolvedValue({ allowed: true });
    persistChannelMessage.mockRejectedValue(
      new ForbiddenException('USER_BANNED'),
    );
    const socket = createSocket({
      id: 'user-1',
      status: 'active',
      role: 'user',
    });

    await expect(
      gateway.sendChannelMessage(socket, {
        channelId: 'channel-1',
        body: 'hello',
      }),
    ).resolves.toEqual({ ok: false, code: 'USER_BANNED' });
    expect(socket.emit).toHaveBeenCalledWith(
      'user:banned',
      expect.objectContaining({ code: 'USER_BANNED' }),
    );
  });

  it('evicts sockets from Toli rooms they can no longer access', async () => {
    const { gateway, getBySlugOrId, hasToliChannelAccess, leaveChannel } =
      createGateway();
    getBySlugOrId.mockImplementation((slug: string) => {
      if (slug === 'old-room-id') {
        return Promise.resolve({ id: 'old-room-id', toliId: 'old-toli' });
      }
      return Promise.resolve({ id: 'general', toliId: null });
    });
    // Old Toli room: forbidden. Public room: hasToliChannelAccess true.
    hasToliChannelAccess.mockImplementation(
      (_userId: string, channel: { toliId: string | null }) =>
        Promise.resolve(channel.toliId !== 'old-toli'),
    );
    const socket = createJoinedSocket(
      { id: 'user-1', status: 'active', role: 'user' },
      ['old-room-id', 'general'],
    );
    gateway.server = {
      fetchSockets: jest.fn().mockResolvedValue([socket]),
      to: jest.fn().mockReturnValue({ emit: jest.fn() }),
    } as unknown as ChannelGateway['server'];

    await (gateway as unknown as {
      evictStaleRooms: (userId: string, ageOnly: boolean) => Promise<void>;
    }).evictStaleRooms('user-1', false);

    expect(socket.leave).toHaveBeenCalledWith('channel:old-room-id');
    expect(socket.leave).not.toHaveBeenCalledWith('channel:general');
    expect(socket.data.joinedChannelIds.has('old-room-id')).toBe(false);
    expect(socket.data.joinedChannelIds.has('general')).toBe(true);
    expect(leaveChannel).toHaveBeenCalledWith('old-room-id', 'user-1');
    expect(socket.emit).toHaveBeenCalledWith(
      'channel:kicked',
      expect.objectContaining({
        channelId: 'old-room-id',
        code: 'TOLI_FORBIDDEN',
      }),
    );
  });

  it('leaves other users sockets alone during eviction', async () => {
    const { gateway } = createGateway();
    const other = createJoinedSocket(
      { id: 'user-2', status: 'active', role: 'user' },
      ['old-room-id'],
    );
    gateway.server = {
      fetchSockets: jest.fn().mockResolvedValue([other]),
      to: jest.fn().mockReturnValue({ emit: jest.fn() }),
    } as unknown as ChannelGateway['server'];

    await (gateway as unknown as {
      evictStaleRooms: (userId: string, ageOnly: boolean) => Promise<void>;
    }).evictStaleRooms('user-1', false);

    expect(other.leave).not.toHaveBeenCalled();
    expect(other.data.joinedChannelIds.has('old-room-id')).toBe(true);
  });
});
