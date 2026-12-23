// Slack messages, read with the user's own token from an app installed in their workspace.
// Polls each conversation. Slack's Events API is the next step for larger workspaces.
import { captureItem } from "../core.js";
import { decrypt } from "../security.js";
import { OAuthConnector, type Connection } from "./oauth.js";

const API = "https://slack.com/api";
const SCOPES = [
  "channels:history", "groups:history", "im:history", "mpim:history",
  "channels:read", "groups:read", "im:read", "mpim:read", "users:read",
];
/** Errors that mean the token no longer works. */
const DEAD_TOKEN = ["invalid_auth", "token_revoked", "token_expired", "account_inactive"];

type Conversation = { id: string; name?: string; is_im?: boolean; user?: string };
type Message = { ts: string; user?: string; username?: string; text?: string; subtype?: string };
/** Newest message seen in each conversation; `start` covers conversations not seen yet. */
type Cursor = { start: string; seen: Record<string, string> };

export class SlackMessages extends OAuthConnector {
  readonly provider = "slack";
  readonly label = "Slack";
  readonly signals = ["slack"];
  protected readonly authEndpoint = "https://slack.com/oauth/v2/authorize";
  protected readonly tokenEndpoint = `${API}/oauth.v2.access`;

  private names = new Map<string, string>();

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

  protected async accessToken(connection: Connection): Promise<string | null> {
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

    const conversations = await this.pages<Conversation>(connection, token, "users.conversations", "channels", {
      types: "public_channel,private_channel,mpim,im",
      exclude_archived: "true",
      limit: "200",
    });
    if (!conversations) return;

    for (const conversation of conversations) {
      const messages = await this.pages<Message>(connection, token, "conversations.history", "messages", {
        channel: conversation.id,
        oldest: cursor.seen[conversation.id] ?? cursor.start,
        limit: "100",
      });
      if (!messages) return;
      if (!messages.length) continue;

      const where = conversation.is_im
        ? `Direct message with ${await this.userName(connection, token, conversation.user)}`
        : `#${conversation.name}`;
      for (const message of messages) {
        // Skips joins, topic changes and similar notices.
        if (message.subtype && !["file_share", "thread_broadcast", "bot_message"].includes(message.subtype)) continue;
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
          occurredAt: new Date(Number(message.ts) * 1000).toISOString(),
        });
      }
      cursor.seen[conversation.id] = messages.reduce((a, m) => (Number(m.ts) > Number(a) ? m.ts : a), "0");
      // Saved per conversation, so a rate limit or failure resumes where it stopped.
      await this.saveCursor(connection, JSON.stringify(cursor));
    }
    await this.saveCursor(connection, JSON.stringify(cursor));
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
