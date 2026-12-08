import { ChatReactionScope, Prisma } from '@prisma/client';

const REACTION_COIN_REWARD = 1;

export async function setRewardedReaction(
  tx: Prisma.TransactionClient,
  scope: ChatReactionScope,
  messageId: string,
  reactorId: string,
  authorId: string,
  reacted: boolean,
) {
  const key = { scope, messageId, reactorId };
  if (!reacted) {
    await tx.chatReactionCredit.updateMany({ where: { ...key, reacted: true }, data: { reacted: false } });
    return;
  }

  const inserted = await tx.chatReactionCredit.createMany({ data: key, skipDuplicates: true });
  if (!inserted.count) {
    if (scope !== ChatReactionScope.channel) {
      await tx.chatReactionCredit.updateMany({ where: { ...key, reacted: false }, data: { reacted: true } });
    }
    return;
  }

  if (reactorId === authorId) return;
  await tx.eventCoinWallet.upsert({
    where: { userId: authorId },
    create: { userId: authorId, balance: REACTION_COIN_REWARD },
    update: { balance: { increment: REACTION_COIN_REWARD } },
  });
  await tx.eventCoinTransaction.create({
    data: {
      userId: authorId,
      amount: REACTION_COIN_REWARD,
      reason: 'chat_reaction_received',
      metadata: { scope, messageId },
    },
  });
}

export async function chatReactionSummaries(
  db: Prisma.TransactionClient,
  scope: ChatReactionScope,
  ids: string[],
  viewerId: string,
) {
  if (!ids.length) return new Map<string, { count: number; reacted: boolean }>();
  const where = { scope, messageId: { in: ids }, reacted: true };
  const [counts, own] = await Promise.all([
    db.chatReactionCredit.groupBy({ by: ['messageId'], where, _count: { _all: true } }),
    db.chatReactionCredit.findMany({ where: { ...where, reactorId: viewerId }, select: { messageId: true } }),
  ]);
  const reacted = new Set(own.map(({ messageId }) => messageId));
  return new Map(counts.map(({ messageId, _count }) => [messageId, { count: _count._all, reacted: reacted.has(messageId) }]));
}
