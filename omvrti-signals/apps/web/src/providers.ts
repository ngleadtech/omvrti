const PROVIDERS = ["google", "microsoft", "slack"];

/** Whether a value from the sign-in return link names a provider the app knows. */
export const isProvider = (value: string | null) => value !== null && PROVIDERS.includes(value);
