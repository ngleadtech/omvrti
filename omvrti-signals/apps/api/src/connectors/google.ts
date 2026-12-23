// Google Calendar: OAuth sign-in, then incremental sync with Google's sync tokens.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { AppError, audit, captureItem } from "../core.js";
import type { Db } from "../db.js";
import { decrypt, encrypt } from "../security.js";

const SIGNAL = "google_calendar";
const SCOPE = "https://www.googleapis.com/auth/calendar.events.readonly";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const EVENTS_URL = "https://www.googleapis.com/calendar/v3/calendars/primary/events";

export interface GoogleConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** 32 bytes; encrypts stored tokens and signs the OAuth state. */
  key: Buffer;
}

type Connection = { id: string; user_id: string; encrypted_token: string; sync_cursor: string | null };

type Event = {
  id: string;
  status?: string;
  summary?: string;
  location?: string;
  updated?: string;
  recurrence?: string[];
  start?: { date?: string; dateTime?: string };
};

export class GoogleCalendar {
  private accessTokens = new Map<string, { value: string; expires: number; from: string }>();
  private running = new Set<string>();

  constructor(
    private db: Db,
    private config: GoogleConfig,
    private http: typeof fetch = fetch,
  ) {}

  authUrl(userId: string) {
    const payload = Buffer.from(
      JSON.stringify({ u: userId, exp: Date.now() + 10 * 60_000, n: randomBytes(8).toString("hex") }),
    ).toString("base64url");
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      response_type: "code",
      scope: SCOPE,
      access_type: "offline",
      prompt: "consent",
      state: `${payload}.${this.sign(payload)}`,
    });
    return `${AUTH_URL}?${params}`;
  }

  /**
   * Called by the signed-in app after Google redirects back. The state must belong to the
   * same user, so nobody can attach someone else's calendar to their own account.
   */
  async complete(userId: string, code: string, state: string) {
    this.checkState(userId, state);
    const { status, body } = await this.token({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.config.redirectUri,
    });
    if (status !== 200 || !body.refresh_token) {
      throw new AppError(400, "Google sign-in did not complete. Please try connecting again.");
    }
    if (!String(body.scope).split(" ").includes(SCOPE)) {
      throw new AppError(400, "Calendar access was not granted. Connect again and allow it.");
    }

    const [{ id }] = await this.db.query<{ id: string }>(
      `insert into connections (user_id, signal, status, encrypted_token)
       values ($1, $2, 'connected', $3)
       on conflict (user_id, signal) do update
       set status = 'connected', encrypted_token = $3, sync_cursor = null, updated_at = now()
       returning id`,
      [userId, SIGNAL, encrypt(body.refresh_token, this.config.key, userId)],
    );
    await audit(this.db, userId, `connect:${SIGNAL}`);

    try {
      await this.sync(id);
      return { status: "connected", warning: null };
    } catch (error) {
      return { status: "connected", warning: `Connected, but the first sync failed: ${(error as Error).message}` };
    }
  }

  /** Stores new, changed and cancelled events for one connection. */
  async sync(connectionId: string) {
    if (this.running.has(connectionId)) return;
    this.running.add(connectionId);
    try {
      const [connection] = await this.db.query<Connection>(
        `select id, user_id, encrypted_token, sync_cursor from connections
         where id = $1 and signal = $2 and status = 'connected'`,
        [connectionId, SIGNAL],
      );
      if (!connection) return;
      const access = await this.accessToken(connection);
      if (!access) return;

      let cursor = connection.sync_cursor;
      let pageToken: string | undefined;
      for (;;) {
        const params = new URLSearchParams({ maxResults: "250" });
        // Google does not allow timeMin together with a sync token.
        if (cursor) params.set("syncToken", cursor);
        else params.set("timeMin", new Date(Date.now() - 24 * 3600_000).toISOString());
        if (pageToken) params.set("pageToken", pageToken);

        const res = await this.http(`${EVENTS_URL}?${params}`, {
          headers: { authorization: `Bearer ${access}` },
          signal: AbortSignal.timeout(15_000),
        });
        if (res.status === 410 && cursor) {
          cursor = null; // The sync token expired: start a full sync again.
          pageToken = undefined;
          continue;
        }
        const data: any = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (res.status === 401) this.accessTokens.delete(connection.id);
          throw new Error(data.error?.message ?? `Google returned ${res.status}`);
        }

        for (const event of (data.items ?? []) as Event[]) await this.store(connection, event);
        pageToken = data.nextPageToken;
        if (!pageToken) {
          await this.db.query(
            `update connections set sync_cursor = $2, updated_at = now()
             where id = $1 and encrypted_token = $3`,
            [connection.id, data.nextSyncToken ?? null, connection.encrypted_token],
          );
          return;
        }
      }
    } finally {
      this.running.delete(connectionId);
    }
  }

  /** Polling stands in for Google's push channels, which need a public HTTPS address. */
  async syncAll(onError: (error: unknown) => void) {
    const rows = await this.db.query<{ id: string }>(
      "select id from connections where signal = $1 and status = 'connected'",
      [SIGNAL],
    );
    for (const { id } of rows) await this.sync(id).catch(onError);
  }

  /** Withdraws the app's access at Google. Call before the stored token is erased. */
  async revoke(userId: string) {
    const [row] = await this.db.query<{ id: string; encrypted_token: string | null }>(
      "select id, encrypted_token from connections where user_id = $1 and signal = $2",
      [userId, SIGNAL],
    );
    if (!row?.encrypted_token) return;
    this.accessTokens.delete(row.id);
    try {
      await this.http(REVOKE_URL, {
        method: "POST",
        body: new URLSearchParams({ token: decrypt(row.encrypted_token, this.config.key, userId) }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      // Disconnect must still succeed; the user can also remove access in their Google account.
    }
  }

  private async store(connection: Connection, event: Event) {
    if (event.status === "cancelled") {
      await this.db.query(
        `update items set title = 'Cancelled: ' || title, occurred_at = $3
         where connection_id = $1 and source_id = $2 and title not like 'Cancelled: %'`,
        [connection.id, event.id, new Date()],
      );
      return;
    }
    const repeats = Boolean(event.recurrence);
    await captureItem(
      this.db,
      connection.user_id,
      SIGNAL,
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

  private async accessToken(connection: Connection): Promise<string | null> {
    const cached = this.accessTokens.get(connection.id);
    if (cached && cached.from === connection.encrypted_token && cached.expires > Date.now()) {
      return cached.value;
    }
    const { status, body } = await this.token({
      grant_type: "refresh_token",
      refresh_token: decrypt(connection.encrypted_token, this.config.key, connection.user_id),
    });
    if (body.error === "invalid_grant") {
      // Revoked, or expired (test apps expire after 7 days).
      await this.db.query(
        `update connections set status = 'needs_reconnect', encrypted_token = null
         where id = $1 and encrypted_token = $2`,
        [connection.id, connection.encrypted_token],
      );
      return null;
    }
    if (status !== 200) throw new Error(`Google token request failed (${body.error ?? status})`);
    this.accessTokens.set(connection.id, {
      value: body.access_token,
      expires: Date.now() + (body.expires_in - 60) * 1000,
      from: connection.encrypted_token,
    });
    return body.access_token;
  }

  private async token(fields: Record<string, string>) {
    const res = await this.http(TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        ...fields,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
  }

  private sign(payload: string) {
    return createHmac("sha256", this.config.key).update(payload).digest("base64url");
  }

  private checkState(userId: string, state: string) {
    const [payload = "", signature = ""] = state.split(".");
    const expected = Buffer.from(this.sign(payload));
    const actual = Buffer.from(signature);
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) {
      const { u, exp } = JSON.parse(Buffer.from(payload, "base64url").toString());
      if (u === userId && exp > Date.now()) return;
    }
    throw new AppError(400, "This Google sign-in link is not valid for your account. Try connecting again.");
  }
}
