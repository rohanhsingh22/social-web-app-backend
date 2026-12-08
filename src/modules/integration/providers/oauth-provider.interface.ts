export const LINK_PROVIDERS = ['google', 'facebook'] as const;
export type LinkProvider = (typeof LINK_PROVIDERS)[number];

export type NormalizedProfile = {
  providerUserId: string;
  email?: string;
  emailVerified?: boolean;
  displayName: string;
  avatarUrl?: string;
};

export type ProviderInfo = {
  id: string;
  displayName: string;
};

export interface OAuthProvider {
  readonly id: string;
  readonly displayName: string;
  isConfigured?(): boolean;

  // redirectUri overrides the configured callback (e.g. separate admin flow).
  getLoginUrl(
    state: string,
    redirectUri?: string,
    codeChallenge?: string,
  ): Promise<string>;
  exchangeCode(
    code: string,
    redirectUri?: string,
    codeVerifier?: string,
  ): Promise<string>;
  fetchProfile(accessToken: string): Promise<NormalizedProfile>;
}
