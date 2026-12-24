// Outlook mail and calendar through Microsoft Graph delta queries.
// The two signals connect separately, so each asks only for the access it needs.
// On a public address Microsoft also announces changes, and we then run the delta query.
import { captureItem } from "../core.js";
import { OAuthConnector, type Connection } from "./oauth.js";
import { plainText, type Notification } from "./teams.js";

const GRAPH = "https://graph.microsoft.com/v1.0/me";
const PERMISSION: Record<string, string> = {
  outlook_email: "Mail.Read",
  outlook_calendar: "Calendars.Read",
};
const DAY = 24 * 3600_000;
const SUBSCRIPTIONS = "https://graph.microsoft.com/v1.0/subscriptions";
const WATCHED: Record<string, { resource: string; changeType: string }> = {
  outlook_email: { resource: "me/mailFolders('inbox')/messages", changeType: "created" },
  outlook_calendar: { resource: "me/events", changeType: "created,updated,deleted" },
};
/** Microsoft allows just under three days for Outlook subscriptions. */
const SUBSCRIPTION_LIFE = 2 * DAY;

type Entry = {
  id: string;
  "@removed"?: object;
  // Mail
  subject?: string;
  from?: { emailAddress?: { name?: string; address?: string } };
  receivedDateTime?: string;
  bodyPreview?: string;
  body?: { contentType?: string; content?: string };
  // Calendar
  type?: "singleInstance" | "occurrence" | "exception" | "seriesMaster";
  seriesMasterId?: string;
  isCancelled?: boolean;
  isAllDay?: boolean;
  start?: { dateTime?: string };
  location?: { displayName?: string };
  lastModifiedDateTime?: string;
};

/** Plain text of an email body. Text is requested, but HTML is cleaned up if it arrives anyway. */
export function emailText(body: Entry["body"]): string {
  const content = body?.content ?? "";
  if (body?.contentType?.toLowerCase() !== "html") return content.trim();
  return content
    .replace(/<!--[\s\S]*?-->|<(head|style|script)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h\d)\b[^>]*>/gi, "\n")
    .split("\n")
    .map((line) => plainText(line))
    .filter(Boolean)
    .join("\n");
}

export class MicrosoftOutlook extends OAuthConnector {
  readonly provider = "microsoft";
  readonly label = "Microsoft";
  readonly signals = Object.keys(PERMISSION);
  protected readonly authEndpoint = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
  protected readonly tokenEndpoint = "https://login.microsoftonline.com/common/oauth2/v2.0/token";

  protected authParams(signal: string) {
    return { ...this.tokenParams(signal), response_mode: "query", prompt: "select_account" };
  }

  protected tokenParams(signal: string) {
    return { scope: `offline_access https://graph.microsoft.com/${PERMISSION[signal]}` };
  }

  protected granted(signal: string, scope: string) {
    const names = scope.toLowerCase().split(" ").map((s) => s.replace("https://graph.microsoft.com/", ""));
    return names.includes(PERMISSION[signal].toLowerCase());
  }

  protected async watch(connection: Connection, access: string) {
    const expires = new Date(Date.now() + SUBSCRIPTION_LIFE);
    const expirationDateTime = expires.toISOString();
    const existing = connection.subscription_id;
    if (existing) {
      const url = `${SUBSCRIPTIONS}/${encodeURIComponent(existing)}`;
      const res = await this.request("PATCH", url, access, { expirationDateTime });
      if (res.ok) return { id: existing, expires };
      // Anything but "no such subscription" is a failure; otherwise a new one is made.
      if (res.status !== 404) throw new Error(res.body.error?.message ?? `Microsoft returned ${res.status}`);
    }
    const res = await this.request("POST", SUBSCRIPTIONS, access, {
      ...WATCHED[connection.signal],
      notificationUrl: this.pushUrl,
      lifecycleNotificationUrl: this.pushUrl,
      clientState: this.ticket(connection.id),
      expirationDateTime,
    });
    if (!res.ok) throw new Error(res.body.error?.message ?? `Microsoft returned ${res.status}`);
    return { id: res.body.id as string, expires };
  }

  protected async unwatch(id: string, access: string) {
    await this.request("DELETE", `${SUBSCRIPTIONS}/${encodeURIComponent(id)}`, access);
  }

  /** Pushes from Microsoft. Anyone can post to the address, so each must carry our ticket. */
  receive(notifications: Notification[]) {
    for (const notification of notifications.slice(0, 100)) {
      const id = this.connectionIn(notification?.clientState);
      if (!id) continue;
      const { lifecycleEvent } = notification;
      const removed = lifecycleEvent === "subscriptionRemoved";
      const renew = removed || lifecycleEvent === "reauthorizationRequired";
      // Marked as due, so the read that follows renews or replaces the subscription.
      this.readSoon(id, renew ? () => this.db.query(
        `update connections set push_expires_at = null${removed ? ", subscription_id = null" : ""} where id = $1`,
        [id],
      ) : undefined);
    }
  }

  protected async pull(connection: Connection, access: string) {
    const mail = connection.signal === "outlook_email";
    // A calendar cursor covers a fixed range of dates, so start a new range once a week.
    const stale = !mail && (!connection.expires_at || new Date(connection.expires_at).getTime() < Date.now());
    let url = connection.sync_cursor && !stale ? connection.sync_cursor : await this.firstUrl(connection, mail);
    let restarted = false;

    const prefer = ['IdType="ImmutableId"', "odata.maxpagesize=50"];
    prefer.push(mail ? 'outlook.body-content-type="text"' : 'outlook.timezone="UTC"');

    const masters = new Set<string>();
    const unseenMasters = new Set<string>();

    for (;;) {
      // The access token is only ever sent to Microsoft Graph.
      if (!url.startsWith("https://graph.microsoft.com/")) throw new Error("Unexpected sync address");
      const { ok, status, body } = await this.get(connection, url, access, { prefer: prefer.join(", ") });
      const expired = status === 410 || /syncstate|resync/i.test(body.error?.code ?? "");
      if (expired && !restarted) {
        restarted = true;
        url = await this.firstUrl(connection, mail);
        continue;
      }
      if (!ok) throw new Error(body.error?.message ?? `Microsoft returned ${status}`);

      for (const entry of (body.value ?? []) as Entry[]) {
        if (mail) await this.storeMessage(connection, entry);
        else if (entry.type === "occurrence") unseenMasters.add(entry.seriesMasterId ?? "");
        else {
          if (entry.type === "seriesMaster") masters.add(entry.id);
          await this.storeEvent(connection, entry);
        }
      }

      const next: string | undefined = body["@odata.nextLink"];
      if (!next) {
        await this.storeSeries(connection, access, [...unseenMasters].filter((id) => id && !masters.has(id)));
        return this.saveCursor(connection, body["@odata.deltaLink"] ?? null);
      }
      url = next;
      // Saving each page means a large mailbox resumes where it stopped after a failure.
      if (mail) await this.saveCursor(connection, url);
    }
  }

  private async firstUrl(connection: Connection, mail: boolean) {
    if (mail) {
      const since = new Date(Date.now() - DAY).toISOString();
      const params = new URLSearchParams({
        changeType: "created",
        $select: "subject,from,receivedDateTime,bodyPreview,body",
        $filter: `receivedDateTime ge ${since}`,
      });
      return `${GRAPH}/mailFolders/inbox/messages/delta?${params}`;
    }
    await this.db.query("update connections set expires_at = $2 where id = $1", [
      connection.id,
      new Date(Date.now() + 7 * DAY),
    ]);
    const params = new URLSearchParams({
      startDateTime: new Date(Date.now() - DAY).toISOString(),
      endDateTime: new Date(Date.now() + 180 * DAY).toISOString(),
    });
    return `${GRAPH}/calendarView/delta?${params}`;
  }

  private async storeMessage(connection: Connection, message: Entry) {
    // A message moved or deleted later stays in the feed: it was received.
    if (message["@removed"]) return;
    const sender = message.from?.emailAddress;
    await captureItem(
      this.db,
      connection.user_id,
      connection.signal,
      {
        sourceId: message.id,
        kind: "email",
        title: message.subject || "(No subject)",
        snippet: [sender?.name || sender?.address, message.bodyPreview].filter(Boolean).join(" · "),
        // The whole message text. Attachments are not downloaded.
        body: emailText(message.body),
        occurredAt: message.receivedDateTime,
      },
      // Lets a re-read fill in text for mail that was captured with only a preview.
      { update: true },
    );
  }

  private async storeEvent(connection: Connection, event: Entry) {
    if (event["@removed"]) return this.markCancelled(connection, event.id);
    const repeats = event.type === "seriesMaster";
    const start = event.start?.dateTime; // In UTC, without the "Z".
    await captureItem(
      this.db,
      connection.user_id,
      connection.signal,
      {
        sourceId: event.id,
        kind: "calendar_event",
        title: `${event.isCancelled ? "Cancelled: " : ""}${event.subject || "(No title)"}`,
        snippet: [
          repeats ? "Repeating event" : "",
          event.isAllDay && start ? `All day on ${start.slice(0, 10)}` : "",
          event.location?.displayName ?? "",
        ].filter(Boolean).join(" · "),
        startsAt: repeats || event.isAllDay || !start ? undefined : `${start.replace(/Z$/, "")}Z`,
        occurredAt: event.lastModifiedDateTime,
      },
      { update: true },
    );
  }

  /** Occurrences carry few details, so fetch any series the changes did not include. */
  private async storeSeries(connection: Connection, access: string, ids: string[]) {
    for (const id of ids) {
      const { ok, body } = await this.get(connection, `${GRAPH}/events/${encodeURIComponent(id)}`, access, {
        prefer: 'IdType="ImmutableId", outlook.timezone="UTC"',
      });
      if (ok) await this.storeEvent(connection, { ...body, type: "seriesMaster" });
    }
  }
}
