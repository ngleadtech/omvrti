// Exercises Teams chat capture against a simulated Microsoft, including the webhook calls.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { buildApp } from "../src/app.js";
import { MicrosoftOutlook } from "../src/connectors/microsoft.js";
import { plainText, TeamsChat } from "../src/connectors/teams.js";
import { openDb, type Db } from "../src/db.js";

const HOOK = "https://app.example/api/webhooks/teams";
const now = () => new Date().toISOString();
const message = (id: string, html: string, from = "Asha", createdDateTime = now()) => ({
  id, messageType: "message", createdDateTime,
  from: { user: { id: from, displayName: from } },
  body: { contentType: "html", content: html },
});

const ms = {
  calls: [] as string[],
  subscriptions: [] as any[],
  validated: "",
  history: [] as object[],
  one: {} as Record<string, object>,
  failSubscribe: "",
};

const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
  const url = new URL(input);
  const method = init?.method ?? "GET";
  if (url.host === "login.microsoftonline.com") {
    const form = init!.body as URLSearchParams;
    return Response.json({
      access_token: "a", refresh_token: "r", expires_in: 3600, scope: form.get("scope")!.replace("offline_access ", ""),
    });
  }
  assert.equal(url.host, "graph.microsoft.com");
  const path = decodeURIComponent(url.pathname.replace("/v1.0", ""));
  ms.calls.push(`${method} ${path}`);

  if (path === "/me") return Response.json({ id: "me-id" });
  if (path === "/subscriptions" && method === "POST") {
    if (ms.failSubscribe) return Response.json({ error: { message: ms.failSubscribe } }, { status: 400 });
    const body = JSON.parse(init!.body as string);
    // As Microsoft does, check the webhook before accepting the subscription.
    const check = await app.inject({
      method: "POST", url: "/api/webhooks/teams?validationToken=abc%20123",
      headers: { "content-type": "text/plain; charset=utf-8" }, payload: "",
    });
    ms.validated = check.body;
    const made = { id: `sub-${ms.subscriptions.length + 1}`, ...body };
    ms.subscriptions.push(made);
    return Response.json(made, { status: 201 });
  }
  if (path.startsWith("/subscriptions/")) return new Response(method === "DELETE" ? null : "{}", { status: method === "DELETE" ? 204 : 200 });
  if (path === "/me/chats") {
    return Response.json({ value: [
      { id: "19:a@thread.v2", lastMessagePreview: { createdDateTime: now() } },
      { id: "19:old@thread.v2", lastMessagePreview: { createdDateTime: "2020-01-01T00:00:00Z" } },
    ] });
  }
  if (path === "/me/chats/19:a@thread.v2/messages") return Response.json({ value: ms.history });
  if (path.startsWith("/me/chats/19:a@thread.v2/messages/")) return Response.json(ms.one[path.split("/").at(-1)!]);
  if (path === "/chats/19:a@thread.v2") {
    return Response.json({ topic: null, members: [{ userId: "me-id", displayName: "Me" }, { userId: "Asha", displayName: "Asha" }] });
  }
  return Response.json({ error: { message: `unexpected ${path}` } }, { status: 404 });
}) as typeof fetch;

const config = { clientId: "id", clientSecret: "secret", redirectUri: "http://x/cb", key: Buffer.alloc(32, 9) };
let db: Db;
let teams: TeamsChat;
let app: Awaited<ReturnType<typeof buildApp>>;
const errors: unknown[] = [];

before(async () => {
  db = await openDb(process.env.TEST_DATABASE_URL);
  teams = new TeamsChat(db, config, HOOK, fakeFetch, (e) => errors.push(e));
  app = await buildApp({
    db, jwtSecret: "s".repeat(40), appUrl: "http://web",
    // Outlook comes first, to check that Teams sign-ins still reach the Teams connector.
    connectors: [new MicrosoftOutlook(db, config, fakeFetch), teams],
  });
});
after(async () => {
  await app.close();
  await db.close();
});

const call = (method: "GET" | "POST", url: string, token?: string, payload?: object) =>
  app.inject({ method, url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
const register = async (email: string): Promise<string> =>
  (await call("POST", "/api/auth/register", undefined, { email, password: "test-password-1" })).json().token;
const connect = async (token: string) => {
  const res = await call("POST", "/api/signals/teams/connect", token);
  const url = new URL(res.json().authUrl);
  assert.match(url.pathname, /^\/organizations\//);
  assert.match(url.searchParams.get("scope")!, /Chat\.Read/);
  return call("POST", "/api/oauth/microsoft/complete", token, { code: "c", state: url.searchParams.get("state")! });
};
const feed = async (token: string) => (await call("GET", "/api/items", token)).json().items;
const notify = async (value: object[]) => {
  const res = await call("POST", "/api/webhooks/teams", undefined, { value });
  assert.equal(res.statusCode, 202);
  await teams.settled();
};
const arrived = (id: string, clientState: string, subscriptionId: string) => ({
  subscriptionId, clientState, resource: `chats('19:a@thread.v2')/messages('${id}')`,
});

test("message text is taken out of Teams HTML", () => {
  assert.equal(plainText("<p>Flight &amp; hotel<br>for <at id=\"0\">Ravi</at>&nbsp;&#8377;5000</p>"), "Flight & hotel for Ravi ₹5000");
  assert.equal(plainText("a <b> c", "text"), "a <b> c");
});

test("Teams chat: subscribes, catches up once, then captures what Microsoft sends", async () => {
  const token = await register("teams-chat@example.com");
  ms.history = [
    message("1", "<p>Hello from the past day</p>"),
    { ...message("2", "joined"), messageType: "systemEventMessage" },
    message("0", "too old", "Asha", "2020-01-01T00:00:00Z"),
  ];
  assert.deepEqual((await connect(token)).json(), { status: "connected", warning: null });
  assert.equal(ms.validated, "abc 123");
  const [sub] = ms.subscriptions;
  assert.equal(sub.resource, "/users/me-id/chats/getAllMessages");
  assert.equal(sub.notificationUrl, HOOK);
  assert.equal(sub.lifecycleNotificationUrl, HOOK);
  assert.ok(Date.parse(sub.expirationDateTime) - Date.now() < 3 * 24 * 3600_000);
  assert.deepEqual((await feed(token)).map((i: any) => [i.title, i.snippet]), [["Chat with Asha", "Asha: Hello from the past day"]]);
  assert.ok(!ms.calls.some((c) => c.includes("19:old")), "quiet chats are not opened");

  // The timer must not read Teams again: Microsoft allows that once a day.
  const before = ms.calls.length;
  await teams.syncAll((e) => assert.fail(String(e)));
  await teams.syncAll((e) => assert.fail(String(e)));
  assert.equal(ms.calls.length, before);

  ms.one = { "3": message("3", "Booked the train", "Asha") };
  await notify([arrived("3", "forged", sub.id), arrived("3", sub.clientState, "sub-unknown")]);
  assert.equal(ms.calls.length, before, "a wrong secret or subscription is ignored");
  await notify([arrived("3", sub.clientState, sub.id), arrived("3", sub.clientState, sub.id)]);
  assert.equal((await feed(token)).length, 2);
  assert.equal((await feed(token))[0].snippet, "Asha: Booked the train");

  // Near expiry the same subscription is renewed; a removed one is made again.
  await db.query("update connections set expires_at = $1 where signal = 'teams'", [new Date(Date.now() + 3600_000)]);
  await teams.syncAll((e) => assert.fail(String(e)));
  assert.equal(ms.calls.at(-1), "PATCH /subscriptions/sub-1");
  await notify([{ subscriptionId: sub.id, clientState: sub.clientState, lifecycleEvent: "subscriptionRemoved" }]);
  assert.equal(ms.subscriptions.length, 2);

  // Disconnecting stops the notifications and ignores any already on the way.
  await call("POST", "/api/signals/teams/disconnect", token, {});
  assert.equal(ms.calls.at(-1), "DELETE /subscriptions/sub-2");
  ms.one = { "4": message("4", "after disconnect") };
  await notify([arrived("4", sub.clientState, "sub-2")]);
  assert.equal((await feed(token)).length, 2);
  assert.deepEqual(errors, []);
});

test("Teams chat: a failed subscription is reported and not retried at once", async () => {
  const token = await register("teams-fail@example.com");
  ms.failSubscribe = "Subscription validation request failed";
  ms.history = [message("9", "<p>Sent before connecting</p>")];
  const res = (await connect(token)).json();
  assert.match(res.warning, /validation request failed/);
  assert.equal((await feed(token)).length, 1);
  const before = ms.calls.length;
  await teams.syncAll((e) => assert.fail(String(e)));
  assert.equal(ms.calls.length, before);
  ms.failSubscribe = "";
});
