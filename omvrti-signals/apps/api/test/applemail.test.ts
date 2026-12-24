// Exercises Apple Mail against a small IMAP server, through the real mail libraries.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:net";
import { after, before, test } from "node:test";
import { buildApp } from "../src/app.js";
import { AppleMail } from "../src/connectors/applemail.js";
import { openDb, type Db } from "../src/db.js";

const PASSWORD = "abcdefghijklmnop";
const mailbox = { password: PASSWORD, logins: [] as string[], messages: [] as { uid: number; raw: string }[] };

const mail = (uid: number, subject: string, text: string) => ({
  uid,
  raw: [
    "From: Asha Rao <asha@example.com>",
    "To: me@icloud.com",
    `Subject: ${subject}`,
    "MIME-Version: 1.0",
    'Content-Type: text/html; charset="utf-8"',
    "",
    `<html><style>p{}</style><p>${text}</p><p>Second line</p></html>`,
  ].join("\r\n"),
});

/** Just enough IMAP for one signed-in read of the inbox. */
function imapServer(): Server {
  return createServer((socket) => {
    let buffer = "";
    socket.write("* OK [CAPABILITY IMAP4rev1] ready\r\n");
    socket.on("data", (data) => {
      buffer += data.toString("latin1");
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const [tag, ...words] = line.split(" ");
        const command = words.join(" ");
        const ok = (text = "done") => socket.write(`${tag} OK ${text}\r\n`);
        const upper = command.toUpperCase();
        if (upper.startsWith("LOGIN")) {
          const [, user, pass] = command.replaceAll('"', "").split(" ");
          mailbox.logins.push(user);
          // This account signs in with the name part only, as some iCloud accounts do.
          if (user === "me" && pass === mailbox.password) ok("[CAPABILITY IMAP4rev1] signed in");
          else socket.write(`${tag} NO [AUTHENTICATIONFAILED] wrong\r\n`);
        } else if (upper.startsWith("CAPABILITY")) {
          socket.write("* CAPABILITY IMAP4rev1\r\n");
          ok();
        } else if (upper.startsWith("LIST")) {
          socket.write('* LIST (\\HasNoChildren) "/" "INBOX"\r\n');
          ok();
        } else if (upper.startsWith("SELECT") || upper.startsWith("EXAMINE")) {
          const next = Math.max(0, ...mailbox.messages.map((m) => m.uid)) + 1;
          socket.write(`* ${mailbox.messages.length} EXISTS\r\n* OK [UIDVALIDITY 7] ok\r\n* OK [UIDNEXT ${next}] ok\r\n`);
          ok("[READ-ONLY] opened");
        } else if (upper.startsWith("UID SEARCH")) {
          const from = Number(upper.match(/UID (\d+):\*/)?.[1] ?? 0);
          const newest = mailbox.messages.at(-1)?.uid;
          // "n:*" includes the newest message even when it is below n.
          const uids = mailbox.messages.map((m) => m.uid).filter((u) => u >= from || u === newest);
          socket.write(`* SEARCH ${uids.join(" ")}\r\n`);
          ok();
        } else if (upper.startsWith("UID FETCH")) {
          const uid = Number(command.split(" ")[2]);
          const index = mailbox.messages.findIndex((m) => m.uid === uid);
          const raw = Buffer.from(mailbox.messages[index].raw);
          socket.write(`* ${index + 1} FETCH (UID ${uid} INTERNALDATE "${imapDate(new Date())}" BODY[]<0> {${raw.length}}\r\n`);
          socket.write(raw);
          socket.write(")\r\n");
          ok();
        } else if (upper.startsWith("LOGOUT")) {
          socket.write("* BYE\r\n");
          ok();
          socket.end();
        } else ok();
      }
    });
    socket.on("error", () => {});
  });
}
const imapDate = (d: Date) => {
  const month = d.toUTCString().slice(8, 11);
  return `${String(d.getUTCDate()).padStart(2, "0")}-${month}-${d.getUTCFullYear()} ${d.toISOString().slice(11, 19)} +0000`;
};

let db: Db;
let server: Server;
let connector: AppleMail;
let app: Awaited<ReturnType<typeof buildApp>>;

before(async () => {
  db = await openDb(process.env.TEST_DATABASE_URL);
  server = imapServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  connector = new AppleMail(db, Buffer.alloc(32, 9), { host: "127.0.0.1", port, secure: false }, 0);
  app = await buildApp({ db, jwtSecret: "s".repeat(40), connectors: [connector], appUrl: "http://web" });
});
after(async () => {
  await app.close();
  await db.close();
  server.close();
});

const call = (method: "GET" | "POST", url: string, token?: string, payload?: object) =>
  app.inject({ method, url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
const register = async (email: string): Promise<string> =>
  (await call("POST", "/api/v1/auth/register", undefined, { email, password: "test-password-1" })).json().token;
const feed = async (token: string) => (await call("GET", "/api/v1/items", token)).json().items;
const sync = () => connector.syncAll((error) => assert.fail(String(error)));

test("Apple Mail: password check, full text, new mail only, revoked password, disconnect", async () => {
  const token = await register("apple-mail@example.com");
  assert.deepEqual((await call("POST", "/api/v1/signals/apple_mail/connect", token)).json(), { needsPassword: true });

  const credentials = (password: string) =>
    call("POST", "/api/v1/signals/apple_mail/credentials", token, { email: "me@icloud.com", password });
  const wrong = await credentials("not-the-password");
  assert.equal(wrong.statusCode, 400);
  assert.doesNotMatch(wrong.body, /not-the-password/);

  mailbox.messages = [mail(1, "Itinerary", "Flight AI 101")];
  assert.deepEqual((await credentials("abcd efgh ijkl mnop")).json(), { status: "connected", warning: null });
  assert.deepEqual(mailbox.logins.slice(-3), ["me@icloud.com", "me", "me"]);
  const [first] = await feed(token);
  assert.equal(first.title, "Itinerary");
  assert.equal(first.snippet, "Asha Rao · Flight AI 101 Second line");
  assert.equal((await call("GET", `/api/v1/items/${first.id}`, token)).json().body, "Flight AI 101\nSecond line");
  const [row] = await db.query("select encrypted_token from connections where signal = 'apple_mail'");
  assert.ok(!row.encrypted_token.includes(PASSWORD));

  await sync();
  assert.equal((await feed(token)).length, 1);
  mailbox.messages.push(mail(2, "Hotel", "Booked"));
  await sync();
  assert.deepEqual((await feed(token)).map((i: any) => i.title).sort(), ["Hotel", "Itinerary"]);

  mailbox.password = "revoked";
  await sync();
  const signals = (await call("GET", "/api/v1/signals", token)).json();
  assert.equal(signals.find((s: any) => s.id === "apple_mail").status, "needs_reconnect");

  mailbox.password = PASSWORD;
  await credentials(PASSWORD);
  await call("POST", "/api/v1/signals/apple_mail/disconnect", token, { deleteData: true });
  const [after] = await db.query("select encrypted_token, sync_cursor from connections where signal = 'apple_mail'");
  assert.deepEqual([after.encrypted_token, after.sync_cursor], [null, null]);
  assert.equal((await feed(token)).length, 0);
});

test("Apple Mail: attachments are saved with their email", async () => {
  const token = await register("apple-files@example.com");
  mailbox.password = PASSWORD;
  mailbox.messages = [{
    uid: 1,
    raw: [
      "From: Asha Rao <asha@example.com>", "To: me@icloud.com", "Subject: Ticket", "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="b"', "",
      "--b", "Content-Type: text/plain", "", "Ticket attached",
      "--b", 'Content-Type: application/pdf; name="ticket.pdf"', 'Content-Disposition: attachment; filename="ticket.pdf"',
      "Content-Transfer-Encoding: base64", "", Buffer.from("%PDF-ticket").toString("base64"),
      "--b--", "",
    ].join("\r\n"),
  }];
  await call("POST", "/api/v1/signals/apple_mail/credentials", token, { email: "me@icloud.com", password: PASSWORD });
  const [item] = await feed(token);
  assert.deepEqual(item.attachments.map((a: any) => [a.name, a.size, a.saved]), [["ticket.pdf", 11, true]]);
  const file = await call("GET", `/api/v1/items/${item.id}/attachments/${item.attachments[0].id}`, token);
  assert.equal(file.body, "%PDF-ticket");
  await call("POST", "/api/v1/signals/apple_mail/disconnect", token, { deleteData: true });
});
