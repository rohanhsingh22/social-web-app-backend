import { UserRole, UserStatus } from '@prisma/client';
import { AdminSupportService } from './admin-support.service';
import type { AdminRequestUser } from './auth/admin-auth.guard';
import type { GrantRewardDto } from './dto/admin-support.dto';

const owner: AdminRequestUser = {
  id: 'owner',
  role: 'owner',
  status: 'active',
  sessionId: 'session',
};
const reward: GrantRewardDto = {
  kind: 'coins',
  amount: 50,
  reason: 'Contest reward',
  requestId: 'request',
};

function setup() {
  const tx = {
    user: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ role: UserRole.user, status: UserStatus.active }),
    },
  };
  const prisma = { ...tx, $transaction: jest.fn((work) => work(tx)) };
  const characters = { grantCoins: jest.fn().mockResolvedValue(100) };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const memberships = {
    getMembership: jest
      .fn()
      .mockResolvedValue({ homeId: 'home', role: 'PARTICIPANT' }),
    removeParticipantForModeration: jest.fn(
      async (_home, _target, _actor, log) => log(tx),
    ),
  };
  const support = new AdminSupportService(
    prisma as never,
    {} as never,
    characters as never,
    memberships as never,
    audit as never,
  );
  return { support, tx, characters, audit, memberships };
}

describe('Admin account support', () => {
  it('records and grants rewards in the same transaction', async () => {
    const { support, tx, audit, characters } = setup();
    await expect(support.grantReward(owner, 'user', reward)).resolves.toEqual({
      granted: true,
      balance: 100,
    });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'economy.coins_granted',
        targetId: 'user',
        reason: 'Contest reward',
        idempotencyKey: 'economy:owner:request',
      }),
      tx,
    );
    expect(characters.grantCoins).toHaveBeenCalledWith(
      'user',
      50,
      'admin_grant',
      undefined,
      tx,
    );
  });

  it('does not grant rewards if the audit write fails or the recipient is staff', async () => {
    const { support, tx, audit, characters } = setup();
    audit.log.mockRejectedValueOnce(new Error('audit failed'));
    await expect(support.grantReward(owner, 'user', reward)).rejects.toThrow(
      'audit failed',
    );
    tx.user.findUnique.mockResolvedValueOnce({
      role: UserRole.admin,
      status: UserStatus.active,
    });
    await expect(support.grantReward(owner, 'staff', reward)).rejects.toThrow(
      'REWARD_TARGET_INELIGIBLE',
    );
    expect(characters.grantCoins).not.toHaveBeenCalled();
  });

  it('does not remove a participant from a different Home than the one reviewed', async () => {
    const { support, memberships } = setup();
    await expect(
      support.removeHomeParticipant(owner, 'user', 'old-home', 'Reason'),
    ).rejects.toThrow('HOME_MEMBERSHIP_CHANGED');
    expect(memberships.removeParticipantForModeration).not.toHaveBeenCalled();
  });
});
