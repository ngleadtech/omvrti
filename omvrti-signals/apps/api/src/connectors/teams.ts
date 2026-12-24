// Microsoft Teams chats and, when the server turns them on, channels.
// Microsoft lets an app poll Teams for changes only once a day, so this connector does not
// poll: Microsoft calls our webhook when a message arrives, and we fetch that one message.
// A catch-up read covers anything missed, at most once a day.
import { createHmac, timingSafeEqual } from "node:crypto";
import { captureItem, longText } from "../core.js";
import type { Db } from "../db.js";
import { plainText } from "../text.js";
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
type Thread = { replies?: Message[]; "replies@odata.nextLink"?: string };
type Message = {
  id: string;
  lastModifiedDateTime?: string;
  messageType?: string;
  createdDateTime: string;
  deletedDateTime?: string | null;
  from?: { user?: { id?: string; displayName?: string }; application?: { displayName?: string } } | null;
  body?: { contentType?: string; content?: string };
  attachments?: unknown[];
};
type ChannelRow = { connection_id: string; channel_id: string; team_id: string; title: string; subscription_id: string | null; read_at: Date | string | null };
/** What reading channels needs, on top of chats. ChannelMessage.Read.All needs an administrator's approval. */
const CHANNEL_SCOPES = ["Team.ReadBasic.All", "Channel.ReadBasic.All", "ChannelMessage.Read.All"];
/** A channel that could not be subscribed is tried again after this. */
const CHANNEL_RETRY = HOUR;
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
  private channelRetry = new Map<string, number>();
  private readRetry = new Map<string, number>();

  constructor(
    db: Db,
    config: OAuthConfig,
    /** Public HTTPS address Microsoft sends notifications to. */
    private webhookUrl: string,
    http: typeof fetch = fetch,
    private onError: (error: unknown) => void = console.error,
    private withChannels = false,
  ) {
    super(db, config, http);
  }

  protected authParams(signal: string) {
    return { ...this.tokenParams(signal), response_mode: "query", prompt: "select_account" };
  }

  protected tokenParams(_signal: string) {
    const scopes = ["Chat.Read", "User.Read", ...(this.withChannels ? CHANNEL_SCOPES : [])];
    return { scope: ["offline_access", ...scopes.map((s) => `https://graph.microsoft.com/${s}`)].join(" ") };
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
    // Everything up to readAt has been read. A new connection starts with the past day.
    cursor.readAt ??= Date.now() - DAY;
    const catchUp = Date.now() - cursor.readAt >= DAY;
    const channelsDue = this.withChannels &&
      (await this.channelsToSubscribe(connection.id)).length + (await this.channelsToRead(connection.id)).length > 0;
    if (!renew && !catchUp && !channelsDue) return;
    const since = Math.max(cursor.readAt, Date.now() - 7 * DAY);
    let reading = false;

    try {
      cursor.userId ??= (await this.graph(connection, access, "/me?$select=id")).id as string;
      // Subscribe before reading, so nothing falls between the two. If Microsoft refuses the
      // subscription, the chats are still read; the refusal is reported afterwards.
      let refused: unknown;
      if (renew) await this.subscribe(connection, access, cursor.userId).catch((error) => (refused = error));
      delete cursor.retryAt;
      connection.sync_cursor = JSON.stringify(cursor);
      await this.saveCursor(connection, connection.sync_cursor);
      if (catchUp) {
        const started = Date.now();
        reading = true;
        await this.catchUp(connection, access, since);
        reading = false;
        // Moved only now, so a failed read is repeated from the same point.
        cursor.readAt = started;
        connection.sync_cursor = JSON.stringify(cursor);
        await this.saveCursor(connection, connection.sync_cursor);
      }
      if (refused) {
        throw new Error(`Past messages were read, but new ones will not arrive yet: ${(refused as Error).message}`);
      }
    } catch (error) {
      // A failed read waits longer: Microsoft limits how often Teams may be read.
      cursor.retryAt = Date.now() + (reading ? HOUR : 10 * 60_000);
      await this.saveCursor(connection, JSON.stringify(cursor));
      throw error;
    }
    if (this.withChannels) await this.pullChannels(connection, access, catchUp);
  }

  /**
   * Follows the person's channels. The daily catch-up also looks for new and removed channels.
   * One channel failing does not stop the others, or chats.
   */
  private async pullChannels(connection: Connection, access: string, daily: boolean) {
    const problems: string[] = [];
    const attempt = async (what: string, work: () => Promise<unknown>) => {
      try {
        await work();
        return true;
      } catch (error) {
        problems.push(`${what}: ${(error as Error).message}`);
        return false;
      }
    };
    if (daily) await attempt("Finding channels", () => this.findChannels(connection, access, attempt));
    // Subscribed before reading, so nothing falls between the two.
    for (const channel of await this.channelsToSubscribe(connection.id)) {
      const key = `${connection.id}:${channel.channel_id}`;
      if (!(await attempt(channel.title, () => this.subscribeChannel(connection, access, channel)))) {
        this.channelRetry.set(key, Date.now() + CHANNEL_RETRY);
      }
    }
    for (const channel of await this.channelsToRead(connection.id)) {
      const started = Date.now();
      const from = channel.read_at ? new Date(channel.read_at).getTime() : started - DAY;
      // Kept first, so a failed read is repeated from the same point.
      if (!channel.read_at) await this.markRead(connection.id, channel.channel_id, from);
      const since = Math.max(from, started - 7 * DAY);
      if (await attempt(channel.title, () => this.readChannel(connection, access, channel, since))) {
        await this.markRead(connection.id, channel.channel_id, started);
      } else {
        this.readRetry.set(`${connection.id}:${channel.channel_id}`, Date.now() + HOUR);
      }
    }
    if (problems.length) {
      const others = problems.length > 1 ? ` (and ${problems.length - 1} more)` : "";
      throw new Error(`Some channels are not captured. ${problems[0]}${others}`);
    }
  }

  private async list<T>(connection: Connection, access: string, path: string): Promise<T[]> {
    const found: T[] = [];
    let next: string | undefined = path;
    while (next) {
      const page: any = await this.graph(connection, access, next);
      found.push(...page.value);
      next = page["@odata.nextLink"];
    }
    return found;
  }

  private async findChannels(connection: Connection, access: string, attempt: (what: string, work: () => Promise<unknown>) => Promise<boolean>) {
    const teams = await this.list<{ id: string; displayName: string }>(connection, access, "/me/joinedTeams");
    const listed: string[] = [];
    // A team whose channels could not be listed keeps the ones already known.
    const unread: string[] = [];
    for (const team of teams) {
      const ok = await attempt(team.displayName, async () => {
        const channels = await this.list<{ id: string; displayName: string }>(
          connection, access, `/teams/${encodeURIComponent(team.id)}/channels`,
        );
        for (const channel of channels) {
          listed.push(channel.id);
          await this.db.query(
            `insert into teams_channels (connection_id, channel_id, team_id, title)
             select id, $2, $3, $4 from connections where id = $1 and encrypted_token = $5
             on conflict (connection_id, channel_id) do update set team_id = $3, title = $4`,
            [connection.id, channel.id, team.id, `${team.displayName} › ${channel.displayName}`, connection.encrypted_token],
          );
        }
      });
      if (!ok) unread.push(team.id);
    }
    const known = await this.db.query<ChannelRow>("select * from teams_channels where connection_id = $1", [connection.id]);
    for (const gone of known.filter((c) => !listed.includes(c.channel_id) && !unread.includes(c.team_id))) {
      if (gone.subscription_id) await this.unsubscribe(access, gone.subscription_id).catch(this.onError);
      await this.db.query("delete from teams_channels where connection_id = $1 and channel_id = $2", [connection.id, gone.channel_id]);
    }
  }

  /** Channels whose subscription this connection must renew, or that nobody is subscribed to. */
  private async channelsToSubscribe(connectionId: string) {
    const rows = await this.db.query<ChannelRow>(
      `select * from teams_channels c where connection_id = $1 and (
         (subscription_id is not null and expires_at < $2)
         or not exists (select 1 from teams_channels o
                        where o.channel_id = c.channel_id and o.subscription_id is not null and o.expires_at > $3))`,
      [connectionId, new Date(Date.now() + DAY), new Date()],
    );
    return rows.filter((c) => (this.channelRetry.get(`${connectionId}:${c.channel_id}`) ?? 0) <= Date.now());
  }

  /** Channels not read for a day. */
  private async channelsToRead(connectionId: string) {
    const rows = await this.db.query<ChannelRow>(
      "select * from teams_channels where connection_id = $1 and (read_at is null or read_at <= $2)",
      [connectionId, new Date(Date.now() - DAY)],
    );
    return rows.filter((c) => (this.readRetry.get(`${connectionId}:${c.channel_id}`) ?? 0) <= Date.now());
  }

  private markRead(connectionId: string, channelId: string, at: number) {
    return this.db.query("update teams_channels set read_at = $3 where connection_id = $1 and channel_id = $2", [
      connectionId,
      channelId,
      new Date(at),
    ]);
  }

  private async subscribeChannel(connection: Connection, access: string, channel: ChannelRow) {
    // Someone else's lapsed subscription gives up its place.
    await this.db.query(
      `update teams_channels set subscription_id = null, expires_at = null
       where channel_id = $1 and connection_id <> $2 and expires_at <= $3`,
      [channel.channel_id, connection.id, new Date()],
    );
    const expires = new Date(Date.now() + SUBSCRIPTION_LIFE);
    const resource = `/teams/${channel.team_id}/channels/${channel.channel_id}/messages`;
    const id = await this.putSubscription(connection, access, channel.subscription_id, resource, this.channelState(channel.channel_id), expires);
    await this.db.query(
      "update teams_channels set subscription_id = $3, expires_at = $4 where connection_id = $1 and channel_id = $2",
      [connection.id, channel.channel_id, id, expires],
    );
  }

  /** Reads posts and replies newer than `since`. */
  private async readChannel(connection: Connection, access: string, channel: ChannelRow, since: number) {
    let next: string | undefined = `${this.channelPath(channel)}/messages?$top=50&$expand=replies`;
    while (next) {
      const page: any = await this.graph(connection, access, next);
      for (const post of page.value as (Message & Thread)[]) {
        const replies = [...(post.replies ?? [])];
        let more = post["replies@odata.nextLink"];
        while (more) {
          const older: any = await this.graph(connection, access, more);
          replies.push(...older.value);
          more = older["@odata.nextLink"];
        }
        const thread = [post, ...replies];
        // Threads come newest activity first, so the first quiet one ends the search.
        if (thread.every((m) => Date.parse(m.lastModifiedDateTime ?? m.createdDateTime) < since)) return;
        for (const message of thread) {
          if (Date.parse(message.createdDateTime) >= since) await this.store(connection, channel.channel_id, message, async () => channel.title);
        }
      }
      next = page["@odata.nextLink"];
    }
  }

  private channelPath({ team_id, channel_id }: ChannelRow) {
    return `/teams/${encodeURIComponent(team_id)}/channels/${encodeURIComponent(channel_id)}`;
  }

  private async subscribe(connection: Connection, access: string, msUserId: string) {
    const expires = new Date(Date.now() + SUBSCRIPTION_LIFE);
    const resource = `/users/${msUserId}/chats/getAllMessages`;
    const id = await this.putSubscription(connection, access, connection.subscription_id, resource, this.clientState(connection.id), expires);
    await this.db.query(
      "update connections set subscription_id = $2, expires_at = $3 where id = $1 and encrypted_token = $4",
      [connection.id, id, expires, connection.encrypted_token],
    );
    connection.subscription_id = id;
    connection.expires_at = expires;
  }

  /** Renews the subscription `current`, or makes one. Returns its ID. */
  private async putSubscription(
    connection: Connection,
    access: string,
    current: string | null | undefined,
    resource: string,
    clientState: string,
    expires: Date,
  ): Promise<string> {
    const expirationDateTime = expires.toISOString();
    if (current) {
      const res = await this.send(access, "PATCH", `/subscriptions/${encodeURIComponent(current)}`, { expirationDateTime });
      if (res.ok) return current;
      if (res.status !== 404) throw new Error(res.body.error?.message ?? `Microsoft returned ${res.status}`);
    }
    const request = {
      changeType: "created",
      resource,
      notificationUrl: this.webhookUrl,
      lifecycleNotificationUrl: this.webhookUrl,
      clientState,
      expirationDateTime,
    };
    let res = await this.send(access, "POST", "/subscriptions", request);
    // A subscription left over from an earlier sign-in blocks a new one.
    if (!res.ok && (res.status === 409 || /already exists|limit/i.test(res.body.error?.message ?? ""))) {
      const { value = [] } = await this.graph(connection, access, "/subscriptions");
      for (const old of value) {
        if (old.resource === resource && old.notificationUrl === this.webhookUrl) await this.unsubscribe(access, old.id);
      }
      res = await this.send(access, "POST", "/subscriptions", request);
    }
    if (!res.ok) throw new Error(res.body.error?.message ?? `Microsoft returned ${res.status}`);
    return res.body.id as string;
  }

  private unsubscribe(access: string, id: string) {
    return this.send(access, "DELETE", `/subscriptions/${encodeURIComponent(id)}`);
  }

  /** Reads chat messages newer than `since`. Only chats with recent activity are opened. */
  private async catchUp(connection: Connection, access: string, since: number) {
    let chats: string | undefined =
      "/me/chats?$expand=lastMessagePreview&$orderby=lastMessagePreview/createdDateTime desc&$top=50";
    while (chats) {
      const page: any = await this.graph(connection, access, chats);
      for (const chat of page.value as Chat[]) {
        // Newest first, so the first quiet chat ends the search.
        if (Date.parse(chat.lastMessagePreview?.createdDateTime ?? "") < since) return;
        let next: string | undefined =
          `/me/chats/${encodeURIComponent(chat.id)}/messages?$top=50&$orderby=createdDateTime desc`;
        while (next) {
          const messages: any = await this.graph(connection, access, next);
          const recent = (messages.value as Message[]).filter((m) => Date.parse(m.createdDateTime) >= since);
          for (const message of recent) await this.storeChat(connection, access, chat.id, message);
          next = recent.length === messages.value.length ? messages["@odata.nextLink"] : undefined;
        }
      }
      chats = page["@odata.nextLink"];
    }
  }

  private storeChat(connection: Connection, access: string, chatId: string, message: Message) {
    return this.store(connection, chatId, message, () => this.title(connection, access, chatId));
  }

  private async store(connection: Connection, conversationId: string, message: Message, title: () => Promise<string>) {
    // Skips "someone joined" notices and deleted messages.
    if ((message.messageType && message.messageType !== "message") || message.deletedDateTime) return;
    const author = message.from?.user?.displayName ?? message.from?.application?.displayName ?? "Unknown";
    const text = plainText(message.body?.content, message.body?.contentType) || (message.attachments?.length ? "(Attachment)" : "");
    if (!text) return;
    await captureItem(this.db, connection.user_id, connection.signal, {
      sourceId: `${conversationId}:${message.id}`,
      kind: "message",
      title: await title(),
      snippet: `${author}: ${text}`,
      body: longText(text),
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
    const [channel] = await this.db.query<ChannelRow>("select * from teams_channels where subscription_id = $1", [
      notification.subscriptionId,
    ]);
    if (channel) return this.handleChannel(notification, channel);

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
        `/me/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`,
      );
      await this.storeChat(connection, access, chatId, message as Message);
    }
  }

  /** `channel` is the row holding the subscription; everyone following the channel gets the message. */
  private async handleChannel(notification: Notification, channel: ChannelRow) {
    if (!this.withChannels || !this.sameSecret(notification.clientState, this.channelState(channel.channel_id))) return;

    if (notification.lifecycleEvent === "subscriptionRemoved") {
      await this.db.query("update teams_channels set subscription_id = null, expires_at = null where subscription_id = $1", [
        channel.subscription_id,
      ]);
      return this.sync(channel.connection_id);
    }
    if (notification.lifecycleEvent === "reauthorizationRequired") {
      await this.db.query("update teams_channels set expires_at = $2 where subscription_id = $1", [channel.subscription_id, new Date()]);
      return this.sync(channel.connection_id);
    }

    const [, post, reply] = notification.resource?.match(/\/messages\('([^']+)'\)(?:\/replies\('([^']+)'\))?$/) ?? [];
    const missed = notification.lifecycleEvent === "missed";
    if (!missed && !post) return;
    const path = missed ? "" : `${this.channelPath(channel)}/messages/${encodeURIComponent(post)}` +
      (reply ? `/replies/${encodeURIComponent(reply)}` : "");

    const followers = await this.db.query<Connection & { title: string; read_at: Date | string | null }>(
      `select c.id, c.user_id, c.signal, c.encrypted_token, c.sync_cursor, c.expires_at, c.subscription_id, t.title, t.read_at
       from teams_channels t join connections c on c.id = t.connection_id
       where t.channel_id = $1 and c.status = 'connected'`,
      [channel.channel_id],
    );
    for (const connection of followers) {
      // Each person's copy is read with their own sign-in, so only what they may see is stored.
      try {
        const access = await this.accessToken(connection);
        if (!access) continue;
        if (missed) {
          const since = connection.read_at ? new Date(connection.read_at).getTime() : Date.now() - DAY;
          await this.readChannel(connection, access, { ...channel, title: connection.title }, since);
        } else {
          const message = await this.graph(connection, access, path);
          await this.store(connection, channel.channel_id, message as Message, async () => connection.title);
        }
      } catch (error) {
        this.onError(error);
      }
    }
  }

  /** Stops Microsoft sending notifications. */
  async revoke(userId: string, signal: string) {
    const [row] = await this.db.query<Connection>(
      `select id, user_id, signal, encrypted_token, sync_cursor, expires_at, subscription_id from connections
       where user_id = $1 and signal = $2`,
      [userId, signal],
    );
    if (!row) return;
    const channels = await this.db.query<{ subscription_id: string }>(
      "select subscription_id from teams_channels where connection_id = $1 and subscription_id is not null",
      [row.id],
    );
    // Forgotten first, so another follower of a channel can subscribe in this person's place.
    await this.db.query("delete from teams_channels where connection_id = $1", [row.id]);
    const ids = [row.subscription_id, ...channels.map((c) => c.subscription_id)].filter((id): id is string => Boolean(id));
    if (!row.encrypted_token || !ids.length) return;
    try {
      const access = await this.accessToken(row);
      if (access) for (const id of ids) await this.unsubscribe(access, id);
    } catch {
      // Disconnect must still succeed; subscriptions expire within two days.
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

  private channelState(channelId: string) {
    return createHmac("sha256", this.config.key).update(`teams-channel:${channelId}`).digest("base64url");
  }

  private sameSecret(actual = "", expected: string) {
    const a = Buffer.from(String(actual));
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** A Graph read that throws on failure. Follows only Microsoft's own addresses. */
  private async graph(connection: Connection, access: string, path: string): Promise<any> {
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
