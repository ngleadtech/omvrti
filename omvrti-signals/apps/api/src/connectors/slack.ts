// Slack messages, read with the user's own token from an app installed in their workspace.
// With a signing secret, Slack pushes each message as it is sent (Events API) and the
// full read of every conversation is only a backup. Without one, conversations are polled.
import { createHmac, timingSafeEqual } from "node:crypto";
import { captureItem, longText } from "../core.js";
import type { Db } from "../db.js";
import { decrypt } from "../security.js";
import { OAuthConnector, type Connection, type OAuthConfig } from "./oauth.js";

const API = "https://slack.com/api";
const SCOPES = [
  "channels:history", "groups:history", "im:history", "mpim:history",
  "channels:read", "groups:read", "im:read", "mpim:read", "users:read",
];
/** Errors that mean the token no longer works. */
const DEAD_TOKEN = ["invalid_auth", "token_revoked", "token_expired", "account_inactive"];
/** How often everything is still read when Slack is pushing, to catch anything missed. */
const BACKUP_EVERY = 5 * 60_000;
const MAX_PENDING = 1000;
/** Joins, topic changes, edits and similar notices are not messages. */
const isMessage = ({ subtype }: { subtype?: string }) =>
  !subtype || ["file_share", "thread_broadcast", "bot_message"].includes(subtype);

type Conversation = { id: string; name?: string; is_im?: boolean; user?: string };
type Message = {
  ts: string; user?: string; username?: string; text?: string; subtype?: string; thread_ts?: string;
};
/** Newest message seen in each conversation; `start` covers conversations not seen yet. */
type Cursor = {
  start: string;
  seen: Record<string, string>;
  // Kept for push: who this is in Slack, their conversations, and the last full read.
  team?: string;
  user?: string;
  channels?: Record<string, Omit<Conversation, "id">>;
  readAt?: number;
};
/** What Slack posts to the server, as far as it is used here. */
export type SlackPayload = {
  type?: string;
  challenge?: string;
  team_id?: string;
  /** Names one of the people the event is visible to, not all of them. */
  authorizations?: { user_id?: string }[];
  event?: Message & { type?: string; channel?: string };
};
type Pushed = Message & { channel: string };

export class SlackMessages extends OAuthConnector {
  readonly provider = "slack";
  readonly label = "Slack";
  readonly signals = ["slack"];
  protected readonly authEndpoint = "https://slack.com/oauth/v2/authorize";
  protected readonly tokenEndpoint = `${API}/oauth.v2.access`;

  private names = new Map<string, string>();
  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;

  constructor(
    db: Db,
    config: OAuthConfig,
    http: typeof fetch = fetch,
    private signingSecret?: string,
    private onError: (error: unknown) => void = console.error,
  ) {
    super(db, config, http);
  }

  /** Whether Slack can push messages to this server. */
  get push() {
    return Boolean(this.signingSecret);
  }

  /** Slack signs every request; anything unsigned or older than five minutes is refused. */
  signed(body: string, timestamp: unknown, signature: unknown): boolean {
    if (!this.signingSecret || typeof timestamp !== "string" || typeof signature !== "string") return false;
    if (!(Math.abs(Date.now() / 1000 - Number(timestamp)) <= 300)) return false;
    const digest = createHmac("sha256", this.signingSecret).update(`v0:${timestamp}:${body}`).digest("hex");
    const expected = Buffer.from(`v0=${digest}`);
    const actual = Buffer.from(signature);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  /**
   * Takes one event from the webhook. It is queued so Slack gets its reply within its three
   * seconds; if the server stops first, the backup read picks the message up.
   */
  notify({ team_id, authorizations, event }: SlackPayload) {
    if (event?.type !== "message" || typeof team_id !== "string" || !isMessage(event)) return;
    if (typeof event.channel !== "string" || typeof event.ts !== "string") return;
    // Thread replies are left out, as they are when conversations are read.
    if (event.thread_ts && event.thread_ts !== event.ts && event.subtype !== "thread_broadcast") return;
    if (this.pending >= MAX_PENDING) return;
    this.pending++;
    const named = (authorizations ?? []).map((a) => a.user_id);
    this.queue = this.queue
      .then(() => this.deliver(team_id, named, event as Pushed))
      .catch(this.onError)
      .finally(() => this.pending--);
  }

  /** Resolves when queued events are done. */
  settled() {
    return this.queue;
  }

  private async deliver(team: string, named: (string | undefined)[], event: Pushed) {
    const connections = await this.db.query<Connection>(
      `select id, user_id, signal, encrypted_token, sync_cursor, expires_at from connections
       where signal = 'slack' and status = 'connected'`,
    );
    for (const connection of connections) {
      const cursor: Partial<Cursor> = JSON.parse(connection.sync_cursor ?? "{}");
      if (cursor.team !== team) continue;
      const theirs = cursor.user !== undefined && named.includes(cursor.user);
      // An event naming someone else only matters if this person is in that conversation.
      if (!theirs && !cursor.channels?.[event.channel]) continue;
      // One person's failure must not stop the others.
      await this.deliverTo(connection, cursor, event, theirs).catch(this.onError);
    }
  }

  private async deliverTo(connection: Connection, cursor: Partial<Cursor>, event: Pushed, theirs: boolean) {
    const token = await this.accessToken(connection);
    let message: Message = event;
    if (!theirs) {
      // Read with this person's own token, so Slack decides what they may see.
      const found = await this.pages<Message>(connection, token, "conversations.history", "messages", {
        channel: event.channel, latest: event.ts, oldest: event.ts, inclusive: "true", limit: "1",
      });
      if (!found?.[0]) return;
      message = found[0];
    }
    let conversation = cursor.channels?.[event.channel];
    if (!conversation) {
      const query = new URLSearchParams({ channel: event.channel });
      const { body } = await this.get(connection, `${API}/conversations.info?${query}`, token);
      if (!body.ok) throw new Error(`Slack conversations.info failed (${body.error})`);
      conversation = body.channel;
    }
    await this.store(connection, token, { ...conversation, id: event.channel }, message);
  }

  protected authParams() {
    return { user_scope: SCOPES.join(",") };
  }

  protected granted(_signal: string, scope: string) {
    const allowed = scope.split(",");
    return SCOPES.every((s) => allowed.includes(s));
  }

  /** Slack returns a long-lived user token instead of a refresh token. */
  protected async exchange(_signal: string, code: string) {
    const { body } = await this.token({ code, redirect_uri: this.config.redirectUri });
    const user = body.authed_user;
    if (!body.ok || !user?.access_token) {
      return { error: String(body.error ?? "no user token returned") };
    }
    return { secret: String(user.access_token), scope: String(user.scope) };
  }

  protected async accessToken(connection: Connection): Promise<string> {
    return decrypt(connection.encrypted_token, this.config.key, connection.user_id);
  }

  protected async revokeToken(token: string) {
    await this.http(`${API}/auth.revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
  }

  protected async pull(connection: Connection, token: string) {
    const cursor: Cursor = connection.sync_cursor
      ? JSON.parse(connection.sync_cursor)
      : { start: String(Date.now() / 1000 - 24 * 3600), seen: {} };
    // With push on, messages arrive as they are sent; this full read is only the backup.
    if (this.push && cursor.team && Date.now() - (cursor.readAt ?? 0) < BACKUP_EVERY) return;
    if (this.push && !cursor.team) {
      const { body } = await this.get(connection, `${API}/auth.test`, token);
      if (DEAD_TOKEN.includes(body.error)) return this.needsReconnect(connection);
      if (!body.ok) throw new Error(`Slack auth.test failed (${body.error})`);
      cursor.team = body.team_id;
      cursor.user = body.user_id;
    }

    const conversations = await this.pages<Conversation>(connection, token, "users.conversations", "channels", {
      types: "public_channel,private_channel,mpim,im",
      exclude_archived: "true",
      limit: "200",
    });
    if (!conversations) return;
    if (this.push) {
      cursor.channels = Object.fromEntries(
        conversations.map(({ id, name, is_im, user }) => [id, { name, is_im, user }]),
      );
    }

    for (const conversation of conversations) {
      const messages = await this.pages<Message>(connection, token, "conversations.history", "messages", {
        channel: conversation.id,
        oldest: cursor.seen[conversation.id] ?? cursor.start,
        limit: "100",
      });
      if (!messages) return;
      if (!messages.length) continue;

      for (const message of messages) await this.store(connection, token, conversation, message);
      cursor.seen[conversation.id] = messages.reduce((a, m) => (Number(m.ts) > Number(a) ? m.ts : a), "0");
      // Saved per conversation, so a rate limit or failure resumes where it stopped.
      await this.saveCursor(connection, JSON.stringify(cursor));
    }
    cursor.readAt = Date.now();
    await this.saveCursor(connection, JSON.stringify(cursor));
  }

  private async store(connection: Connection, token: string, conversation: Conversation, message: Message) {
    if (!isMessage(message)) return;
    const where = conversation.is_im
      ? `Direct message with ${await this.userName(connection, token, conversation.user)}`
      : `#${conversation.name}`;
    const author = message.username ?? (await this.userName(connection, token, message.user));
    let text = message.text || "(Attachment)";
    for (const [mention, id] of text.matchAll(/<@(\w+)>/g)) {
      text = text.replace(mention, `@${await this.userName(connection, token, id)}`);
    }
    await captureItem(this.db, connection.user_id, connection.signal, {
      sourceId: `${conversation.id}:${message.ts}`,
      kind: "message",
      title: where,
      snippet: `${author}: ${text}`,
      body: longText(text),
      occurredAt: new Date(Number(message.ts) * 1000).toISOString(),
    });
  }

  /** Calls a Slack method and follows its pages. Null means the user has to reconnect. */
  private async pages<T>(
    connection: Connection,
    token: string,
    method: string,
    field: string,
    params: Record<string, string>,
  ): Promise<T[] | null> {
    const all: T[] = [];
    let next = "";
    do {
      const query = new URLSearchParams(next ? { ...params, cursor: next } : params);
      const { status, body } = await this.get(connection, `${API}/${method}?${query}`, token);
      if (DEAD_TOKEN.includes(body.error)) {
        await this.needsReconnect(connection);
        return null;
      }
      // Slack answers errors with status 200 and ok: false; rate limits use 429.
      if (!body.ok) throw new Error(`Slack ${method} failed (${body.error ?? status})`);
      all.push(...body[field]);
      next = body.response_metadata?.next_cursor ?? "";
    } while (next);
    return all;
  }

  private async userName(connection: Connection, token: string, id?: string): Promise<string> {
    if (!id) return "Unknown";
    // Keyed by app user, so names never cross between accounts or workspaces.
    const key = `${connection.user_id}:${id}`;
    const known = this.names.get(key);
    if (known) return known;
    const { body } = await this.get(connection, `${API}/users.info?${new URLSearchParams({ user: id })}`, token);
    if (!body.ok) return id;
    const name = body.user.profile?.display_name || body.user.real_name || body.user.name || id;
    this.names.set(key, name);
    return name;
  }
}
