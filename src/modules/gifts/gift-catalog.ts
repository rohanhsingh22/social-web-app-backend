export const GIFT_CATALOG = [
  { key: "thanks", label: "Thanks", icon: "🙏", cost: 2, points: 2 },
  { key: "high_five", label: "High Five", icon: "🙌", cost: 3, points: 3 },
  { key: "star", label: "Star", icon: "⭐", cost: 5, points: 5 },
] as const;

export const GIFT_SOURCES = ["profile", "channel", "dm", "home"] as const;
export const WEEKLY_ACTIVITY = {
  key: "weekly_chat",
  requiredDays: 2,
  reward: 5,
} as const;
export const DAILY_GIFT_LIMIT = 5;
export const DAILY_RECIPIENT_LIMIT = 2;
