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

  if (age < 13) return null;
  if (age < 18) return '13-17';
  if (age <= 21) return '18-21';
  if (age <= 25) return '22-25';
  if (age <= 35) return '26-35';
  return '36+';
}
