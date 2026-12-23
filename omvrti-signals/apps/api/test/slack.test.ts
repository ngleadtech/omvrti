// Exercises the Slack connector against a simulated Slack.
import assert from "node:assert/strict";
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
};
const now = Math.floor(Date.now() / 1000);

const fakeFetch = (async (input: string | URL) => {
  const url = new URL(input);
  const method = url.pathname.split("/").pop()!;
  if (method === "oauth.v2.access") {
    return Response.json({ ok: true, authed_user: { id: "U1", access_token: "xoxp-secret", scope: slack.scope } });
  }
  if (method === "auth.revoke") return slack.revoked++, Response.json({ ok: true });
  if (slack.dead) return Response.json({ ok: false, error: "token_revoked" });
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
  slack.oldest.push(oldest);
  const all = slack.messages[url.searchParams.get("channel")!] ?? [];
  return Response.json({ ok: true, messages: all.filter((m: any) => Number(m.ts) > Number(oldest)) });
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
  (await call("POST", "/api/auth/register", undefined, { email, password: "test-password-1" })).json().token;
const connect = async (token: string) => {
  const res = await call("POST", "/api/signals/slack/connect", token);
  const state = new URL(res.json().authUrl).searchParams.get("state")!;
  return call("POST", "/api/oauth/slack/complete", token, { code: "c", state });
};
const feed = async (token: string) => (await call("GET", "/api/items", token)).json().items;
const status = async (token: string) =>
  (await call("GET", "/api/signals", token)).json().find((s: any) => s.id === "slack").status;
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

  await call("POST", "/api/signals/slack/disconnect", token, {});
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
