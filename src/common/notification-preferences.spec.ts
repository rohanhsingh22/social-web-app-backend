import { notificationAllowed } from './notification-preferences';

describe('notificationAllowed', () => {
  it('uses local quiet hours across midnight and resumes at the end time', () => {
    const preferences = { quietStart: '22:00', quietEnd: '07:00', timeZone: 'Asia/Kolkata' };
    expect(notificationAllowed(preferences, 'homeInvites', undefined, new Date('2026-12-05T17:00:00Z'))).toBe(false);
    expect(notificationAllowed(preferences, 'directMessages', undefined, new Date('2026-12-06T01:30:00Z'))).toBe(true);
  });

  it('suppresses muted rooms and disabled categories independently', () => {
    const preferences = { connectionRequests: false, mutedChannelIds: ['room'] };
    expect(notificationAllowed(preferences, 'channelMentions', 'room')).toBe(false);
    expect(notificationAllowed(preferences, 'channelMentions', 'another-room')).toBe(true);
    expect(notificationAllowed(preferences, 'connectionRequests')).toBe(false);
  });
});
