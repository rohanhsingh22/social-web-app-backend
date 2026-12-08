import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import type { AuthService } from '@app/modules/auth/auth.service';
import { IntegrationController } from './integration.controller';
import type { IntegrationService } from './integration.service';
import type {
  BrowserOAuthFlow,
  OAuthStateService,
} from './oauth-state.service';
import type { ProviderRegistry } from './providers/provider.registry';

function setup(flow: BrowserOAuthFlow) {
  const auth = {
    requireBrowserSession: jest.fn().mockResolvedValue(null),
    findBrowserSession: jest.fn().mockResolvedValue(null),
    notifySessionRevocation: jest.fn().mockResolvedValue(undefined),
  };
  const integration = {
    profileFromCode: jest
      .fn()
      .mockResolvedValue({ providerUserId: 'google-sub' }),
    identityOwner: jest
      .fn()
      .mockResolvedValue({ userId: 'owner', id: 'confirmed' }),
    loginWithProfile: jest.fn().mockResolvedValue({
      user: { id: 'second' },
      refreshToken: 'new-session',
      refreshExpiresAt: new Date('2099-01-01'),
    }),
    linkedSignIns: jest.fn().mockResolvedValue([{ provider: 'google' }]),
    linkSignIn: jest.fn().mockResolvedValue(undefined),
    unlinkSignIn: jest.fn().mockResolvedValue(['removed-session']),
  };
  const state = {
    consumeBrowserFlow: jest
      .fn()
      .mockResolvedValue({ flow, verifier: 'pkce-verifier' }),
    createBrowserFlow: jest
      .fn()
      .mockResolvedValue({ state: 'new-state', challenge: 'challenge' }),
  };
  const registry = {
    getProvider: jest.fn((id: string) => ({
      id,
      getLoginUrl: jest.fn().mockResolvedValue('https://accounts.google.com/'),
      isConfigured: (): boolean => true,
    })),
  };
  const request = {
    header: jest.fn(),
    cookies: {
      refresh_token: 'primary',
      refresh_token_secondary: 'secondary',
      oauth_browser_proof: 'browser-proof',
    },
  } as unknown as Request;
  const response = {
    cookie: jest.fn(),
    clearCookie: jest.fn(),
    redirect: jest.fn(),
  } as unknown as Response;
  const config = new ConfigService({
    app: { frontendBaseUrl: 'https://app.example' },
  });
  const controller = new IntegrationController(
    integration as unknown as IntegrationService,
    registry as unknown as ProviderRegistry,
    state as unknown as OAuthStateService,
    config,
    auth as unknown as AuthService,
  );
  const callback = (provider = 'google') =>
    controller.handleCallback(provider, 'code', 'state', request, response);
  return { auth, integration, state, response, callback, controller, request, registry };
}

describe('account OAuth callbacks', () => {
  it('requires proof of the current HiRotoli account before opening the second Google chooser', async () => {
    const { auth, integration, state, callback } = setup({
      slot: 'secondary',
      purpose: 'confirm-link',
      userId: 'owner',
    });
    await callback();
    expect(auth.requireBrowserSession).toHaveBeenCalledWith(
      'secondary',
      'owner',
    );
    expect(integration.profileFromCode).toHaveBeenCalledWith(
      'google',
      'code',
      'pkce-verifier',
    );
    expect(state.createBrowserFlow).toHaveBeenCalledWith(
      'google',
      expect.any(String),
      {
        slot: 'secondary',
        purpose: 'link',
        userId: 'owner',
        identityId: 'confirmed',
      },
    );
    expect(integration.linkSignIn).not.toHaveBeenCalled();
  });

  it('links the confirmed account without replacing either browser session', async () => {
    const { integration, response, callback } = setup({
      slot: 'primary',
      purpose: 'link',
      userId: 'owner',
      identityId: 'confirmed',
    });
    await callback();
    expect(integration.linkSignIn).toHaveBeenCalledWith(
      'owner',
      'google',
      { providerUserId: 'google-sub' },
      'confirmed',
    );
    expect(response.cookie).not.toHaveBeenCalled();
    expect(response.redirect).toHaveBeenCalledWith(
      'https://app.example/settings?accountResult=linked&section=account',
    );
  });

  it('opens Facebook after confirming the existing Google sign-in', async () => {
    const { state, callback } = setup({ slot: 'primary', purpose: 'confirm-link', userId: 'owner', targetProvider: 'facebook' });
    await callback();
    expect(state.createBrowserFlow).toHaveBeenCalledWith('facebook', expect.any(String), {
      slot: 'primary', purpose: 'link', userId: 'owner', identityId: 'confirmed',
    });
  });

  it('links Facebook to the verified HiRotoli account without creating a new session', async () => {
    const { integration, response, callback } = setup({ slot: 'primary', purpose: 'link', userId: 'owner', identityId: 'google-identity' });
    integration.profileFromCode.mockResolvedValue({ providerUserId: 'facebook-sub' });
    await callback('facebook');
    expect(integration.linkSignIn).toHaveBeenCalledWith('owner', 'facebook', { providerUserId: 'facebook-sub' }, 'google-identity');
    expect(integration.loginWithProfile).not.toHaveBeenCalled();
    expect(response.cookie).not.toHaveBeenCalled();
  });

  it('reports missing Facebook configuration before starting Google verification', async () => {
    const { controller, registry, request, response, state } = setup({ slot: 'primary', purpose: 'confirm-link', userId: 'owner' });
    registry.getProvider.mockReturnValue({ id: 'facebook', getLoginUrl: jest.fn(), isConfigured: () => false });
    await expect(controller.startAccountOAuth({ id: 'owner', role: 'user', status: 'active' }, {
      purpose: 'confirm-link', provider: 'google', targetProvider: 'facebook',
    }, request, response)).rejects.toThrow('SIGN_IN_PROVIDER_NOT_CONFIGURED');
    expect(state.createBrowserFlow).not.toHaveBeenCalled();
  });

  it('rejects using a linked Google login as the second HiRotoli account', async () => {
    const { integration, response, callback } = setup({
      slot: 'primary',
      purpose: 'add',
      userId: 'owner',
      clientState: 'a'.repeat(32),
    });
    await callback();
    expect(integration.loginWithProfile).not.toHaveBeenCalled();
    expect(response.cookie).not.toHaveBeenCalled();
    expect(response.redirect).toHaveBeenCalledWith(
      expect.stringContaining('accountResult=SAME_HIROTOLI_ACCOUNT'),
    );
  });

  it('adds only to the other slot and retains the first refresh cookie', async () => {
    const { auth, integration, response, callback } = setup({
      slot: 'primary',
      purpose: 'add',
      userId: 'owner',
      clientState: 'a'.repeat(32),
    });
    integration.identityOwner.mockResolvedValue({ userId: 'second' });
    await callback();
    expect(auth.findBrowserSession).toHaveBeenCalledWith('secondary');
    expect(response.cookie).toHaveBeenCalledTimes(1);
    expect(response.cookie).toHaveBeenCalledWith(
      'refresh_token_secondary',
      'new-session',
      expect.objectContaining({ httpOnly: true }),
    );
    expect(response.redirect).toHaveBeenCalledWith(
      expect.stringContaining(
        `#slot=secondary&userId=second&clientState=${'a'.repeat(32)}`,
      ),
    );
  });

  it('does not overwrite a live account slot', async () => {
    const { auth, integration, response, callback } = setup({
      slot: 'primary',
      purpose: 'add',
      userId: 'owner',
      clientState: 'a'.repeat(32),
    });
    integration.identityOwner.mockResolvedValue({ userId: 'second' });
    auth.findBrowserSession.mockResolvedValue({
      user: { id: 'already-signed-in' },
    });
    await callback();
    expect(integration.loginWithProfile).not.toHaveBeenCalled();
    expect(response.cookie).not.toHaveBeenCalled();
    expect(response.redirect).toHaveBeenCalledWith(
      expect.stringContaining('accountResult=ACCOUNT_SLOT_OCCUPIED'),
    );
  });

  it('rejects a different account during ownership confirmation', async () => {
    const { integration, state, response, callback } = setup({
      slot: 'primary',
      purpose: 'confirm-link',
      userId: 'owner',
    });
    integration.identityOwner.mockResolvedValue({ userId: 'other' });
    await callback();
    expect(state.createBrowserFlow).not.toHaveBeenCalled();
    expect(response.redirect).toHaveBeenCalledWith(
      expect.stringContaining('accountResult=CONFIRM_EXISTING_SIGN_IN'),
    );
  });

  it('broadcasts revocation only for sessions of the removed sign-in', async () => {
    const { auth, integration, callback } = setup({
      slot: 'primary',
      purpose: 'unlink',
      userId: 'owner',
      identityId: 'removed',
    });
    await callback();
    expect(integration.unlinkSignIn).toHaveBeenCalledWith(
      'owner',
      'removed',
      'confirmed',
    );
    expect(auth.notifySessionRevocation).toHaveBeenCalledWith('owner', [
      'removed-session',
    ]);
  });
});
