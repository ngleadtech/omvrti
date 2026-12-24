// Teams channels against a simulated Microsoft. Like the real one, it allows one subscription
// per channel, and each person sees only the channels they belong to.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { buildApp } from "../src/app.js";
import { TeamsChat } from "../src/connectors/teams.js";
import { openDb, type Db } from "../src/db.js";

const HOOK = "https://app.example/api/webhooks/teams";
const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();
const post = (id: string, text: string, at = ago(1), replies: object[] = []) => ({
  id, messageType: "message", createdDateTime: at, lastModifiedDateTime: at,
  from: { user: { id: "Asha", displayName: "Asha" } }, body: { contentType: "text", content: text }, replies,
});

const ms = {
  calls: [] as string[],
  subscriptions: new Map<string, any>(),
  made: 0,
  members: {} as Record<string, string[]>,
  posts: {} as Record<string, any[]>,
  one: {} as Record<string, object>,
  refuse: "",
};

const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
  const url = new URL(input);
  const method = init?.method ?? "GET";
  if (url.host === "login.microsoftonline.com") {
    const form = init!.body as URLSearchParams;
    const who = form.get("code") ?? form.get("refresh_token")!;
    return Response.json({ access_token: who, refresh_token: who, expires_in: 3600, scope: form.get("scope")!.replace("offline_access ", "") });
  }
  const who = (init!.headers as Record<string, string>).authorization.slice("Bearer ".length);
  const path = decodeURIComponent(url.pathname.replace("/v1.0", ""));
  ms.calls.push(`${who} ${method} ${path}`);
  const refused = (status: number, message: string) => Response.json({ error: { message } }, { status });

  if (path === "/me") return Response.json({ id: `${who}-id` });
  if (path === "/me/chats") return Response.json({ value: [] });
  if (path === "/me/joinedTeams") return Response.json({ value: [{ id: "t1", displayName: "test" }] });
  if (path === "/teams/t1/channels") return Response.json({ value: ms.members[who].map((id) => ({ id, displayName: id })) });
  if (path === "/subscriptions" && method === "GET") {
    return Response.json({ value: [...ms.subscriptions.values()].filter((s) => s.who === who) });
  }
  if (path === "/subscriptions" && method === "POST") {
    const body = JSON.parse(init!.body as string);
    if (ms.refuse && body.resource.includes(ms.refuse)) return refused(403, "Forbidden for this channel");
    if ([...ms.subscriptions.values()].some((s) => s.resource === body.resource)) return refused(409, "Subscription already exists");
    const made = { id: `sub-${++ms.made}`, who, ...body };
    ms.subscriptions.set(made.id, made);
    return Response.json(made, { status: 201 });
  }
  if (path.startsWith("/subscriptions/")) {
    const id = path.split("/")[2];
    if (!ms.subscriptions.has(id)) return refused(404, "Not found");
    if (method === "DELETE") ms.subscriptions.delete(id);
    return new Response(method === "DELETE" ? null : "{}", { status: method === "DELETE" ? 204 : 200 });
  }
  const [, channel, rest] = path.match(/^\/teams\/t1\/channels\/([^/]+)\/messages(.*)$/) ?? [];
  if (channel) {
    if (!ms.members[who].includes(channel)) return refused(403, "Not a member");
    return rest ? Response.json(ms.one[rest]) : Response.json({ value: ms.posts[channel] ?? [] });
  }
  return refused(404, `unexpected ${path}`);
}) as typeof fetch;

const config = { clientId: "id", clientSecret: "secret", redirectUri: "http://x/cb", key: Buffer.alloc(32, 7) };
let db: Db;
let teams: TeamsChat;
let app: Awaited<ReturnType<typeof buildApp>>;
const errors: unknown[] = [];

before(async () => {
  db = await openDb(process.env.TEST_DATABASE_URL);
  teams = new TeamsChat(db, config, HOOK, fakeFetch, (e) => errors.push(e), true);
  app = await buildApp({ db, jwtSecret: "s".repeat(40), appUrl: "http://web", connectors: [teams] });
});
after(async () => {
  // Test files share one PostgreSQL database, and the chat tests read every Teams connection.
  await db.query("delete from users where email like '%@channels.example'");
  await app.close();
  await db.close();
});

const call = (method: "GET" | "POST", url: string, token?: string, payload?: object) =>
  app.inject({ method, url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
async function person(who: string, channels: string[]) {
  ms.members[who] = channels;
  const token = (await call("POST", "/api/v1/auth/register", undefined, { email: `${who}@channels.example`, password: "test-password-1" })).json().token as string;
  const url = new URL((await call("POST", "/api/v1/signals/teams/connect", token)).json().authUrl);
  assert.match(url.searchParams.get("scope")!, /ChannelMessage\.Read\.All/);
  const done = await call("POST", "/api/v1/oauth/microsoft/complete", token, { code: who, state: url.searchParams.get("state")! });
  return { token, warning: done.json().warning as string | null };
}
const texts = async (token: string) =>
  (await call("GET", "/api/v1/items", token)).json().items.map((i: any) => `${i.title} | ${i.snippet}`).sort();
const subscriptionFor = (channel: string) => [...ms.subscriptions.values()].find((s) => s.resource.includes(`/channels/${channel}/`));
const notify = async (value: object[]) => {
  assert.equal((await call("POST", "/api/webhooks/teams", undefined, { value })).statusCode, 202);
  await teams.settled();
};
const arrived = (channel: string, path: string, clientState?: string) => {
  const sub = subscriptionFor(channel);
  return { subscriptionId: sub.id, clientState: clientState ?? sub.clientState, resource: `teams('t1')/channels('${channel}')/${path}` };
};
const sync = () => teams.syncAll((e) => assert.fail(String(e)));
const aDayPasses = async () => {
  const then = Date.now() - 25 * 3600_000;
  await db.query(`update connections set sync_cursor = jsonb_set(sync_cursor::jsonb, '{readAt}', to_jsonb($1::bigint))::text
                  where signal = 'teams' and status = 'connected'`, [then]);
  await db.query("update teams_channels set read_at = $1", [new Date(then)]);
};

let asha: string, ravi: string;

test("each channel is subscribed once, and past posts and replies are read", async () => {
  ms.posts.general = [
    post("1", "Old thread, new reply", ago(100), [post("2", "Reply today")]),
    post("3", "Nothing recent", ago(200)),
    post("4", "Never reached", ago(1)),
  ];
  ms.posts.testch = [post("5", "hello")];
  const first = await person("asha", ["general", "testch"]);
  assert.equal(first.warning, null);
  asha = first.token;
  assert.deepEqual([...ms.subscriptions.values()].map((s) => s.resource).sort(), [
    "/teams/t1/channels/general/messages", "/teams/t1/channels/testch/messages", "/users/asha-id/chats/getAllMessages",
  ]);
  assert.deepEqual(await texts(asha), ["test › general | Asha: Reply today", "test › testch | Asha: hello"]);

  // Nothing is due, so the timer leaves Microsoft alone.
  const before = ms.calls.length;
  await sync();
  assert.equal(ms.calls.length, before);
});

test("new posts and replies arrive by webhook; a wrong secret is ignored", async () => {
  ms.one["/6"] = post("6", "A new post");
  ms.one["/6/replies/7"] = post("7", "An answer");
  const before = ms.calls.length;
  await notify([arrived("testch", "messages('6')", "forged")]);
  assert.equal(ms.calls.length, before);
  await notify([arrived("testch", "messages('6')"), arrived("testch", "messages('6')/replies('7')")]);
  const found = await texts(asha);
  assert.ok(found.includes("test › testch | Asha: A new post") && found.includes("test › testch | Asha: An answer"), found.join("\n"));
});

test("people who share a channel share its subscription, and each sees only their own channels", async () => {
  const made = ms.made;
  const second = await person("ravi", ["testch", "private"]);
  assert.equal(second.warning, null);
  ravi = second.token;
  assert.equal(ms.made, made + 2, "his chats and the channel only he is in");
  assert.deepEqual(await texts(ravi), ["test › testch | Asha: hello"]);

  ms.one["/8"] = post("8", "For both");
  await notify([arrived("testch", "messages('8')")]);
  for (const token of [asha, ravi]) assert.ok((await texts(token)).includes("test › testch | Asha: For both"));
  assert.ok(!(await texts(ravi)).some((t: string) => t.includes("general")));
});

test("renewal and removal of a channel subscription", async () => {
  const sub = subscriptionFor("general");
  await db.query("update teams_channels set expires_at = $1 where subscription_id = $2", [new Date(Date.now() + 3600_000), sub.id]);
  await sync();
  assert.equal(ms.calls.at(-1), `asha PATCH /subscriptions/${sub.id}`);

  ms.subscriptions.delete(sub.id);
  await notify([{ subscriptionId: sub.id, clientState: sub.clientState, lifecycleEvent: "subscriptionRemoved" }]);
  assert.notEqual(subscriptionFor("general").id, sub.id);
});

test("when the holder of a shared subscription disconnects, another follower takes over", async () => {
  const held = subscriptionFor("testch").id;
  assert.equal(subscriptionFor("testch").who, "asha");
  await call("POST", "/api/v1/signals/teams/disconnect", asha, {});
  assert.ok(![...ms.subscriptions.values()].some((s) => s.who === "asha"), "all of hers are removed");
  await sync();
  assert.equal(subscriptionFor("testch").who, "ravi");
  assert.notEqual(subscriptionFor("testch").id, held);

  const before = (await texts(asha)).length;
  ms.one["/9"] = post("9", "After she left");
  await notify([arrived("testch", "messages('9')")]);
  assert.equal((await texts(asha)).length, before);
  assert.ok((await texts(ravi)).includes("test › testch | Asha: After she left"));
});

test("a channel the person leaves is dropped at the next daily read", async () => {
  ms.members.ravi = ["testch"];
  await aDayPasses();
  await sync();
  assert.equal(subscriptionFor("private"), undefined);
  assert.equal((await db.query("select 1 from teams_channels where channel_id = 'private'")).length, 0);
  assert.deepEqual(errors, []);
});

test("one refused channel does not stop chats or other channels, and is not retried at once", async () => {
  ms.refuse = "/channels/locked/";
  ms.posts.open = [post("10", "Still read")];
  const res = await person("meena", ["locked", "open"]);
  assert.match(res.warning!, /Some channels are not captured\. test › locked: Forbidden/);
  assert.deepEqual(await texts(res.token), ["test › open | Asha: Still read"]);
  assert.ok(subscriptionFor("open"));
  const before = ms.calls.length;
  await sync();
  assert.equal(ms.calls.length, before);
  ms.refuse = "";
});

test("a channel read that fails is repeated from the same point", async () => {
  const lastGood = new Date(Date.now() - 50 * 3600_000);
  const readAt = async () => {
    const [row] = await db.query(
      `select t.read_at from teams_channels t join connections c on c.id = t.connection_id
       join users u on u.id = c.user_id where u.email = 'ravi@channels.example' and t.channel_id = 'testch'`,
    );
    return new Date(row.read_at).getTime();
  };
  await db.query("update teams_channels set read_at = $1 where channel_id = 'testch'", [lastGood]);
  ms.posts.testch = [post("11", "From 40 hours ago", ago(40))];
  const working = ms.members.ravi;
  ms.members.ravi = []; // Microsoft refuses his reads of the channel.
  const failures: string[] = [];
  await teams.syncAll((e) => failures.push(String(e)));
  assert.match(failures.join(), /Some channels are not captured/);
  assert.equal(await readAt(), lastGood.getTime());

  ms.members.ravi = working;
  (teams as any).readRetry.clear(); // as if the hour had passed
  await teams.syncAll((e) => failures.push(String(e)));
  assert.ok((await texts(ravi)).includes("test › testch | Asha: From 40 hours ago"));
  assert.ok((await readAt()) > Date.now() - 3600_000);
});
