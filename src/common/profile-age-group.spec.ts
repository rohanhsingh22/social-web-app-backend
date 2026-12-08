import { getAgeGroupBirthDateRange, getProfileAgeGroup } from './profile-age-group';

describe('age group roster ranges', () => {
  it.each(['2026-03-01', '2028-02-29', '2029-02-28'])('matches channel access around birthdays on %s', (date) => {
    const now = new Date(date);
    const ranges = ['13-17', '18-21', '22-25', '26-35', '36+'].map((group) => ({
      group,
      range: getAgeGroupBirthDateRange(group, now)!,
    }));
    for (let year = 1985; year <= 2018; year++) {
      for (const [month, day] of [[1, 28], [1, 29], [2, 1]]) {
        const dob = new Date(Date.UTC(year, month, day));
        const match = ranges.find(({ range }) => dob <= range.lte && (!range.gt || dob > range.gt));
        expect(match?.group ?? null).toBe(getProfileAgeGroup(dob, now));
      }
    }
  });
});
