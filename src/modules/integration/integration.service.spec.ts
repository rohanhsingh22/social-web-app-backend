import { IntegrationService } from './integration.service';
import { PrismaService } from '@app/core/prisma/prisma.service';
import { SessionService } from '@app/core/session/session.service';
import { ProviderRegistry } from './providers/provider.registry';

describe('IntegrationService display-name handling', () => {
  const createService = () => {
    const tx = {
      authIdentity: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), create: jest.fn(), delete: jest.fn() },
      user: { update: jest.fn(), create: jest.fn() },
      profile: { findUnique: jest.fn() },
      session: { findMany: jest.fn() },
      $queryRaw: jest.fn(),
    };
    const transaction = jest.fn(async (cb: (client: unknown) => unknown) =>
      cb(tx),
    );
    const prisma = { $transaction: transaction } as unknown as PrismaService;
    const sessionService = {
      createSession: jest.fn().mockResolvedValue({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        refreshExpiresAt: new Date('2026-06-01T00:00:00.000Z'),
      }),
    } as unknown as SessionService;
    const provider = {
      id: 'google',
      exchangeCode: jest.fn(),
      fetchProfile: jest.fn(),
    };
    const registry = {
      getProvider: jest.fn().mockReturnValue(provider),
    } as unknown as ProviderRegistry;

    return {
      service: new IntegrationService(prisma, sessionService, registry),
      tx,
      provider,
      sessionService,
    };
  };

  const providerProfile = (overrides = {}) => ({
    providerUserId: 'provider-123',
    email: 'rohan@example.com',
    displayName: 'Rohan',
    avatarUrl: 'https://example.com/avatar-b.png',
    ...overrides,
  });

  it('adds a verified Google subject without creating or modifying a user profile', async () => {
    const { service, tx } = createService();
    tx.$queryRaw.mockResolvedValue([{ status: 'active' }]);
    tx.authIdentity.findFirst.mockResolvedValue({ id: 'confirmed-owner' });
    await service.linkSignIn('hiro-user', 'google', providerProfile({ emailVerified: true }), 'confirmed-owner');
    expect(tx.authIdentity.create).toHaveBeenCalledWith({ data: {
      userId: 'hiro-user', provider: 'google', providerUserId: 'provider-123', providerEmail: 'rohan@example.com', providerDisplayName: 'Rohan', isAdditional: true,
    } });
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(tx.user.create).not.toHaveBeenCalled();
  });

  it('refuses a Google login already owned by another HiRotoli account', async () => {
    const { service, tx } = createService();
    tx.$queryRaw.mockResolvedValue([{ status: 'active' }]);
    tx.authIdentity.findFirst.mockResolvedValue({ id: 'confirmed-owner' });
    tx.authIdentity.findUnique.mockResolvedValue({ userId: 'different-user' });
    await expect(service.linkSignIn('hiro-user', 'google', providerProfile({ emailVerified: true }), 'confirmed-owner')).rejects.toThrow('SIGN_IN_IN_USE');
    expect(tx.authIdentity.create).not.toHaveBeenCalled();
    await expect(service.linkSignIn('hiro-user', 'google', providerProfile(), 'confirmed-owner')).rejects.toThrow('VERIFIED_GOOGLE_EMAIL_REQUIRED');
  });

  it('links a Facebook identity by its provider ID even when Facebook supplies no email', async () => {
    const { service, tx } = createService();
    tx.$queryRaw.mockResolvedValue([{ status: 'active' }]);
    tx.authIdentity.findFirst.mockResolvedValue({ id: 'confirmed-owner' });
    const profile = providerProfile({ email: undefined });
    await service.linkSignIn('hiro-user', 'facebook', profile, 'confirmed-owner');
    expect(tx.authIdentity.findUnique).toHaveBeenCalledWith({
      where: { provider_providerUserId: { provider: 'facebook', providerUserId: profile.providerUserId } },
      select: { userId: true },
    });
    expect(tx.authIdentity.create).toHaveBeenCalledWith({ data: expect.objectContaining({ userId: 'hiro-user', provider: 'facebook', isAdditional: true }) });
    tx.authIdentity.findUnique.mockResolvedValue({ userId: 'different-user' });
    await expect(service.linkSignIn('hiro-user', 'facebook', profile, 'confirmed-owner')).rejects.toThrow('SIGN_IN_IN_USE');
    expect(tx.authIdentity.create).toHaveBeenCalledTimes(1);
  });

  it('will not remove an original sign-in or allow a sign-in to confirm its own removal', async () => {
    const { service, tx } = createService();
    tx.authIdentity.findFirst.mockResolvedValue({ id: 'confirmed-owner' });
    tx.$queryRaw.mockResolvedValueOnce([{ status: 'active' }]).mockResolvedValueOnce([]);
    await expect(service.unlinkSignIn('hiro-user', 'initial', 'confirmed-owner')).rejects.toThrow('SIGN_IN_CANNOT_BE_REMOVED');
    await expect(service.unlinkSignIn('hiro-user', 'initial', 'initial')).rejects.toThrow('USE_ANOTHER_SIGN_IN');
    expect(tx.authIdentity.delete).not.toHaveBeenCalled();
  });

  it('never overwrites the HiRotoli display name on repeat login', async () => {
    const { service, tx, provider, sessionService } = createService();
    provider.exchangeCode.mockResolvedValue('provider-token');
    provider.fetchProfile.mockResolvedValue(providerProfile());
    tx.authIdentity.findUnique.mockResolvedValue({
      id: 'identity-id',
      userId: 'user-id',
      providerAvatarUrl: 'https://example.com/avatar-a.png',
      user: {
        profile: { avatarUrl: 'https://example.com/avatar-a.png' },
      },
    });
    tx.user.update.mockResolvedValue({
      id: 'user-id',
      status: 'active',
      role: 'user',
    });

    await service.loginWithProfile('google', await service.profileFromCode('google', 'code'), {});

    expect(sessionService.createSession).toHaveBeenCalledWith(
      'user-id',
      {},
      { status: 'active', role: 'user' },
      'google',
      'identity-id',
    );
    expect(tx.authIdentity.update).toHaveBeenCalledWith({
      where: { id: 'identity-id' },
      data: expect.objectContaining({
        providerDisplayName: 'Rohan',
        providerAvatarUrl: 'https://example.com/avatar-b.png',
      }),
    });
    const updateData = tx.user.update.mock.calls[0][0].data;
    expect(updateData.profile?.update?.displayName).toBeUndefined();
  });

  it('leaves a custom avatar alone while still syncing provider data', async () => {
    const { service, tx, provider } = createService();
    provider.exchangeCode.mockResolvedValue('provider-token');
    provider.fetchProfile.mockResolvedValue(providerProfile());
    tx.authIdentity.findUnique.mockResolvedValue({
      id: 'identity-id',
      userId: 'user-id',
      providerAvatarUrl: 'https://example.com/avatar-a.png',
      user: { profile: { avatarUrl: 'https://example.com/custom.png' } },
    });
    tx.user.update.mockResolvedValue({ id: 'user-id' });

    await service.loginWithProfile('google', await service.profileFromCode('google', 'code'), {});

    const updateData = tx.user.update.mock.calls[0][0].data;
    expect(updateData.profile).toBeUndefined();
    expect(updateData.lastLoginAt).toEqual(expect.any(Date));
  });

  it.each(['google', 'facebook'])('signs in through an added %s identity without changing the HiRotoli avatar', async (provider) => {
    const { service, tx, sessionService } = createService();
    tx.authIdentity.findUnique.mockResolvedValue({
      id: 'additional-identity', userId: 'existing-user', isAdditional: true,
      providerAvatarUrl: null, user: { profile: { avatarUrl: null } },
    });
    tx.user.update.mockResolvedValue({ id: 'existing-user', status: 'active', role: 'user' });

    const result = await service.loginWithProfile(provider, providerProfile(), {});

    expect(result.user.id).toBe('existing-user');
    expect(tx.user.create).not.toHaveBeenCalled();
    expect(tx.user.update).toHaveBeenCalledWith(expect.objectContaining({ data: { lastLoginAt: expect.any(Date) } }));
    expect(sessionService.createSession).toHaveBeenCalledWith('existing-user', {}, { status: 'active', role: 'user' }, provider, 'additional-identity');
  });

  it('suffixes a colliding provider display name on signup', async () => {
    const { service, tx, provider } = createService();
    provider.exchangeCode.mockResolvedValue('provider-token');
    provider.fetchProfile.mockResolvedValue(providerProfile());
    tx.authIdentity.findUnique.mockResolvedValue(null);
    tx.profile.findUnique
      .mockResolvedValueOnce({ userId: 'other-user' })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    tx.user.create.mockResolvedValue({ id: 'new-user' });

    await service.loginWithProfile('google', await service.profileFromCode('google', 'code'), {});

    const createdDisplayName =
      tx.user.create.mock.calls[0][0].data.profile.create.displayName;
    expect(createdDisplayName).not.toBe('Rohan');
    expect(createdDisplayName.startsWith('Rohan_')).toBe(true);
    expect(tx.profile.findUnique).toHaveBeenNthCalledWith(1, {
      where: { displayName: 'Rohan' },
      select: { userId: true },
    });
  });

  it('keeps a provider display name that differs from an existing name by case', async () => {
    const { service, tx, provider } = createService();
    provider.exchangeCode.mockResolvedValue('provider-token');
    provider.fetchProfile.mockResolvedValue(providerProfile({ displayName: 'rohan' }));
    tx.authIdentity.findUnique.mockResolvedValue(null);
    tx.profile.findUnique.mockImplementation(({ where }) =>
      Promise.resolve(where.displayName === 'Rohan' ? { userId: 'owner' } : null),
    );
    tx.user.create.mockResolvedValue({ id: 'new-user' });

    await service.loginWithProfile('google', await service.profileFromCode('google', 'code'), {});

    expect(tx.profile.findUnique).toHaveBeenNthCalledWith(1, {
      where: { displayName: 'rohan' },
      select: { userId: true },
    });
    expect(tx.user.create.mock.calls[0][0].data.profile.create.displayName).toBe(
      'rohan',
    );
  });
});
