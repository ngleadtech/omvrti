/** The eight signals. Set `available` to true when a signal's connector is built. */
export const SIGNALS = [
  { id: "google_calendar", name: "Google Calendar", category: "Calendar", available: false },
  { id: "outlook_calendar", name: "Outlook Calendar", category: "Calendar", available: false },
  { id: "outlook_email", name: "Outlook Email", category: "Email", available: false },
  { id: "apple_mail", name: "Apple Mail (iCloud)", category: "Email", available: false },
  { id: "slack", name: "Slack", category: "Messaging", available: false },
  { id: "teams", name: "Microsoft Teams", category: "Messaging", available: false },
  { id: "apple_siri", name: "Apple Siri voice notes", category: "Phone and voice", available: true },
  { id: "android_voice", name: "Android voice notes", category: "Phone and voice", available: true },
] as const;

export const findSignal = (id: string) => SIGNALS.find((s) => s.id === id);
