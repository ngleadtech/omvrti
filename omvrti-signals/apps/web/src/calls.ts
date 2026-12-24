// The Android app's call log. Nothing is read until the person turns it on, on this phone.
import { Capacitor, registerPlugin } from "@capacitor/core";
import { api, CALLS_KEY } from "./api";

type Call = { number: string; name: string; type: number; startedAt: number; seconds: number };
const PhoneCalls = registerPlugin<{ recent(options: { since: number }): Promise<{ calls: Call[] }> }>("PhoneCalls");

export const canReadCalls = () => Capacitor.getPlatform() === "android";

export const callCapture = {
  on(): boolean {
    try {
      return localStorage.getItem(CALLS_KEY) === "on";
    } catch {
      return false;
    }
  },
  set(on: boolean) {
    try {
      if (on) localStorage.setItem(CALLS_KEY, "on");
      else localStorage.removeItem(CALLS_KEY);
    } catch {
      // Without storage the person turns it on again next time.
    }
  },
};

/** Sends the past day's calls; the server ignores ones it already has. Returns how many were new. */
export async function sendRecentCalls(): Promise<number> {
  const { calls } = await PhoneCalls.recent({ since: Date.now() - 24 * 3600_000 });
  if (!calls.length) return 0;
  return (await api<{ stored: number }>("/signals/android_voice/calls", { calls })).stored;
}
