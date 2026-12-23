// Google Calendar: incremental sync with Google's sync tokens.
import { captureItem } from "../core.js";
import { OAuthConnector, type Connection } from "./oauth.js";

const SCOPE = "https://www.googleapis.com/auth/calendar.events.readonly";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const EVENTS_URL = "https://www.googleapis.com/calendar/v3/calendars/primary/events";

type Event = {
  id: string;
  status?: string;
  summary?: string;
  location?: string;
  updated?: string;
  recurrence?: string[];
  start?: { date?: string; dateTime?: string };
};

export class GoogleCalendar extends OAuthConnector {
  readonly provider = "google";
  readonly label = "Google";
  readonly signals = ["google_calendar"];
  protected readonly authEndpoint = "https://accounts.google.com/o/oauth2/v2/auth";
  protected readonly tokenEndpoint = "https://oauth2.googleapis.com/token";

  protected authParams() {
    return { scope: SCOPE, access_type: "offline", prompt: "consent" };
  }

  protected granted(_signal: string, scope: string) {
    return scope.split(" ").includes(SCOPE);
  }

  protected async revokeToken(token: string) {
    await this.http(REVOKE_URL, {
      method: "POST",
      body: new URLSearchParams({ token }),
      signal: AbortSignal.timeout(10_000),
    });
  }

  protected async pull(connection: Connection, access: string) {
    let cursor = connection.sync_cursor;
    let pageToken: string | undefined;
    for (;;) {
      const params = new URLSearchParams({ maxResults: "250" });
      // Google does not allow timeMin together with a sync token.
      if (cursor) params.set("syncToken", cursor);
      else params.set("timeMin", new Date(Date.now() - 24 * 3600_000).toISOString());
      if (pageToken) params.set("pageToken", pageToken);

      const { ok, status, body } = await this.get(connection, `${EVENTS_URL}?${params}`, access);
      if (status === 410 && cursor) {
        cursor = null; // The sync token expired: start a full sync again.
        pageToken = undefined;
        continue;
      }
      if (!ok) throw new Error(body.error?.message ?? `Google returned ${status}`);

      for (const event of (body.items ?? []) as Event[]) await this.store(connection, event);
      pageToken = body.nextPageToken;
      if (!pageToken) return this.saveCursor(connection, body.nextSyncToken ?? null);
    }
  }

  private async store(connection: Connection, event: Event) {
    if (event.status === "cancelled") return this.markCancelled(connection, event.id);
    const repeats = Boolean(event.recurrence);
    await captureItem(
      this.db,
      connection.user_id,
      connection.signal,
      {
        sourceId: event.id,
        kind: "calendar_event",
        title: event.summary || "(No title)",
        snippet: [
          repeats ? "Repeating event" : "",
          event.start?.date ? `All day on ${event.start.date}` : "",
          event.location ?? "",
        ].filter(Boolean).join(" · "),
        startsAt: repeats ? undefined : event.start?.dateTime,
        occurredAt: event.updated,
      },
      { update: true },
    );
  }
}
