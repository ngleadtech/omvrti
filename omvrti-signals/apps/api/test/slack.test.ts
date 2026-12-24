// Exercises the Slack connector against a simulated Slack.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, test } from "node:test";
import { buildApp } from "../src/app.js";
import { SlackMessages } from "../src/connectors/slack.js";
import { openDb, type Db } from "../src/db.js";

const SCOPES =
  "channels:history,groups:history,im:history,mpim:history,channels:read,groups:read,im:read,mpim:read,users:read";
const slack = {
  messages: {} as Record<string, object[]>,
  oldest: [] as string[],
  revoked: 0,
  dead: false,
  scope: SCOPES,
  history: 0,
};
const now = Math.floor(Date.now() / 1000);

const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
  const url = new URL(input);
  const method = url.pathname.split("/").pop()!;
  if (method === "oauth.v2.access") {
    const code = (init!.body as URLSearchParams).get("code");
    const user = code === "c" ? "U1" : code;
    return Response.json({ ok: true, authed_user: { id: user, access_token: `xoxp-${user}`, scope: slack.scope } });
  }
  if (method === "auth.revoke") return slack.revoked++, Response.json({ ok: true });
  if (slack.dead) return Response.json({ ok: false, error: "token_revoked" });
  if (method === "auth.test") {
    const user = String(new Headers(init!.headers).get("authorization")).split("-")[1];
    return Response.json({ ok: true, team_id: "T1", user_id: user });
  }
  if (method === "conversations.info") {
    return Response.json({ ok: true, channel: { id: url.searchParams.get("channel"), name: "new-room" } });
  }
  if (method === "users.info") {
    return Response.json({ ok: true, user: { real_name: url.searchParams.get("user") === "U2" ? "Asha" : "Me", profile: {} } });
  }
  if (method === "users.conversations") {
    const second = url.searchParams.has("cursor");
    return Response.json({
      ok: true,
      channels: second ? [{ id: "D1", is_im: true, user: "U2" }] : [{ id: "C1", name: "travel" }],
      response_metadata: { next_cursor: second ? "" : "page2" },
    });
  }
  const oldest = url.searchParams.get("oldest")!;
  const latest = url.searchParams.get("latest");
  slack.oldest.push(oldest);
  slack.history++;
  const all = slack.messages[url.searchParams.get("channel")!] ?? [];
  const wanted = (m: any) => (latest ? m.ts === latest : Number(m.ts) > Number(oldest));
  return Response.json({ ok: true, messages: all.filter(wanted) });
}) as typeof fetch;

let db: Db;
let connector: SlackMessages;
let app: Awaited<ReturnType<typeof buildApp>>;

before(async () => {
  db = await openDb(process.env.TEST_DATABASE_URL);
  connector = new SlackMessages(
    db,
    { clientId: "id", clientSecret: "secret", redirectUri: "https://x/cb", key: Buffer.alloc(32, 5) },
    fakeFetch,
  );
  app = await buildApp({ db, jwtSecret: "s".repeat(40), connectors: [connector], appUrl: "https://x" });
});
after(async () => {
  await app.close();
  await db.close();
});

const call = (method: "GET" | "POST", url: string, token?: string, payload?: object) =>
  app.inject({ method, url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
const register = async (email: string): Promise<string> =>
  (await call("POST", "/api/v1/auth/register", undefined, { email, password: "test-password-1" })).json().token;
const connect = async (token: string) => {
  const res = await call("POST", "/api/v1/signals/slack/connect", token);
  const state = new URL(res.json().authUrl).searchParams.get("state")!;
  return call("POST", "/api/v1/oauth/slack/complete", token, { code: "c", state });
};
const feed = async (token: string) => (await call("GET", "/api/v1/items", token)).json().items;
const status = async (token: string) =>
  (await call("GET", "/api/v1/signals", token)).json().find((s: any) => s.id === "slack").status;
const syncAll = () => connector.syncAll((error) => assert.fail(String(error)));

test("Slack: channels and direct messages, only new ones later, disconnect", async () => {
  const token = await register("s@example.com");
  slack.messages = {
    C1: [
      { ts: `${now - 60}.000100`, user: "U2", text: "Flying Thursday <@U1>?" },
      { ts: `${now - 50}.000100`, user: "U2", subtype: "channel_join", text: "joined" },
    ],
    D1: [{ ts: `${now - 40}.000100`, user: "U2", text: "Call me" }],
  };
  assert.deepEqual((await connect(token)).json(), { status: "connected", warning: null });
  const items: any[] = await feed(token);
  assert.deepEqual(items.map((i) => [i.title, i.snippet]), [
    ["Direct message with Asha", "Asha: Call me"],
    ["#travel", "Asha: Flying Thursday @Me?"],
  ]);

  slack.messages.C1.push({ ts: `${now - 10}.000100`, user: "U1", text: "Yes" });
  slack.oldest = [];
  await syncAll();
  assert.equal((await feed(token)).length, 3);
  assert.deepEqual(slack.oldest, [`${now - 50}.000100`, `${now - 40}.000100`]);

  await call("POST", "/api/v1/signals/slack/disconnect", token, {});
  assert.equal(slack.revoked, 1);
  assert.equal(await status(token), "disconnected");
});

test("Slack: missing access is refused, a revoked token asks to reconnect", async () => {
  const token = await register("t@example.com");
  slack.scope = "users:read";
  assert.equal((await connect(token)).statusCode, 400);
  assert.equal(await status(token), "disconnected");

  slack.scope = SCOPES;
  await connect(token);
  slack.dead = true;
  await syncAll();
  assert.equal(await status(token), "needs_reconnect");
});

test("Slack push: signed events only, stored at once, shared only with members", async () => {
  await db.query("delete from connections where signal = 'slack'");
  Object.assign(slack, { dead: false, scope: SCOPES, messages: {} });
  const secret = "signing-secret";
  const pushed = new SlackMessages(
    db,
    { clientId: "id", clientSecret: "secret", redirectUri: "https://x/cb", key: Buffer.alloc(32, 5) },
    fakeFetch,
    secret,
    (error) => assert.fail(String(error)),
  );
  const server = await buildApp({ db, jwtSecret: "s".repeat(40), connectors: [pushed], appUrl: "https://x" });
  const send = (body: object, { key = secret, age = 0 } = {}) => {
    const payload = JSON.stringify(body);
    const time = String(Math.floor(Date.now() / 1000) - age);
    const signature = "v0=" + createHmac("sha256", key).update(`v0:${time}:${payload}`).digest("hex");
    return server.inject({
      method: "POST",
      url: "/api/webhooks/slack",
      payload,
      headers: { "content-type": "application/json", "x-slack-request-timestamp": time, "x-slack-signature": signature },
    });
  };
  const join = async (email: string, user: string) => {
    const token = (await server.inject({ method: "POST", url: "/api/v1/auth/register", payload: { email, password: "test-password-1" } })).json().token;
    const headers = { authorization: `Bearer ${token}` };
    const { authUrl } = (await server.inject({ method: "POST", url: "/api/v1/signals/slack/connect", headers })).json();
    const state = new URL(authUrl).searchParams.get("state")!;
    const done = await server.inject({ method: "POST", url: "/api/v1/oauth/slack/complete", headers, payload: { code: user, state } });
    assert.equal(done.json().warning, null);
    return async () => (await server.inject({ method: "GET", url: "/api/v1/items", headers })).json().items as any[];
  };

  assert.deepEqual((await send({ type: "url_verification", challenge: "abc" })).json(), { challenge: "abc" });
  assert.equal((await send({ type: "url_verification" }, { key: "wrong" })).statusCode, 401);
  assert.equal((await send({ type: "url_verification" }, { age: 600 })).statusCode, 401);

  const first = await join("push1@example.com", "U1");
  const second = await join("push2@example.com", "U3");

  const message = { type: "message", channel: "C1", ts: `${now}.000200`, user: "U2", text: "Landing at 5" };
  const event = (over: object = {}) => ({
    type: "event_callback", team_id: "T1", authorizations: [{ user_id: "U1" }], event: { ...message, ...over },
  });
  slack.messages.C1 = [message]; // what the other member's own history read returns
  slack.history = 0;
  assert.equal((await send(event())).statusCode, 200);
  await send(event()); // Slack retries; still stored once
  await pushed.settled();
  for (const feed of [first, second]) {
    assert.deepEqual((await feed()).map((i) => [i.title, i.snippet]), [["#travel", "Asha: Landing at 5"]]);
  }
  assert.equal(slack.history, 2, "history is read only for the person the event does not name");

  // A conversation the second person is not in, a thread reply, and another workspace.
  await send(event({ channel: "G9", ts: `${now + 2}.000300` }));
  await send(event({ ts: `${now}.000400`, thread_ts: message.ts }));
  await send({ ...event({ ts: `${now}.000500` }), team_id: "T2" });
  await pushed.settled();
  assert.deepEqual((await first()).map((i) => i.title), ["#new-room", "#travel"]);
  assert.equal((await second()).length, 1);

  // Just read in full, so the timer asks Slack nothing until the backup is due.
  slack.history = 0;
  await pushed.syncAll((error) => assert.fail(String(error)));
  assert.equal(slack.history, 0);
  await server.close();
});
