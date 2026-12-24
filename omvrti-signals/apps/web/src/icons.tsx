// Small line icons drawn for this app, and how each signal looks. Company logos are not used.
const PATHS = {
  calendar: "M4 6.5h16v13H4zM4 10.5h16M8.5 4v4M15.5 4v4M8 14.5h3",
  mail: "M3.5 6h17v12h-17zM4 6.5l8 6.5 8-6.5",
  chat: "M4 5h16v11H11l-4.500 3.5V16H4zM8 9h8M8 12h5",
  people: "M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6M3.500 19c0-3 2.500-5 5.500-5s5.500 2 5.500 5M16.500 11.500a2.500 2.500 0 1 0 0-5M16.500 14c2.500 0 4 1.800 4 4.500",
  mic: "M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3zM5.500 11a6.500 6.500 0 0 0 13 0M12 17.500V21",
  wave: "M4 10v4M8 6v12M12 3.500v17M16 7v10M20 10.500v3",
  phone: "M6 4h3.500l1.500 4.500-2.200 1.600a12 12 0 0 0 5.100 5.100l1.600-2.200L20 14.500V18a2 2 0 0 1-2.200 2C10.500 19.300 4.700 13.500 4 6.200A2 2 0 0 1 6 4z",
  spark: "M12 3l2 6.500L20.500 12 14 14.500 12 21l-2-6.500L3.500 12 10 9.500z",
};

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 22 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}

export type Tone = "calendar" | "email" | "messaging" | "voice";

/** In the order they appear on the signal map: four on the left, then four on the right. */
export const LOOKS: Record<string, { icon: IconName; tone: Tone; short: string }> = {
  google_calendar: { icon: "calendar", tone: "calendar", short: "Google" },
  outlook_calendar: { icon: "calendar", tone: "calendar", short: "Outlook" },
  outlook_email: { icon: "mail", tone: "email", short: "Outlook" },
  apple_mail: { icon: "mail", tone: "email", short: "iCloud" },
  slack: { icon: "chat", tone: "messaging", short: "Slack" },
  teams: { icon: "people", tone: "messaging", short: "Teams" },
  apple_siri: { icon: "wave", tone: "voice", short: "Siri" },
  android_voice: { icon: "phone", tone: "voice", short: "Android" },
};

export const lookOf = (signal: string) => LOOKS[signal] ?? { icon: "spark" as const, tone: "email" as const, short: signal };
