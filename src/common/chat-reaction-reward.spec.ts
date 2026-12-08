import { Prisma } from '@prisma/client';
import { setRewardedReaction } from './chat-reaction-reward';

function fixture() {
  const rows = new Map<string, boolean>();
  const key = (scope: string, messageId: string, reactorId: string) => [scope, messageId, reactorId].join('/');
  const db = {
    chatReactionCredit: {
      createMany: jest.fn(({ data }) => {
        const id = key(data.scope, data.messageId, data.reactorId);
        if (rows.has(id)) return { count: 0 };
        rows.set(id, true);
        return { count: 1 };
      }),
      updateMany: jest.fn(({ where, data }) => {
        const id = key(where.scope, where.messageId, where.reactorId);
        if (rows.get(id) !== where.reacted) return { count: 0 };
        rows.set(id, data.reacted);
        return { count: 1 };
      }),
    },
    eventCoinWallet: { upsert: jest.fn() },
    eventCoinTransaction: { create: jest.fn() },
  };
  return { db, tx: db as unknown as Prisma.TransactionClient };
}

describe('chat reaction rewards', () => {
  it.each(['channel', 'dm', 'home'] as const)('credits each new reactor once on a %s message', async (scope) => {
    const { tx, db } = fixture();
    await setRewardedReaction(tx, scope, 'message', 'peer', 'author', true);
    await setRewardedReaction(tx, scope, 'message', 'peer', 'author', true);
    if (scope !== 'channel') {
      await setRewardedReaction(tx, scope, 'message', 'peer', 'author', false);
    }
    await setRewardedReaction(tx, scope, 'message', 'peer', 'author', true);
    await setRewardedReaction(tx, scope, 'message', 'another-peer', 'author', true);
    expect(db.eventCoinWallet.upsert).toHaveBeenCalledTimes(2);
    expect(db.eventCoinWallet.upsert).toHaveBeenCalledWith({
      where: { userId: 'author' },
      create: { userId: 'author', balance: 1 },
      update: { balance: { increment: 1 } },
    });
    expect(db.eventCoinTransaction.create).toHaveBeenCalledTimes(2);
  });

  it('allows self-reactions without credit and ignores removal of an absent reaction', async () => {
    const { tx, db } = fixture();
    await setRewardedReaction(tx, 'home', 'message', 'author', 'author', false);
    expect(db.chatReactionCredit.createMany).not.toHaveBeenCalled();
    await setRewardedReaction(tx, 'home', 'message', 'author', 'author', true);
    expect(db.chatReactionCredit.createMany).toHaveBeenCalledTimes(1);
    expect(db.eventCoinWallet.upsert).not.toHaveBeenCalled();
  });
});
