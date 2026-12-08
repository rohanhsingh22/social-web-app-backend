import { createHash } from 'node:crypto';
import { ChannelType, ChannelVisibility, type Channel, type Prisma } from '@prisma/client';
import { getProfileAgeGroup } from '@app/common/profile-age-group';

export const CITY_CHANNEL_PREFIX = 'city-';
export const AGE_CHANNEL_PREFIX = 'age-group-';
export const cityLocationSelect = { country: true, state: true, city: true } as const;
export const membershipProfileSelect = { ...cityLocationSelect, dob: true } as const;
export type MembershipProfile = Prisma.ProfileGetPayload<{ select: typeof membershipProfileSelect }>;

export function membershipChannelType(slug: string) {
  if (slug.startsWith(CITY_CHANNEL_PREFIX)) return ChannelType.region;
  if (slug.startsWith(AGE_CHANNEL_PREFIX)) return ChannelType.age;
  return undefined;
}

export function isMembershipRoom(channel: Pick<Channel, 'type' | 'visibility' | 'slug'>) {
  return channel.visibility === ChannelVisibility.private &&
    channel.type === membershipChannelType(channel.slug);
}

export function isAgeRoom(channel: Pick<Channel, 'type' | 'visibility' | 'slug'>) {
  return channel.type === ChannelType.age && isMembershipRoom(channel);
}

export function cityChannelSlug(location: { country: string | null; state: string | null; city: string | null }) {
  if (!location.country?.trim() || !location.city?.trim()) return null;
  const locationKey = [location.country, location.state, location.city].map(
    (part) => (part ?? '').normalize('NFKC').trim().toLowerCase(),
  );
  return CITY_CHANNEL_PREFIX + createHash('sha256').update(JSON.stringify(locationKey)).digest('hex');
}

export function ageChannelSlug(group: string) {
  return AGE_CHANNEL_PREFIX + (group === '36+' ? '36-plus' : group);
}

export function matchesMembershipRoom(profile: MembershipProfile, slug: string, now: Date) {
  if (slug.startsWith(CITY_CHANNEL_PREFIX)) return cityChannelSlug(profile) === slug;
  const group = profile.dob && getProfileAgeGroup(profile.dob, now);
  return Boolean(group && ageChannelSlug(group) === slug);
}
