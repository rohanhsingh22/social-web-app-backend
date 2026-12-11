import { Prisma } from '@prisma/client';
import { setChatReaction } from './chat-reactions';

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

describe('chat reactions', () => {
  it.each(['channel', 'dm', 'home'] as const)('records %s reactions without awarding coins', async (scope) => {
    const { tx, db } = fixture();
    await setChatReaction(tx, scope, 'message', 'peer', 'author', true);
    await setChatReaction(tx, scope, 'message', 'peer', 'author', true);
    if (scope !== 'channel') {
      await setChatReaction(tx, scope, 'message', 'peer', 'author', false);
    }
    await setChatReaction(tx, scope, 'message', 'peer', 'author', true);
    await setChatReaction(tx, scope, 'message', 'another-peer', 'author', true);
    expect(db.eventCoinWallet.upsert).not.toHaveBeenCalled();
    expect(db.eventCoinTransaction.create).not.toHaveBeenCalled();
  });

  it.each(['home', 'dm'] as const)('rejects new self-reactions in %s while allowing removal of an old one', async (scope) => {
    const { tx, db } = fixture();
    await setChatReaction(tx, scope, 'message', 'author', 'author', false);
    expect(db.chatReactionCredit.createMany).not.toHaveBeenCalled();
    await expect(setChatReaction(tx, scope, 'message', 'author', 'author', true)).rejects.toThrow('SELF_REACTION_NOT_ALLOWED');
    expect(db.chatReactionCredit.createMany).not.toHaveBeenCalled();
    expect(db.eventCoinWallet.upsert).not.toHaveBeenCalled();
  });
});
