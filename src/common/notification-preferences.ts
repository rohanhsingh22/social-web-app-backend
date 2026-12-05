import { Prisma } from '@prisma/client';

type Preference = 'directMessages' | 'connectionRequests' | 'homeInvites' | 'channelMentions';

export function notificationAllowed(
  preferences: Prisma.JsonValue | undefined,
  category: Preference,
  channelId?: string,
  now = new Date(),
): boolean {
  if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)) return true;
  if (preferences[category] === false) return false;
  if (channelId && Array.isArray(preferences.mutedChannelIds) &&
      preferences.mutedChannelIds.includes(channelId)) return false;

  const { quietStart, quietEnd, timeZone } = preferences;
  if (
    typeof quietStart !== 'string' || typeof quietEnd !== 'string' ||
    typeof timeZone !== 'string' || quietStart === quietEnd
  ) return true;
  try {
    const localTime = new Intl.DateTimeFormat('en-GB', {
      timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(now);
    const quiet = quietStart < quietEnd
      ? localTime >= quietStart && localTime < quietEnd
      : localTime >= quietStart || localTime < quietEnd;
    return !quiet;
  } catch {
    return true;
  }
}
