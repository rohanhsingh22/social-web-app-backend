export function applyPublicProfileDetails<T extends {
  bio: string | null;
  ageGroup: string | null;
  region: string | null;
  primaryLanguage: string | null;
  languages: string[];
}>(profile: T, settings: unknown): T {
  const visibility = settings && typeof settings === 'object'
    ? settings as Record<string, unknown>
    : {};

  return {
    ...profile,
    bio: visibility.bio !== false ? profile.bio : null,
    ageGroup: visibility.age === true ? profile.ageGroup : null,
    region: visibility.region !== false ? profile.region : null,
    primaryLanguage: visibility.primaryLanguage !== false ? profile.primaryLanguage : null,
    languages: visibility.languages !== false ? profile.languages : [],
  };
}
