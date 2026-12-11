import { randomUUID } from 'crypto';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { ProfilesService } from '@app/modules/profiles/profiles.service';
import { ToliService } from '@app/modules/toli/toli.service';
import { ThoughtsService } from '@app/modules/thoughts/thoughts.service';
import { FanoutService } from '@app/realtime/fanout/fanout.service';
import { UserSettingsService } from '@app/modules/user-settings/user-settings.service';

describe('Profile message likes (DB)', () => {
  const db = new PrismaService();
  const service = new ProfilesService(db, {} as ToliService, {} as ThoughtsService, {} as FanoutService);
  const ownerId = randomUUID();
  const peerId = randomUUID();
  const publicId = `TEST-${randomUUID().toUpperCase()}`;
  let channelId: string;
  let conversationId: string;
  let homeId: string;

  beforeAll(async () => {
    await db.$connect();
    await db.user.createMany({ data: [{ id: ownerId, publicUserId: publicId }, { id: peerId, publicUserId: `TEST-${randomUUID()}` }] });
    const channel = await db.channel.create({ data: { name: 'Test', slug: randomUUID(), type: 'general' } });
    channelId = channel.id;
    const conversation = await db.conversation.create({ data: {} });
    conversationId = conversation.id;
    const home = await db.home.create({ data: { ownerId } });
    homeId = home.id;
  });

  afterAll(async () => {
    if (channelId) await db.channel.delete({ where: { id: channelId } });
    if (conversationId) await db.conversation.delete({ where: { id: conversationId } });
    await db.user.deleteMany({ where: { id: { in: [ownerId, peerId] } } });
    await db.$disconnect();
  });

  it('counts active likes across chat types, applies privacy, and reflects removal', async () => {
    const channel = await db.channelMessage.create({ data: { channelId, senderId: ownerId, body: 'hello' } });
    const dm = await db.directMessage.create({ data: { conversationId, senderId: ownerId, body: 'hello' } });
    const home = await db.homeMessage.create({ data: { homeId, senderId: ownerId, clientId: randomUUID(), body: 'hello' } });
    await db.channelMessageReaction.createMany({ data: [
      { messageId: channel.id, userId: peerId, emoji: 'blob_thumbs_up' },
      { messageId: channel.id, userId: ownerId, emoji: 'blob_thumbs_up' },
      { messageId: channel.id, userId: peerId, emoji: 'heart' },
    ] });
    await db.chatReactionCredit.createMany({ data: [
      { scope: 'dm', messageId: dm.id, reactorId: peerId },
      { scope: 'home', messageId: home.id, reactorId: peerId },
      { scope: 'home', messageId: home.id, reactorId: ownerId },
    ] });
    await expect(service.getMessageLikes(ownerId)).resolves.toEqual({ totalLikes: 3 });
    await expect(service.getMessageLikes(peerId, publicId)).resolves.toEqual({ totalLikes: null });
    await new UserSettingsService(db).updateOwnSettings(ownerId, { profileVisibility: { messageLikes: true } });
    await expect(service.getMessageLikes(peerId, publicId)).resolves.toEqual({ totalLikes: 3 });
    await db.chatReactionCredit.updateMany({ where: { messageId: dm.id }, data: { reacted: false } });
    await db.channelMessage.update({ where: { id: channel.id }, data: { status: 'deleted' } });
    await expect(service.getMessageLikes(ownerId)).resolves.toEqual({ totalLikes: 1 });
    await db.block.create({ data: { blockerId: ownerId, blockedUserId: peerId } });
    await expect(service.getMessageLikes(peerId, publicId)).rejects.toThrow('PROFILE_NOT_FOUND');
  });
});
