// Exercises the Outlook connector against a simulated Microsoft.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { buildApp } from "../src/app.js";
import { MicrosoftOutlook } from "../src/connectors/microsoft.js";
import { emailText } from "../src/text.js";
import { openDb, type Db } from "../src/db.js";

const GRAPH = "https://graph.microsoft.com/v1.0/me";
const ms = {
  refreshTokensSeen: [] as string[],
  issued: 0,
  requests: [] as URL[],
  pages: [] as { status?: number; body: object }[],
  refuse: "",
  files: [] as Record<string, unknown>[],
  subscriptions: [] as { method: string; url: string; body?: any }[],
};

const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
  const url = new URL(input);
  if (url.host === "login.microsoftonline.com") {
    const form = init!.body as URLSearchParams;
    if (ms.refuse) return Response.json({ error: "invalid_client", error_description: ms.refuse }, { status: 401 });
    if (form.get("refresh_token")) ms.refreshTokensSeen.push(form.get("refresh_token")!);
    const scope = form.get("scope")!.replace("offline_access ", "");
    // expires_in 0 forces a refresh on every sync.
    return Response.json({ access_token: "a", refresh_token: `r${++ms.issued}`, expires_in: 0, scope });
  }
  if (url.pathname.startsWith("/v1.0/subscriptions")) {
    const method = init!.method!;
    ms.subscriptions.push({ method, url: url.pathname, body: init!.body && JSON.parse(init!.body as string) });
    if (method === "DELETE") return new Response(null, { status: 204 });
    return Response.json({ id: `sub${ms.subscriptions.length}` }, { status: method === "POST" ? 201 : 200 });
  }
  const file = url.pathname.match(/\/messages\/[^/]+\/attachments(?:\/([^/]+))?$/);
  if (file) {
    if (!file[1]) return Response.json({ value: ms.files.map(({ contentBytes, ...listed }) => listed) });
    return Response.json(ms.files.find((f) => f.id === file[1]));
  }
  ms.requests.push(url);
  const page = ms.pages.shift() ?? { body: { value: [], "@odata.deltaLink": `${GRAPH}/delta?t=same` } };
  return Response.json(page.body, { status: page.status ?? 200 });
}) as typeof fetch;

const config = { clientId: "id", clientSecret: "secret", redirectUri: "http://x/cb", key: Buffer.alloc(32, 9) };
let db: Db;
let connector: MicrosoftOutlook;
let app: Awaited<ReturnType<typeof buildApp>>;

before(async () => {
  db = await openDb(process.env.TEST_DATABASE_URL);
  connector = new MicrosoftOutlook(db, config, fakeFetch);
  app = await buildApp({ db, jwtSecret: "s".repeat(40), connectors: [connector], appUrl: "http://web" });
});
after(async () => {
  await app.close();
  await db.close();
});

const call = (method: "GET" | "POST", url: string, token?: string, payload?: object) =>
  app.inject({ method, url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
const register = async (email: string): Promise<string> =>
  (await call("POST", "/api/v1/auth/register", undefined, { email, password: "test-password-1" })).json().token;
const connect = async (token: string, signal: string) => {
  const res = await call("POST", `/api/v1/signals/${signal}/connect`, token);
  const state = new URL(res.json().authUrl).searchParams.get("state")!;
  return call("POST", "/api/v1/oauth/microsoft/complete", token, { code: "c", state });
};
const feed = async (token: string) => (await call("GET", "/api/v1/items", token)).json().items;
const syncAll = () => connector.syncAll((error) => assert.fail(String(error)));

test("Outlook email: pages, new mail, token replacement, expired cursor", async () => {
  const token = await register("m@example.com");
  const mail = (id: string, subject: string) => ({
    id, subject, receivedDateTime: new Date().toISOString(), bodyPreview: "preview", body: { contentType: "text", content: `${subject}: the whole message\r\nwith a second line` },
    from: { emailAddress: { name: "Asha" } },
  });
  ms.pages = [
    { body: { value: [mail("m1", "First")], "@odata.nextLink": `${GRAPH}/delta?p=2` } },
    { body: { value: [mail("m2", "Second")], "@odata.deltaLink": `${GRAPH}/delta?t=1` } },
  ];
  assert.deepEqual((await connect(token, "outlook_email")).json(), { status: "connected", warning: null });
  assert.match(ms.requests[0].pathname, /mailFolders\/inbox\/messages\/delta$/);
  assert.equal(ms.requests[0].searchParams.get("changeType"), "created");
  assert.equal((await feed(token)).length, 2);
  assert.equal((await feed(token))[0].snippet, "Asha · preview");

  // The list leaves the full text out; one item returns it, to its owner only.
  assert.ok(ms.requests[0].searchParams.get("$select")!.split(",").includes("body"));
  const [newest] = await feed(token);
  assert.equal(newest.has_body, true);
  assert.equal(newest.body, undefined);
  const full = (await call("GET", `/api/v1/items/${newest.id}`, token)).json();
  assert.match(full.body, /the whole message\r\nwith a second line$/);
  const stranger = await register("m2@example.com");
  assert.equal((await call("GET", `/api/v1/items/${newest.id}`, stranger)).statusCode, 404);
  assert.equal((await call("GET", "/api/v1/items/not-an-id", token)).statusCode, 404);

  ms.pages = [{ body: { value: [mail("m2", "Second"), { id: "m1", "@removed": {} }], "@odata.deltaLink": `${GRAPH}/delta?t=2` } }];
  await syncAll();
  assert.equal(ms.requests.at(-1)!.search, "?t=1");
  assert.equal((await feed(token)).length, 2);
  // The second refresh used the replacement token, not the original one.
  assert.deepEqual(ms.refreshTokensSeen, ["r1", "r2"]);

  ms.pages = [
    { status: 410, body: { error: { code: "syncStateNotFound" } } },
    { body: { value: [mail("m3", "Third")], "@odata.deltaLink": `${GRAPH}/delta?t=3` } },
  ];
  await syncAll();
  assert.ok(ms.requests.at(-1)!.searchParams.has("$filter"));
  assert.equal((await feed(token)).length, 3);

  // A cursor pointing anywhere else never receives the access token.
  await db.query("update connections set sync_cursor = 'https://example.com/x' where signal = 'outlook_email'");
  const errors: unknown[] = [];
  const count = ms.requests.length;
  await connector.syncAll((e) => errors.push(e));
  assert.equal(errors.length, 1);
  assert.equal(ms.requests.length, count);

  await call("POST", "/api/v1/signals/outlook_email/disconnect", token, { deleteData: true });
  assert.equal((await feed(token)).length, 0);
});

test("Outlook Calendar: single, repeating, all-day, cancelled and removed events", async () => {
  const token = await register("n@example.com");
  const start = { dateTime: "2026-12-24T10:00:00.0000000" };
  ms.requests = [];
  ms.pages = [
    {
      body: {
        value: [
          { id: "e1", type: "singleInstance", subject: "Review", start, location: { displayName: "Room 2" } },
          { id: "e2", type: "singleInstance", subject: "Holiday", start, isAllDay: true },
          { id: "o1", type: "occurrence", seriesMasterId: "series", start },
        ],
        "@odata.deltaLink": `${GRAPH}/delta?t=cal`,
      },
    },
    { body: { id: "series", subject: "Stand-up", start } },
  ];
  assert.equal((await connect(token, "outlook_calendar")).statusCode, 200);
  assert.match(ms.requests[0].pathname, /calendarView\/delta$/);
  const items: any[] = await feed(token);
  assert.deepEqual(items.map((i) => i.title).sort(), ["Holiday", "Review", "Stand-up"]);
  const review = items.find((i) => i.title === "Review");
  assert.equal(new Date(review.starts_at).toISOString(), "2026-12-24T10:00:00.000Z");
  assert.equal(items.find((i) => i.title === "Holiday").starts_at, null);
  assert.equal(items.find((i) => i.title === "Stand-up").snippet, "Repeating event");

  ms.pages = [{
    body: {
      value: [{ id: "e1", "@removed": {} }, { id: "e2", type: "singleInstance", subject: "Holiday", isCancelled: true }],
      "@odata.deltaLink": `${GRAPH}/delta?t=cal2`,
    },
  }];
  await syncAll();
  assert.equal(ms.requests.at(-1)!.search, "?t=cal");
  assert.deepEqual(
    (await feed(token)).map((i: any) => i.title).sort(),
    ["Cancelled: Holiday", "Cancelled: Review", "Stand-up"],
  );

  // After a week the date range is renewed with a full sync.
  await db.query("update connections set expires_at = now() - interval '1 day' where signal = 'outlook_calendar'");
  await syncAll();
  assert.ok(ms.requests.at(-1)!.searchParams.has("startDateTime"));
});

test("a refused sign-in shows Microsoft's reason and stores nothing", async () => {
  const token = await register("p@example.com");
  ms.refuse = "AADSTS7000215: Invalid client secret provided.\r\nTrace ID: 123";
  const res = await connect(token, "outlook_email");
  ms.refuse = "";
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().message, "Microsoft sign-in did not complete: AADSTS7000215: Invalid client secret provided.");
  const signals = (await call("GET", "/api/v1/signals", token)).json();
  assert.equal(signals.find((s: any) => s.id === "outlook_email").status, "disconnected");
});

test("a signal without server credentials says so", async () => {
  const token = await register("o@example.com");
  const res = await call("POST", "/api/v1/signals/google_calendar/connect", token);
  assert.equal(res.statusCode, 409);
  assert.match(res.json().message, /not set up/);
});

test("an HTML email body is reduced to its words", () => {
  const html = "<html><head><title>x</title></head><style>p{color:red}</style><!-- note --><p>Gate &amp; seat</p><div>12A<br>Boarding 9:00</div></html>";
  assert.equal(emailText({ contentType: "html", content: html }), "Gate & seat\n12A\nBoarding 9:00");
});

test("Outlook push: subscribes, reads when told, renews, ignores strangers, unsubscribes", async () => {
  const pushed = new MicrosoftOutlook(db, config, fakeFetch);
  pushed.pushUrl = "https://x/api/webhooks/outlook";
  pushed.reportError = (error) => assert.fail(String(error));
  const server = await buildApp({ db, jwtSecret: "s".repeat(40), connectors: [pushed], appUrl: "http://web" });
  const token = (await server.inject({ method: "POST", url: "/api/v1/auth/register", payload: { email: "mpush@example.com", password: "test-password-1" } })).json().token;
  const send = (method: "GET" | "POST", url: string, payload?: object) =>
    server.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
  const notify = async (value: object[]) => {
    const res = await server.inject({ method: "POST", url: "/api/webhooks/outlook", payload: { value } });
    assert.equal(res.statusCode, 202);
    await pushed.pushSettled();
  };

  const check = await server.inject({ method: "POST", url: "/api/webhooks/outlook?validationToken=hello%20there", headers: { "content-type": "text/plain" } });
  assert.equal(check.body, "hello there");

  ms.pages = [];
  ms.subscriptions = [];
  const { authUrl } = (await send("POST", "/api/v1/signals/outlook_email/connect")).json();
  const state = new URL(authUrl).searchParams.get("state")!;
  assert.equal((await send("POST", "/api/v1/oauth/microsoft/complete", { code: "c", state })).json().warning, null);
  const [created] = ms.subscriptions;
  assert.equal(created.method, "POST");
  assert.equal(created.body.resource, "me/mailFolders('inbox')/messages");
  assert.equal(created.body.notificationUrl, "https://x/api/webhooks/outlook");
  const clientState: string = created.body.clientState;
  assert.ok(clientState.length <= 128);

  const mail = { id: "p1", subject: "Pushed", receivedDateTime: new Date().toISOString(), body: { contentType: "text", content: "hi" } };
  ms.pages = [{ body: { value: [mail], "@odata.deltaLink": `${GRAPH}/delta?t=p` } }];
  const reads = ms.requests.length;
  await notify([{ clientState: clientState + "x" }, { clientState: "nonsense" }]);
  assert.equal(ms.requests.length, reads);
  await notify([{ clientState }]);
  const items = (await send("GET", "/api/v1/items")).json().items;
  assert.deepEqual(items.map((i: any) => i.title), ["Pushed"]);
  assert.equal(ms.subscriptions.length, 1, "an unexpired subscription is kept");

  await notify([{ clientState, lifecycleEvent: "reauthorizationRequired" }]);
  assert.equal(ms.subscriptions.at(-1)!.method, "PATCH");
  await notify([{ clientState, lifecycleEvent: "subscriptionRemoved" }]);
  assert.equal(ms.subscriptions.at(-1)!.method, "POST");

  await send("POST", "/api/v1/signals/outlook_email/disconnect", {});
  assert.equal(ms.subscriptions.at(-1)!.method, "DELETE");
  assert.match(ms.subscriptions.at(-1)!.url, /sub3$/);
  await server.close();
});

test("Outlook attachments: saved for the owner only, big ones listed, gone when deleted", async () => {
  const token = await register("files@example.com");
  const stranger = await register("files2@example.com");
  const bytes = Buffer.from([0, 1, 2, 255, 60, 115]);
  const file = (id: string, name: string, extra: object = {}) => ({
    "@odata.type": "#microsoft.graph.fileAttachment", id, name, contentType: "text/html", size: bytes.length,
    isInline: false, contentBytes: bytes.toString("base64"), ...extra,
  });
  ms.files = [
    file("a1", "Trip plan (v2).html"),
    file("a2", "logo.png", { isInline: true }),
    file("a3", "video.mp4", { size: 40 * 1024 * 1024 }),
    file("a4", "Forwarded email", { "@odata.type": "#microsoft.graph.itemAttachment" }),
  ];
  const mail = (id: string) => ({ id, subject: id, hasAttachments: true, receivedDateTime: new Date().toISOString(), body: { contentType: "text", content: "see attached" } });
  ms.pages = [{ body: { value: [mail("with-files")], "@odata.deltaLink": `${GRAPH}/delta?t=f` } }];
  assert.deepEqual((await connect(token, "outlook_email")).json(), { status: "connected", warning: null });

  const [item] = await feed(token);
  assert.deepEqual(item.attachments.map((a: any) => [a.name, a.saved]), [
    ["Trip plan (v2).html", true], ["video.mp4", false], ["Forwarded email", false],
  ]);
  assert.doesNotMatch(JSON.stringify(item), new RegExp(bytes.toString("base64")));
  const path = `/api/v1/items/${item.id}/attachments/${item.attachments[0].id}`;
  const download = await call("GET", path, token);
  assert.equal(download.statusCode, 200);
  assert.deepEqual(download.rawPayload, bytes);
  assert.equal(download.headers["content-type"], "application/octet-stream");
  assert.equal(download.headers["content-disposition"], "attachment; filename*=UTF-8''Trip%20plan%20%28v2%29.html");
  assert.equal((await call("GET", path, stranger)).statusCode, 404);
  assert.equal((await call("GET", path)).statusCode, 401);
  assert.equal((await call("GET", `/api/v1/items/${item.id}/attachments/${item.attachments[1].id}`, token)).statusCode, 404);

  // Once saved files reach the limit, new ones are listed by name only.
  const [{ id }] = await db.query<{ id: string }>(
    "insert into attachments (item_id, position, name, content_type, size, content) values ($1, 99, 'full', '', $2, $3) returning id",
    [item.id, 500 * 1024 * 1024, Buffer.from("x")],
  );
  ms.files = [file("b1", "after-the-limit.txt")];
  ms.pages = [{ body: { value: [mail("later")], "@odata.deltaLink": `${GRAPH}/delta?t=g` } }];
  await syncAll();
  const later = (await feed(token)).find((i: any) => i.title === "later");
  assert.deepEqual(later.attachments.map((a: any) => a.saved), [false]);
  await db.query("delete from attachments where id = $1", [id]);

  await call("POST", "/api/v1/signals/outlook_email/disconnect", token, { deleteData: true });
  const [{ count }] = await db.query<any>("select count(*) as count from attachments");
  assert.equal(Number(count), 0, "deleting the email deletes its files");
});
