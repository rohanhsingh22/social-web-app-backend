const ageGroups = [
  { name: '13-17', min: 13 },
  { name: '18-21', min: 18 },
  { name: '22-25', min: 22 },
  { name: '26-35', min: 26 },
  { name: '36+', min: 36 },
] as const;

export function getProfileAgeGroup(dateOfBirth: Date, now = new Date()): string | null {
  if (Number.isNaN(dateOfBirth.getTime())) return null;

  let age = now.getUTCFullYear() - dateOfBirth.getUTCFullYear();
  const monthDifference = now.getUTCMonth() - dateOfBirth.getUTCMonth();
  if (
    monthDifference < 0 ||
    (monthDifference === 0 && now.getUTCDate() < dateOfBirth.getUTCDate())
  ) {
    age -= 1;
  }

  for (let index = ageGroups.length - 1; index >= 0; index--) {
    if (age >= ageGroups[index].min) return ageGroups[index].name;
  }
  return null;
}

export function getAgeGroupBirthDateRange(group: string, now: Date) {
  const index = ageGroups.findIndex(({ name }) => name === group);
  if (index < 0) return null;
  const cutoff = (age: number) => {
    const year = now.getUTCFullYear() - age;
    const month = now.getUTCMonth();
    const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    return new Date(Date.UTC(year, month, Math.min(now.getUTCDate(), lastDay)));
  };
  const olderGroup = ageGroups[index + 1];
  return { lte: cutoff(ageGroups[index].min), ...(olderGroup && { gt: cutoff(olderGroup.min) }) };
}
