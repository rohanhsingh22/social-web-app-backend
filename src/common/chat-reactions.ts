import { ChatReactionScope, Prisma } from '@prisma/client';
import { ForbiddenException } from '@nestjs/common';

export async function setChatReaction(
  tx: Prisma.TransactionClient,
  scope: ChatReactionScope,
  messageId: string,
  reactorId: string,
  authorId: string,
  reacted: boolean,
) {
  if (reacted && reactorId === authorId) {
    throw new ForbiddenException('SELF_REACTION_NOT_ALLOWED');
  }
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
