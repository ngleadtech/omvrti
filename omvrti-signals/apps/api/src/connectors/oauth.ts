// What every OAuth connector shares: sign-in, token storage and refresh, and polling.
// A provider only says where its endpoints are and how to pull changes.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { AppError, audit } from "../core.js";
import type { Db } from "../db.js";
import { decrypt, encrypt } from "../security.js";

export interface OAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** 32 bytes; encrypts stored tokens and signs the OAuth state. */
  key: Buffer;
}

export type Connection = {
  id: string;
  user_id: string;
  signal: string;
  encrypted_token: string;
  sync_cursor: string | null;
  expires_at: string | Date | null;
  subscription_id?: string | null;
  push_expires_at?: string | Date | null;
};

/** Reads the sign-in state without checking it, to route the callback; `complete` does the real check. */
function peek(state: string): { s?: string; app?: boolean } {
  try {
    return JSON.parse(Buffer.from(state.split(".")[0], "base64url").toString()) ?? {};
  } catch {
    return {};
  }
}

export const signalInState = (state = "") => peek(state).s ?? "";

/** Whether a sign-in was started in the phone app, which decides where the browser returns. */
export function startedInApp(state = ""): boolean {
  return peek(state).app === true;
}

/** A push subscription is renewed when less than this is left. */
const RENEW_BEFORE = 24 * 3600_000;

export abstract class OAuthConnector {
  /** Used in the callback address: /api/oauth/<provider>/callback */
  abstract readonly provider: "google" | "microsoft" | "slack";
  abstract readonly label: string;
  abstract readonly signals: readonly string[];
  protected abstract readonly authEndpoint: string;
  protected abstract readonly tokenEndpoint: string;

  private accessTokens = new Map<string, { value: string; expires: number; from: string }>();
  private running = new Set<string>();
  /** Connections a push arrived for while they were being read. */
  private again = new Set<string>();
  private reading = new Set<Promise<unknown>>();
  private watchAfter = new Map<string, number>();
  /** Public HTTPS address the provider announces changes to. Without one, it is only polled. */
  pushUrl?: string;
  reportError: (error: unknown) => void = console.error;

  constructor(
    protected db: Db,
    protected config: OAuthConfig,
    protected http: typeof fetch = fetch,
  ) {}

  /** Provider-specific sign-in parameters, including the scope for this signal. */
  protected abstract authParams(signal: string): Record<string, string>;
  /** Whether the user actually allowed what this signal needs. */
  protected abstract granted(signal: string, scope: string): boolean;
  /** Fetches and stores everything that changed since the saved cursor. */
  protected abstract pull(connection: Connection, accessToken: string): Promise<void>;

  protected tokenParams(_signal: string): Record<string, string> {
    return {};
  }

  /** Starts or renews the push subscription. Providers that announce changes this way define both. */
  protected watch?(connection: Connection, accessToken: string): Promise<{ id: string; expires: Date }>;
  protected unwatch?(id: string, accessToken: string): Promise<void>;

  /** Given to the provider with a subscription and sent back with each push, to show it is ours. */
  protected ticket(connectionId: string) {
    return `${connectionId}.${this.sign(`push:${this.provider}:${connectionId}`)}`;
  }

  /** The connection a push is about, or undefined if it does not come from our subscription. */
  protected connectionIn(ticket: unknown): string | undefined {
    if (typeof ticket !== "string" || !ticket.includes(".")) return;
    const id = ticket.slice(0, ticket.indexOf("."));
    const expected = Buffer.from(this.ticket(id));
    const actual = Buffer.from(ticket);
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) return id;
  }

  /** Reads a connection because the provider said it changed. Returns at once. */
  protected readSoon(connectionId: string, first?: () => Promise<unknown>) {
    const job = (async () => {
      await first?.();
      // A read already going may have missed this change, so it is followed by another.
      if (this.running.has(connectionId)) this.again.add(connectionId);
      else await this.sync(connectionId);
    })()
      .catch(this.reportError)
      .finally(() => this.reading.delete(job));
    this.reading.add(job);
  }

  /** Resolves when reads started by pushes are done. */
  async pushSettled() {
    while (this.reading.size) await Promise.all(this.reading);
  }

  /** A failed subscription must not stop the reading: polling carries on and it is tried again later. */
  private async keepWatching(connection: Connection, access: string) {
    const current = connection.push_expires_at ? new Date(connection.push_expires_at).getTime() : 0;
    if (current - Date.now() > RENEW_BEFORE || (this.watchAfter.get(connection.id) ?? 0) > Date.now()) return;
    try {
      const { id, expires } = await this.watch!(connection, access);
      await this.db.query(
        "update connections set subscription_id = $2, push_expires_at = $3 where id = $1 and encrypted_token = $4",
        [connection.id, id, expires, connection.encrypted_token],
      );
    } catch (error) {
      this.watchAfter.set(connection.id, Date.now() + 10 * 60_000);
      this.reportError(new Error(`${this.label} push was not set up, so changes are polled: ${(error as Error).message}`));
    }
  }

  /** Withdraws access at the provider, where it offers a way to. */
  protected async revokeToken(_refreshToken: string): Promise<void> {}

  authUrl(userId: string, signal: string, app = false) {
    const payload = Buffer.from(
      JSON.stringify({ u: userId, s: signal, app, exp: Date.now() + 10 * 60_000, n: randomBytes(8).toString("hex") }),
    ).toString("base64url");
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      response_type: "code",
      ...this.authParams(signal),
      state: `${payload}.${this.sign(payload)}`,
    });
    return `${this.authEndpoint}?${params}`;
  }

  /**
   * Called by the signed-in app after the provider redirects back. The state must belong to
   * the same user, so nobody can attach someone else's data to their own account.
   */
  async complete(userId: string, code: string, state: string) {
    const signal = this.checkState(userId, state);
    const result = await this.exchange(signal, code);
    if ("error" in result) {
      throw new AppError(400, `${this.label} sign-in did not complete: ${result.error}`);
    }
    if (!this.granted(signal, result.scope)) {
      throw new AppError(400, "The access this signal needs was not granted. Connect again and allow it.");
    }

    const [{ id }] = await this.db.query<{ id: string }>(
      `insert into connections (user_id, signal, status, encrypted_token)
       values ($1, $2, 'connected', $3)
       on conflict (user_id, signal) do update
       set status = 'connected', encrypted_token = $3, sync_cursor = null, subscription_id = null,
         expires_at = null, push_expires_at = null, updated_at = now()
       returning id`,
      [userId, signal, encrypt(result.secret, this.config.key, userId)],
    );
    await audit(this.db, userId, `connect:${signal}`);

    this.watchAfter.delete(id);
    try {
      await this.sync(id);
      return { status: "connected", warning: null };
    } catch (error) {
      return { status: "connected", warning: `Connected, but the first sync failed: ${(error as Error).message}` };
    }
  }

  /** Trades the sign-in code for the long-lived secret that gets stored. */
  protected async exchange(signal: string, code: string): Promise<{ secret: string; scope: string } | { error: string }> {
    const { status, body } = await this.token({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.config.redirectUri,
      ...this.tokenParams(signal),
    });
    if (status !== 200 || !body.refresh_token) {
      // The provider's first line names the cause (wrong secret, wrong redirect address, and so on).
      const error = String(body.error_description ?? body.error ?? "no refresh token returned")
        .split(/\r?\n/)[0]
        .slice(0, 250);
      return { error };
    }
    return { secret: body.refresh_token, scope: String(body.scope) };
  }

  protected async needsReconnect(connection: Connection) {
    await this.db.query(
      `update connections set status = 'needs_reconnect', encrypted_token = null
       where id = $1 and encrypted_token = $2`,
      [connection.id, connection.encrypted_token],
    );
  }

  async sync(connectionId: string) {
    if (this.running.has(connectionId)) return;
    this.running.add(connectionId);
    try {
      const [connection] = await this.db.query<Connection>(
        `select id, user_id, signal, encrypted_token, sync_cursor, expires_at, subscription_id, push_expires_at
         from connections where id = $1 and status = 'connected'`,
        [connectionId],
      );
      if (!connection || !this.signals.includes(connection.signal)) return;
      const access = await this.accessToken(connection);
      if (!access) return;
      // Subscribed before reading, so nothing falls between the two.
      if (this.pushUrl && this.watch) await this.keepWatching(connection, access);
      await this.pull(connection, access);
    } finally {
      this.running.delete(connectionId);
    }
    if (this.again.delete(connectionId)) await this.sync(connectionId);
  }

  /** Runs on a timer. Connectors that must not poll (Teams) do nothing until something is due. */
  async syncAll(onError: (error: unknown) => void) {
    for (const signal of this.signals) {
      const rows = await this.db.query<{ id: string }>(
        "select id from connections where signal = $1 and status = 'connected'",
        [signal],
      );
      for (const { id } of rows) await this.sync(id).catch(onError);
    }
  }

  /** Call before the stored token is erased. */
  async revoke(userId: string, signal: string) {
    const [row] = await this.db.query<Connection>(
      `select id, user_id, signal, encrypted_token, sync_cursor, expires_at, subscription_id from connections
       where user_id = $1 and signal = $2`,
      [userId, signal],
    );
    if (!row?.encrypted_token) return;
    if (this.unwatch && row.subscription_id) {
      try {
        const access = await this.accessToken(row);
        if (access) await this.unwatch(row.subscription_id, access);
      } catch {
        // The subscription runs out by itself within days.
      }
    }
    this.accessTokens.delete(row.id);
    try {
      await this.revokeToken(decrypt(row.encrypted_token, this.config.key, userId));
    } catch {
      // Disconnect must still succeed; the user can also remove access at the provider.
    }
  }

  /** Saves where to resume. Does nothing if the user disconnected or reconnected meanwhile. */
  protected async saveCursor(connection: Connection, cursor: string | null) {
    await this.db.query(
      `update connections set sync_cursor = $2, updated_at = now()
       where id = $1 and encrypted_token = $3`,
      [connection.id, cursor, connection.encrypted_token],
    );
  }

  protected async markCancelled(connection: Connection, sourceId: string) {
    await this.db.query(
      `update items set title = 'Cancelled: ' || title, occurred_at = $3
       where connection_id = $1 and source_id = $2 and title not like 'Cancelled: %'`,
      [connection.id, sourceId, new Date()],
    );
  }

  /** A change sent to the provider with the access token. */
  protected async request(method: "POST" | "PATCH" | "DELETE", url: string, accessToken: string, body?: object) {
    const res = await this.http(url, {
      method,
      headers: { authorization: `Bearer ${accessToken}`, ...(body && { "content-type": "application/json" }) },
      body: body && JSON.stringify(body),
      // Subscribing waits while the provider checks our webhook.
      signal: AbortSignal.timeout(30_000),
    });
    return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as any };
  }

  /** A GET with the access token. `status` is returned so providers can handle expired cursors. */
  protected async get(connection: Connection, url: string, accessToken: string, headers: Record<string, string> = {}) {
    const res = await this.http(url, {
      headers: { authorization: `Bearer ${accessToken}`, ...headers },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401) this.accessTokens.delete(connection.id);
    return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as any };
  }

  protected async accessToken(connection: Connection): Promise<string | null> {
    const cached = this.accessTokens.get(connection.id);
    if (cached && cached.from === connection.encrypted_token && cached.expires > Date.now()) {
      return cached.value;
    }
    const { status, body } = await this.token({
      grant_type: "refresh_token",
      refresh_token: decrypt(connection.encrypted_token, this.config.key, connection.user_id),
      ...this.tokenParams(connection.signal),
    });
    if (body.error === "invalid_grant") {
      // Revoked or expired.
      await this.needsReconnect(connection);
      return null;
    }
    if (status !== 200) throw new Error(`${this.label} token request failed (${body.error ?? status})`);

    // Some providers (Microsoft) replace the refresh token each time; keep the newest.
    if (body.refresh_token) {
      const replacement = encrypt(body.refresh_token, this.config.key, connection.user_id);
      await this.db.query("update connections set encrypted_token = $3 where id = $1 and encrypted_token = $2", [
        connection.id,
        connection.encrypted_token,
        replacement,
      ]);
      connection.encrypted_token = replacement;
    }
    this.accessTokens.set(connection.id, {
      value: body.access_token,
      expires: Date.now() + (body.expires_in - 60) * 1000,
      from: connection.encrypted_token,
    });
    return body.access_token;
  }

  protected async token(fields: Record<string, string>) {
    const res = await this.http(this.tokenEndpoint, {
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

  private checkState(userId: string, state: string): string {
    const [payload = "", signature = ""] = state.split(".");
    const expected = Buffer.from(this.sign(payload));
    const actual = Buffer.from(signature);
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) {
      const { u, s, exp } = JSON.parse(Buffer.from(payload, "base64url").toString());
      if (u === userId && exp > Date.now() && this.signals.includes(s)) return s;
    }
    throw new AppError(400, `This ${this.label} sign-in link is not valid for your account. Try connecting again.`);
  }
}
