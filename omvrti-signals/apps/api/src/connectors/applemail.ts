// Apple Mail through iCloud's IMAP server. Apple offers no OAuth for mail, so the user
// gives an app-specific password, which is stored encrypted and can be revoked at Apple.
import { ImapFlow, type ImapFlowOptions } from "imapflow";
import PostalMime from "postal-mime";
import { AppError, audit, captureItem } from "../core.js";
import type { Db } from "../db.js";
import { decrypt, encrypt } from "../security.js";
import { emailText } from "../text.js";

const SIGNAL = "apple_mail";
const DAY = 24 * 3600_000;
/** iCloud is not asked more often than this. */
const INTERVAL = 60_000;
/** iCloud takes messages up to 20 MB, about 28 MB once encoded. A cut download still keeps the text. */
const MAX_DOWNLOAD = 30 * 1024 * 1024;
const BATCH = 50;

type Cursor = { uidValidity: string; lastUid: number };
type Row = { id: string; user_id: string; encrypted_token: string; sync_cursor: string | null };
type Login = { user: string; pass: string };

export class AppleMail {
  readonly provider = "apple";
  readonly signals = [SIGNAL];
  private running = new Set<string>();
  private checked = new Map<string, number>();

  constructor(
    private db: Db,
    /** 32 bytes; encrypts the stored password. */
    private key: Buffer,
    private server: Partial<ImapFlowOptions> = { host: "imap.mail.me.com", port: 993, secure: true },
    private interval = INTERVAL,
  ) {}

  /** Checks the password by signing in, stores it encrypted and reads the past day. */
  async connectPassword(userId: string, email: string, password: string) {
    // Apple shows app-specific passwords in groups; spaces typed by hand are not part of it.
    const pass = password.replace(/\s/g, "");
    let login: Login | undefined;
    // Apple accepts the full address for some accounts and only the name part for others.
    for (const user of [email.trim(), email.trim().split("@")[0]]) {
      try {
        const client = await this.open({ user, pass });
        await client.logout().catch(() => {});
        login = { user, pass };
        break;
      } catch (error) {
        if (!(error as { authenticationFailed?: boolean }).authenticationFailed) {
          throw new AppError(502, "Could not reach iCloud Mail. Try again in a minute.");
        }
      }
    }
    if (!login) {
      throw new AppError(400, "iCloud did not accept that address and password. Use an app-specific password, not your Apple Account password.");
    }

    const [{ id }] = await this.db.query<{ id: string }>(
      `insert into connections (user_id, signal, status, encrypted_token)
       values ($1, $2, 'connected', $3)
       on conflict (user_id, signal) do update
       set status = 'connected', encrypted_token = $3, sync_cursor = null, updated_at = now()
       returning id`,
      [userId, SIGNAL, encrypt(JSON.stringify(login), this.key, userId)],
    );
    await audit(this.db, userId, `connect:${SIGNAL}`);
    this.checked.delete(id);
    try {
      await this.sync(id);
      return { status: "connected", warning: null };
    } catch (error) {
      return { status: "connected", warning: `Connected, but the first sync failed: ${(error as Error).message}` };
    }
  }

  async sync(connectionId: string) {
    if (this.running.has(connectionId)) return;
    if (Date.now() - (this.checked.get(connectionId) ?? 0) < this.interval) return;
    this.running.add(connectionId);
    this.checked.set(connectionId, Date.now());
    try {
      const [row] = await this.db.query<Row>(
        `select id, user_id, encrypted_token, sync_cursor from connections
         where id = $1 and signal = $2 and status = 'connected'`,
        [connectionId, SIGNAL],
      );
      if (!row) return;
      let client: ImapFlow;
      try {
        client = await this.open(JSON.parse(decrypt(row.encrypted_token, this.key, row.user_id)));
      } catch (error) {
        if (!(error as { authenticationFailed?: boolean }).authenticationFailed) throw error;
        // The password was revoked at Apple.
        await this.db.query(
          "update connections set status = 'needs_reconnect', encrypted_token = null where id = $1 and encrypted_token = $2",
          [row.id, row.encrypted_token],
        );
        return;
      }
      try {
        await this.pull(client, row);
      } finally {
        await client.logout().catch(() => {});
      }
    } finally {
      this.running.delete(connectionId);
    }
  }

  async syncAll(onError: (error: unknown) => void) {
    const rows = await this.db.query<{ id: string }>(
      "select id from connections where signal = $1 and status = 'connected'",
      [SIGNAL],
    );
    for (const { id } of rows) await this.sync(id).catch(onError);
  }

  /** Apple has no way for an app to withdraw its own password; disconnect just erases it. */
  async revoke() {}

  private async open(auth: Login) {
    const client = new ImapFlow({
      ...(this.server as ImapFlowOptions),
      auth,
      logger: false,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
    });
    // Without a listener, a dropped connection would stop the whole server.
    client.on("error", () => {});
    try {
      await client.connect();
    } catch (error) {
      client.close();
      throw error;
    }
    return client;
  }

  private async pull(client: ImapFlow, row: Row) {
    const box = await client.mailboxOpen("INBOX", { readOnly: true });
    const uidValidity = String(box.uidValidity);
    const saved: Cursor | null = row.sync_cursor ? JSON.parse(row.sync_cursor) : null;
    const resume = saved?.uidValidity === uidValidity ? saved : null;

    const found = await client.search(
      resume ? { uid: `${resume.lastUid + 1}:*` } : { since: new Date(Date.now() - DAY) },
      { uid: true },
    );
    // "n:*" also returns the newest message when nothing is newer, so filter again.
    const uids = (found || []).filter((uid) => uid > (resume?.lastUid ?? 0)).sort((a, b) => a - b).slice(0, BATCH);

    // With nothing in the past day, remember where the mailbox ends now.
    let lastUid = resume?.lastUid ?? (uids.length ? 0 : box.uidNext - 1);
    for (const uid of uids) {
      const message = await client.fetchOne(
        String(uid),
        { source: { maxLength: MAX_DOWNLOAD }, size: true, internalDate: true },
        { uid: true },
      );
      if (message && message.source) {
        const cut = (message.size ?? 0) > MAX_DOWNLOAD;
        await this.store(row, uidValidity, uid, message.source, message.internalDate, cut);
      }
      lastUid = uid;
      // Saved per message, so a failure resumes where it stopped.
      await this.save(row, { uidValidity, lastUid });
    }
    await this.save(row, { uidValidity, lastUid });
  }

  private async store(row: Row, uidValidity: string, uid: number, source: Buffer, received?: Date | string, cut = false) {
    // A message that cannot be parsed is listed as such, so it does not block the ones after it.
    const mail = await PostalMime.parse(source).catch(() => ({ subject: "(This email could not be read)", text: "", html: "", from: undefined, attachments: [] }));
    // "related" files are pictures inside the message, such as signature logos.
    const attachments = (mail.attachments ?? []).filter((file) => !file.related).map((file, i, all) => {
      const content = Buffer.from(file.content as ArrayBuffer);
      // In a cut download the last file is incomplete, so it is only listed.
      const whole = !(cut && i === all.length - 1);
      return { name: file.filename ?? "attachment", contentType: file.mimeType, size: content.length, content: whole ? content : undefined };
    });
    const body = mail.text?.trim() || emailText({ contentType: "html", content: mail.html ?? "" });
    const sender = mail.from?.name || mail.from?.address;
    await captureItem(
      this.db,
      row.user_id,
      SIGNAL,
      {
        sourceId: `${uidValidity}:${uid}`,
        kind: "email",
        title: mail.subject || "(No subject)",
        snippet: [sender, body.replace(/\s+/g, " ").slice(0, 250)].filter(Boolean).join(" · "),
        body,
        attachments,
        occurredAt: received ? new Date(received).toISOString() : undefined,
      },
      { update: true },
    );
  }

  private async save(row: Row, cursor: Cursor) {
    await this.db.query(
      "update connections set sync_cursor = $2, updated_at = now() where id = $1 and encrypted_token = $3",
      [row.id, JSON.stringify(cursor), row.encrypted_token],
    );
  }
}
