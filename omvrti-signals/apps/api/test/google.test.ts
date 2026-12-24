// Exercises the Google Calendar connector against a simulated Google.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { buildApp } from "../src/app.js";
import { GoogleCalendar } from "../src/connectors/google.js";
import { openDb, type Db } from "../src/db.js";

const SCOPE = "https://www.googleapis.com/auth/calendar.events.readonly";
const google = {
  events: [] as object[],
  requests: [] as URL[],
  revoked: [] as string[],
  expireSyncToken: false,
  grantDead: false,
  watched: [] as any[],
  stopped: [] as any[],
  refuseWatch: false,
};

const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
  const url = new URL(input);
  const form = init?.body as URLSearchParams | undefined;
  if (url.pathname === "/token") {
    if (google.grantDead) return Response.json({ error: "invalid_grant" }, { status: 400 });
    return Response.json({ access_token: "access", refresh_token: "refresh-secret", expires_in: 3600, scope: SCOPE });
  }
  if (url.pathname === "/revoke") {
    google.revoked.push(form!.get("token")!);
    return Response.json({});
  }
  if (url.pathname.endsWith("/events/watch")) {
    if (google.refuseWatch) return Response.json({ error: { message: "Unauthorized WebHook callback channel" } }, { status: 401 });
    const channel = JSON.parse(init!.body as string);
    google.watched.push(channel);
    return Response.json({ id: channel.id, resourceId: `res${google.watched.length}`, expiration: String(Date.now() + 7 * 86_400_000) });
  }
  if (url.pathname.endsWith("/channels/stop")) {
    google.stopped.push(JSON.parse(init!.body as string));
    return new Response(null, { status: 204 });
  }
  google.requests.push(url);
  if (google.expireSyncToken && url.searchParams.has("syncToken")) {
    google.expireSyncToken = false;
    return Response.json({}, { status: 410 });
  }
  return Response.json({ items: google.events, nextSyncToken: "next" });
}) as typeof fetch;

let db: Db;
let connector: GoogleCalendar;
let app: Awaited<ReturnType<typeof buildApp>>;

before(async () => {
  db = await openDb(process.env.TEST_DATABASE_URL);
  connector = new GoogleCalendar(
    db,
    { clientId: "id", clientSecret: "secret", redirectUri: "http://x/cb", key: Buffer.alloc(32, 7) },
    fakeFetch,
  );
  app = await buildApp({ db, jwtSecret: "s".repeat(40), connectors: [connector], appUrl: "http://web" });
});
after(async () => {
  await app.close();
  await db.close();
});

const call = (method: "GET" | "POST", url: string, token?: string, payload?: object) =>
  app.inject({ method, url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });

async function register(email: string): Promise<string> {
  const res = await call("POST", "/api/v1/auth/register", undefined, { email, password: "test-password-1" });
  return res.json().token;
}

const stateFor = async (token: string) => {
  const res = await call("POST", "/api/v1/signals/google_calendar/connect", token);
  return new URL(res.json().authUrl).searchParams.get("state")!;
};
const feed = async (token: string) => (await call("GET", "/api/v1/items", token)).json().items;
const calendar = async (token: string) =>
  (await call("GET", "/api/v1/signals", token)).json().find((s: any) => s.id === "google_calendar");
const syncAll = () => connector.syncAll((error) => assert.fail(String(error)));

test("Google Calendar: connect, sync, change, cancel, expire, disconnect", async () => {
  const owner = await register("g@example.com");
  const attacker = await register("h@example.com");

  const back = await call("GET", "/api/oauth/google/callback?code=c1&state=s1");
  assert.equal(back.headers.location, "http://web/#oauth=google&code=c1&state=s1");

  // A sign-in started by one account cannot be finished by another.
  const state = await stateFor(owner);
  const stolen = await call("POST", "/api/v1/oauth/google/complete", attacker, { code: "c", state });
  assert.equal(stolen.statusCode, 400);

  google.events = [
    { id: "e1", summary: "Demo call", updated: "2026-12-23T10:00:00Z", start: { dateTime: "2026-12-24T10:00:00Z" } },
  ];
  const done = await call("POST", "/api/v1/oauth/google/complete", owner, { code: "c", state });
  assert.deepEqual(done.json(), { status: "connected", warning: null });
  assert.ok(google.requests[0].searchParams.has("timeMin"));
  assert.equal((await feed(owner))[0].title, "Demo call");
  assert.equal((await feed(attacker)).length, 0);

  const [{ encrypted_token }] = await db.query<any>("select encrypted_token from connections where signal = 'google_calendar' and encrypted_token is not null");
  assert.ok(!encrypted_token.includes("refresh-secret"));

  google.events = [{ id: "e1", summary: "Demo call moved", updated: "2026-12-23T11:00:00Z", start: {} }];
  await syncAll();
  assert.equal(google.requests.at(-1)!.searchParams.get("syncToken"), "next");
  assert.ok(!google.requests.at(-1)!.searchParams.has("timeMin"));
  assert.deepEqual((await feed(owner)).map((i: any) => i.title), ["Demo call moved"]);

  google.events = [{ id: "e1", status: "cancelled" }];
  google.expireSyncToken = true;
  await syncAll();
  assert.ok(google.requests.at(-1)!.searchParams.has("timeMin"));
  assert.equal((await feed(owner))[0].title, "Cancelled: Demo call moved");

  await call("POST", "/api/v1/signals/google_calendar/disconnect", owner, {});
  assert.deepEqual(google.revoked, ["refresh-secret"]);
  assert.equal((await calendar(owner)).status, "disconnected");
});

test("a sign-in started in the phone app returns to the app", async () => {
  const token = await register("j@example.com");
  const res = await call("POST", "/api/v1/signals/google_calendar/connect", token, { app: true });
  const state = new URL(res.json().authUrl).searchParams.get("state")!;

  const back = await call("GET", `/api/oauth/google/callback?code=a%22%3E%3Cb&state=${state}`);
  assert.equal(back.statusCode, 200);
  assert.ok(back.body.includes('href="ai.omvrti.signals://oauth?oauth=google&amp;code=a%22%3E%3Cb&amp;state='));
  assert.ok(!back.body.includes('"><b'));

  const done = await call("POST", "/api/v1/oauth/google/complete", token, { code: "c", state });
  assert.equal(done.statusCode, 200);
  await call("POST", "/api/v1/signals/google_calendar/disconnect", token, {});
});

test("an expired Google sign-in asks the user to reconnect", async () => {
  const token = await register("i@example.com");
  google.events = [];
  await call("POST", "/api/v1/oauth/google/complete", token, { code: "c", state: await stateFor(token) });

  google.grantDead = true;
  // A new connector has no cached access token, as after a restart.
  const restarted = new GoogleCalendar(
    db,
    { clientId: "id", clientSecret: "secret", redirectUri: "http://x/cb", key: Buffer.alloc(32, 7) },
    fakeFetch,
  );
  await restarted.syncAll((error) => assert.fail(String(error)));
  assert.equal((await calendar(token)).status, "needs_reconnect");
});

test("Google Calendar push: subscribes, reads when told, ignores strangers, stops on disconnect", async () => {
  const errors: string[] = [];
  const pushed = new GoogleCalendar(
    db,
    { clientId: "id", clientSecret: "secret", redirectUri: "http://x/cb", key: Buffer.alloc(32, 7) },
    fakeFetch,
  );
  pushed.pushUrl = "https://x/api/webhooks/google";
  pushed.reportError = (error) => errors.push((error as Error).message);
  const server = await buildApp({ db, jwtSecret: "s".repeat(40), connectors: [pushed], appUrl: "http://web" });
  const send = (method: "GET" | "POST", url: string, token: string, payload?: object) =>
    server.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
  const push = async (ticket: string, state: string) => {
    // Google's push has no body, but may still name a content type.
    const res = await server.inject({
      method: "POST",
      url: "/api/webhooks/google",
      headers: { "x-goog-channel-token": ticket, "x-goog-resource-state": state, "content-type": "application/json" },
    });
    assert.equal(res.statusCode, 200);
    await pushed.pushSettled();
  };
  const titles = async (token: string) => (await send("GET", "/api/v1/items", token)).json().items.map((i: any) => i.title);
  const connect = async (email: string) => {
    const token = (await server.inject({ method: "POST", url: "/api/v1/auth/register", payload: { email, password: "test-password-1" } })).json().token;
    const { authUrl } = (await send("POST", "/api/v1/signals/google_calendar/connect", token)).json();
    const state = new URL(authUrl).searchParams.get("state")!;
    const done = await send("POST", "/api/v1/oauth/google/complete", token, { code: "c", state });
    assert.equal(done.json().warning, null);
    return token;
  };
  const event = (id: string, summary: string) => ({ id, summary, updated: new Date().toISOString(), start: {} });

  google.grantDead = false; // left on by the test above
  google.events = [];
  const token = await connect("gpush@example.com");
  assert.equal(google.watched.length, 1);
  assert.equal(google.watched[0].address, "https://x/api/webhooks/google");
  const ticket: string = google.watched[0].token;

  google.events = [event("p1", "Pushed meeting")];
  const reads = google.requests.length;
  await push(ticket, "sync"); // Google's "channel is ready"
  await push(ticket.slice(0, -2) + "xx", "exists"); // not ours
  assert.equal(google.requests.length, reads);
  await push(ticket, "exists");
  assert.deepEqual(await titles(token), ["Pushed meeting"]);
  assert.equal(google.watched.length, 1, "an unexpired channel is kept");

  await send("POST", "/api/v1/signals/google_calendar/disconnect", token, {});
  assert.deepEqual(google.stopped, [{ id: google.watched[0].id, resourceId: "res1" }]);

  // If Google refuses the channel, the calendar is still read and the reason is logged.
  google.refuseWatch = true;
  const other = await connect("gpush2@example.com");
  assert.deepEqual(await titles(other), ["Pushed meeting"]);
  assert.match(errors.join(), /changes are polled: Unauthorized WebHook/);
  await server.close();
});
