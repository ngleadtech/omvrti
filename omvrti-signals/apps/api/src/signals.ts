/** The eight signals. Set `available` to true when a signal's connector is built. */
export const SIGNALS = [
  { id: "google_calendar", name: "Google Calendar", category: "Calendar", available: false, provider: "google" },
  { id: "outlook_calendar", name: "Outlook Calendar", category: "Calendar", available: false, provider: "microsoft" },
  { id: "outlook_email", name: "Outlook Email", category: "Email", available: false, provider: "microsoft" },
  { id: "apple_mail", name: "Apple Mail (iCloud)", category: "Email", available: false, provider: "apple" },
  { id: "slack", name: "Slack", category: "Messaging", available: false, provider: "slack" },
  { id: "teams", name: "Microsoft Teams", category: "Messaging", available: false, provider: "microsoft" },
  { id: "apple_siri", name: "Apple Siri voice notes", category: "Phone and voice", available: true },
  { id: "android_voice", name: "Android calls and voice notes", category: "Phone and voice", available: true },
] as const;

export type Signal = { id: string; name: string; category: string; available: boolean; provider?: string };
export const findSignal = (id: string): Signal | undefined => SIGNALS.find((s) => s.id === id);
