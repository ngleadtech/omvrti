// Microsoft Teams one-to-one and group chats.
// Microsoft lets an app poll Teams for changes only once a day, so this connector does not
// poll: Microsoft calls our webhook when a message arrives, and we fetch that one message.
// A catch-up read covers anything missed, at most once a day.
import { createHmac, timingSafeEqual } from "node:crypto";
import { captureItem } from "../core.js";
import type { Db } from "../db.js";
import { OAuthConnector, type Connection, type OAuthConfig } from "./oauth.js";

const GRAPH = "https://graph.microsoft.com/v1.0";
const LOGIN = "https://login.microsoftonline.com/organizations/oauth2/v2.0";
const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** Microsoft allows up to three days for chat subscriptions. */
const SUBSCRIPTION_LIFE = 2 * DAY;
/** Limits on webhook work; the daily catch-up covers anything dropped. */
const MAX_PER_CALL = 100;
const MAX_PENDING = 1000;

type Cursor = { userId?: string; readAt?: number; retryAt?: number };
type Message = {
  id: string;
  messageType?: string;
  createdDateTime: string;
  deletedDateTime?: string | null;
  from?: { user?: { id?: string; displayName?: string }; application?: { displayName?: string } } | null;
  body?: { contentType?: string; content?: string };
  attachments?: unknown[];
};
type Chat = {
  id: string;
  topic?: string | null;
  chatType?: string;
  members?: { userId?: string; displayName?: string }[];
  lastMessagePreview?: { createdDateTime?: string };
};

export interface Notification {
  subscriptionId?: string;
  clientState?: string;
  resource?: string;
  lifecycleEvent?: "reauthorizationRequired" | "subscriptionRemoved" | "missed";
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Teams sends most messages as HTML; only the words are kept. */
export function plainText(content = "", type = "html"): string {
  if (type !== "html") return content.trim();
  return content
    .replace(/<(br|\/p|\/div|\/li)\b[^>]*>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x?[0-9a-f]+|\w+);/gi, (whole, name: string) => {
      if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? whole;
      const code = name[1].toLowerCase() === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/\s+/g, " ")
    .trim();
}

export class TeamsChat extends OAuthConnector {
  readonly provider = "microsoft";
  readonly label = "Microsoft Teams";
  readonly signals = ["teams"];
  // Chat access exists only for work and school accounts.
  protected readonly authEndpoint = `${LOGIN}/authorize`;
  protected readonly tokenEndpoint = `${LOGIN}/token`;

  private titles = new Map<string, string>();
  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;

  constructor(
    db: Db,
    config: OAuthConfig,
    /** Public HTTPS address Microsoft sends notifications to. */
    private webhookUrl: string,
    http: typeof fetch = fetch,
    private onError: (error: unknown) => void = console.error,
  ) {
    super(db, config, http);
  }

  protected authParams(signal: string) {
    return { ...this.tokenParams(signal), response_mode: "query", prompt: "select_account" };
  }

  protected tokenParams(_signal: string) {
    return { scope: "offline_access https://graph.microsoft.com/Chat.Read https://graph.microsoft.com/User.Read" };
  }

  protected granted(_signal: string, scope: string) {
    return scope.toLowerCase().split(" ").some((s) => s.replace("https://graph.microsoft.com/", "") === "chat.read");
  }

  /** Runs on every sync pass, but only calls Microsoft when something is due. */
  protected async pull(connection: Connection, access: string) {
    const cursor: Cursor = connection.sync_cursor ? JSON.parse(connection.sync_cursor) : {};
    if (cursor.retryAt && cursor.retryAt > Date.now()) return;

    const expires = connection.expires_at ? new Date(connection.expires_at).getTime() : 0;
    const renew = !connection.subscription_id || expires - Date.now() < DAY;
    const catchUp = !cursor.readAt || Date.now() - cursor.readAt >= DAY;
    if (!renew && !catchUp) return;

    try {
      cursor.userId ??= (await this.graph(connection, access, "GET", "/me?$select=id")).id as string;
      // Subscribe before reading, so nothing falls between the two. If Microsoft refuses the
      // subscription, the chats are still read; the refusal is reported afterwards.
      let refused: unknown;
      if (renew) await this.subscribe(connection, access, cursor.userId).catch((error) => (refused = error));
      if (catchUp) {
        const since = Math.max(cursor.readAt ?? Date.now() - DAY, Date.now() - 7 * DAY);
        // Saved first: a failed read waits for tomorrow instead of repeating every few seconds.
        cursor.readAt = Date.now();
        delete cursor.retryAt;
        connection.sync_cursor = JSON.stringify(cursor);
        await this.saveCursor(connection, connection.sync_cursor);
        await this.catchUp(connection, access, since);
      } else {
        delete cursor.retryAt;
        await this.saveCursor(connection, JSON.stringify(cursor));
      }
      if (refused) {
        throw new Error(`Past messages were read, but new ones will not arrive yet: ${(refused as Error).message}`);
      }
    } catch (error) {
      cursor.retryAt = Date.now() + 10 * 60_000;
      await this.saveCursor(connection, JSON.stringify(cursor));
      throw error;
    }
  }

  private async subscribe(connection: Connection, access: string, msUserId: string) {
    const expirationDateTime = new Date(Date.now() + SUBSCRIPTION_LIFE).toISOString();
    let id = connection.subscription_id;

    if (id) {
      const res = await this.send(access, "PATCH", `/subscriptions/${encodeURIComponent(id)}`, { expirationDateTime });
      if (res.status === 404) id = null;
      else if (!res.ok) throw new Error(res.body.error?.message ?? `Microsoft returned ${res.status}`);
    }
    if (!id) {
      const request = {
        changeType: "created",
        resource: `/users/${msUserId}/chats/getAllMessages`,
        notificationUrl: this.webhookUrl,
        lifecycleNotificationUrl: this.webhookUrl,
        clientState: this.clientState(connection.id),
        expirationDateTime,
      };
      let res = await this.send(access, "POST", "/subscriptions", request);
      // A subscription left over from an earlier sign-in blocks a new one.
      if (!res.ok && (res.status === 409 || /already exists|limit/i.test(res.body.error?.message ?? ""))) {
        const { value = [] } = await this.graph(connection, access, "GET", "/subscriptions");
        for (const old of value) {
          if (old.resource === request.resource && old.notificationUrl === this.webhookUrl) {
            await this.send(access, "DELETE", `/subscriptions/${encodeURIComponent(old.id)}`);
          }
        }
        res = await this.send(access, "POST", "/subscriptions", request);
      }
      if (!res.ok) throw new Error(res.body.error?.message ?? `Microsoft returned ${res.status}`);
      id = res.body.id as string;
    }

    await this.db.query(
      "update connections set subscription_id = $2, expires_at = $3 where id = $1 and encrypted_token = $4",
      [connection.id, id, new Date(expirationDateTime), connection.encrypted_token],
    );
    connection.subscription_id = id;
    connection.expires_at = expirationDateTime;
  }

  /** Reads chat messages newer than `since`. Only chats with recent activity are opened. */
  private async catchUp(connection: Connection, access: string, since: number) {
    let chats: string | undefined =
      "/me/chats?$expand=lastMessagePreview&$orderby=lastMessagePreview/createdDateTime desc&$top=50";
    while (chats) {
      const page: any = await this.graph(connection, access, "GET", chats);
      for (const chat of page.value as Chat[]) {
        // Newest first, so the first quiet chat ends the search.
        if (Date.parse(chat.lastMessagePreview?.createdDateTime ?? "") < since) return;
        let next: string | undefined =
          `/me/chats/${encodeURIComponent(chat.id)}/messages?$top=50&$orderby=createdDateTime desc`;
        while (next) {
          const messages: any = await this.graph(connection, access, "GET", next);
          const recent = (messages.value as Message[]).filter((m) => Date.parse(m.createdDateTime) >= since);
          for (const message of recent) await this.store(connection, access, chat.id, message);
          next = recent.length === messages.value.length ? messages["@odata.nextLink"] : undefined;
        }
      }
      chats = page["@odata.nextLink"];
    }
  }

  private async store(connection: Connection, access: string, chatId: string, message: Message) {
    // Skips "someone joined" notices and deleted messages.
    if ((message.messageType && message.messageType !== "message") || message.deletedDateTime) return;
    const author = message.from?.user?.displayName ?? message.from?.application?.displayName ?? "Unknown";
    const text = plainText(message.body?.content, message.body?.contentType) || (message.attachments?.length ? "(Attachment)" : "");
    if (!text) return;
    await captureItem(this.db, connection.user_id, connection.signal, {
      sourceId: `${chatId}:${message.id}`,
      kind: "message",
      title: await this.title(connection, access, chatId),
      snippet: `${author}: ${text}`,
      occurredAt: message.createdDateTime,
    });
  }

  /** The chat's topic, or the names of the other people in it. */
  private async title(connection: Connection, access: string, chatId: string) {
    const key = `${connection.user_id}:${chatId}`;
    const known = this.titles.get(key);
    if (known) return known;
    const res = await this.get(connection, `${GRAPH}/chats/${encodeURIComponent(chatId)}?$expand=members`, access);
    if (!res.ok) return "Teams chat";
    const chat = res.body as Chat;
    const me = (JSON.parse(connection.sync_cursor ?? "{}") as Cursor).userId;
    const others = (chat.members ?? []).filter((m) => m.userId !== me).map((m) => m.displayName).filter(Boolean);
    const title = chat.topic || (others.length ? `Chat with ${others.slice(0, 3).join(", ")}` : "Teams chat");
    this.titles.set(key, title);
    return title;
  }

  /**
   * Handles notifications from the webhook. They are queued so Microsoft gets its reply at
   * once; if the server stops first, the daily catch-up picks the message up.
   */
  notify(notifications: Notification[]) {
    // Anyone can post to the webhook, so only well-formed entries are queued, and not without limit.
    for (const notification of notifications.slice(0, MAX_PER_CALL)) {
      if (typeof notification?.subscriptionId !== "string" || typeof notification.clientState !== "string") continue;
      if (this.pending >= MAX_PENDING) return;
      this.pending++;
      this.queue = this.queue
        .then(() => this.handle(notification))
        .catch(this.onError)
        .finally(() => this.pending--);
    }
  }

  /** Resolves when queued notifications are done. */
  settled() {
    return this.queue;
  }

  private async handle(notification: Notification) {
    const connection = await this.bySubscription(notification.subscriptionId);
    // The secret proves the call came from Microsoft, for this connection.
    if (!connection || !this.sameSecret(notification.clientState, this.clientState(connection.id))) return;

    if (notification.lifecycleEvent === "subscriptionRemoved") {
      await this.db.query("update connections set subscription_id = null where id = $1", [connection.id]);
      return this.sync(connection.id);
    }

    const access = await this.accessToken(connection);
    if (!access) return;
    const cursor: Cursor = JSON.parse(connection.sync_cursor ?? "{}");

    if (notification.lifecycleEvent === "reauthorizationRequired") {
      if (cursor.userId) await this.subscribe(connection, access, cursor.userId);
    } else if (notification.lifecycleEvent === "missed") {
      await this.catchUp(connection, access, cursor.readAt ?? Date.now() - DAY);
    } else {
      const [, chatId, messageId] = notification.resource?.match(/chats\('([^']+)'\)\/messages\('([^']+)'\)/) ?? [];
      if (!messageId) return;
      const message = await this.graph(
        connection,
        access,
        "GET",
        `/me/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`,
      );
      await this.store(connection, access, chatId, message as Message);
    }
  }

  /** Stops Microsoft sending notifications. */
  async revoke(userId: string, signal: string) {
    const [row] = await this.db.query<Connection>(
      `select id, user_id, signal, encrypted_token, sync_cursor, expires_at, subscription_id from connections
       where user_id = $1 and signal = $2 and encrypted_token is not null and subscription_id is not null`,
      [userId, signal],
    );
    if (!row) return;
    try {
      const access = await this.accessToken(row);
      if (access) await this.send(access, "DELETE", `/subscriptions/${encodeURIComponent(row.subscription_id!)}`);
    } catch {
      // Disconnect must still succeed; the subscription expires within two days.
    }
  }

  private async bySubscription(subscriptionId?: string): Promise<Connection | undefined> {
    if (!subscriptionId) return undefined;
    const [row] = await this.db.query<Connection>(
      `select id, user_id, signal, encrypted_token, sync_cursor, expires_at, subscription_id from connections
       where signal = 'teams' and subscription_id = $1 and status = 'connected'`,
      [subscriptionId],
    );
    return row;
  }

  private clientState(connectionId: string) {
    return createHmac("sha256", this.config.key).update(`teams:${connectionId}`).digest("base64url");
  }

  private sameSecret(actual = "", expected: string) {
    const a = Buffer.from(String(actual));
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** A Graph read that throws on failure. Follows only Microsoft's own addresses. */
  private async graph(connection: Connection, access: string, method: "GET", path: string): Promise<any> {
    const url = path.startsWith("https://") ? path : `${GRAPH}${path}`;
    if (!url.startsWith("https://graph.microsoft.com/")) throw new Error("Unexpected sync address");
    const res = await this.get(connection, url, access);
    if (!res.ok) throw new Error(res.body.error?.message ?? `Microsoft returned ${res.status}`);
    return res.body;
  }

  private async send(access: string, method: "POST" | "PATCH" | "DELETE", path: string, body?: object) {
    const res = await this.http(`${GRAPH}${path}`, {
      method,
      headers: { authorization: `Bearer ${access}`, ...(body && { "content-type": "application/json" }) },
      body: body && JSON.stringify(body),
      // Creating a subscription waits while Microsoft checks our webhook.
      signal: AbortSignal.timeout(30_000),
    });
    return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as any };
  }
}
