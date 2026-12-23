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
  const res = await call("POST", "/api/auth/register", undefined, { email, password: "test-password-1" });
  return res.json().token;
}

const stateFor = async (token: string) => {
  const res = await call("POST", "/api/signals/google_calendar/connect", token);
  return new URL(res.json().authUrl).searchParams.get("state")!;
};
const feed = async (token: string) => (await call("GET", "/api/items", token)).json().items;
const calendar = async (token: string) =>
  (await call("GET", "/api/signals", token)).json().find((s: any) => s.id === "google_calendar");
const syncAll = () => connector.syncAll((error) => assert.fail(String(error)));

test("Google Calendar: connect, sync, change, cancel, expire, disconnect", async () => {
  const owner = await register("g@example.com");
  const attacker = await register("h@example.com");

  const back = await call("GET", "/api/oauth/google/callback?code=c1&state=s1");
  assert.equal(back.headers.location, "http://web/#oauth=google&code=c1&state=s1");

  // A sign-in started by one account cannot be finished by another.
  const state = await stateFor(owner);
  const stolen = await call("POST", "/api/oauth/google/complete", attacker, { code: "c", state });
  assert.equal(stolen.statusCode, 400);

  google.events = [
    { id: "e1", summary: "Demo call", updated: "2026-12-23T10:00:00Z", start: { dateTime: "2026-12-24T10:00:00Z" } },
  ];
  const done = await call("POST", "/api/oauth/google/complete", owner, { code: "c", state });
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

  await call("POST", "/api/signals/google_calendar/disconnect", owner, {});
  assert.deepEqual(google.revoked, ["refresh-secret"]);
  assert.equal((await calendar(owner)).status, "disconnected");
});

test("a sign-in started in the phone app returns to the app", async () => {
  const token = await register("j@example.com");
  const res = await call("POST", "/api/signals/google_calendar/connect", token, { app: true });
  const state = new URL(res.json().authUrl).searchParams.get("state")!;

  const back = await call("GET", `/api/oauth/google/callback?code=a%22%3E%3Cb&state=${state}`);
  assert.equal(back.statusCode, 200);
  assert.ok(back.body.includes('href="ai.omvrti.signals://oauth?oauth=google&amp;code=a%22%3E%3Cb&amp;state='));
  assert.ok(!back.body.includes('"><b'));

  const done = await call("POST", "/api/oauth/google/complete", token, { code: "c", state });
  assert.equal(done.statusCode, 200);
  await call("POST", "/api/signals/google_calendar/disconnect", token, {});
});

test("an expired Google sign-in asks the user to reconnect", async () => {
  const token = await register("i@example.com");
  google.events = [];
  await call("POST", "/api/oauth/google/complete", token, { code: "c", state: await stateFor(token) });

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
