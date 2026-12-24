import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { openDb, type Db } from "../src/db.js";

let db: Db;
let app: FastifyInstance;

before(async () => {
  db = await openDb(process.env.TEST_DATABASE_URL);
  app = await buildApp({ db, jwtSecret: "test-secret-test-secret-test-secret" });
});
after(async () => {
  await app.close();
  await db.close();
});

const call = (method: "GET" | "POST", url: string, token?: string, payload?: object) =>
  app.inject({ method, url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });

async function register(email: string) {
  const res = await call("POST", "/api/auth/register", undefined, { email, password: "test-password-1" });
  assert.equal(res.statusCode, 201, res.body);
  return res.json().token as string;
}

test("register and log in", async () => {
  await register("a@example.com");
  const again = await call("POST", "/api/auth/register", undefined, {
    email: "A@example.com",
    password: "test-password-1",
  });
  assert.equal(again.statusCode, 409);
  const good = await call("POST", "/api/auth/login", undefined, {
    email: "a@example.com",
    password: "test-password-1",
  });
  assert.equal(good.statusCode, 200);
  const bad = await call("POST", "/api/auth/login", undefined, {
    email: "a@example.com",
    password: "wrong-password",
  });
  assert.equal(bad.statusCode, 401);
  assert.equal((await call("GET", "/api/signals")).statusCode, 401);
});

test("connect, capture, disconnect", async () => {
  const token = await register("b@example.com");
  const signals = (await call("GET", "/api/signals", token)).json();
  assert.equal(signals.length, 8);

  assert.equal((await call("POST", "/api/signals/slack/connect", token)).statusCode, 409);
  const { ingestToken } = (await call("POST", "/api/signals/apple_siri/connect", token)).json();

  const note = { id: "n1", text: "Called Priya about the demo" };
  assert.equal((await call("POST", "/api/ingest", ingestToken, note)).json().stored, true);
  assert.equal((await call("POST", "/api/ingest", ingestToken, note)).json().stored, false);

  const feed = (await call("GET", "/api/items", token)).json();
  assert.equal(feed.items.length, 1);
  assert.equal(feed.items[0].snippet, note.text);

  await call("POST", "/api/signals/apple_siri/disconnect", token, {});
  assert.equal((await call("POST", "/api/ingest", ingestToken, { text: "late" })).statusCode, 401);
  assert.equal((await call("GET", "/api/items", token)).json().items.length, 1);

  await call("POST", "/api/signals/apple_siri/disconnect", token, { deleteData: true });
  assert.equal((await call("GET", "/api/items", token)).json().items.length, 0);
});

test("users cannot see each other's data, and the feed pages", async () => {
  const owner = await register("c@example.com");
  const other = await register("d@example.com");
  await call("POST", "/api/signals/android_voice/connect", owner);
  for (let i = 0; i < 3; i++) {
    await call("POST", "/api/signals/android_voice/notes", owner, { text: `note ${i}` });
  }
  assert.equal((await call("GET", "/api/items", other)).json().items.length, 0);
  assert.equal(
    (await call("POST", "/api/signals/android_voice/notes", other, { text: "x" })).statusCode,
    409,
  );

  const first = (await call("GET", "/api/items?limit=2", owner)).json();
  const second = (
    await call("GET", `/api/items?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`, owner)
  ).json();
  const ids = [...first.items, ...second.items].map((i: { id: string }) => i.id);
  assert.equal(new Set(ids).size, 3);
});

test("Android calls: stored once each, only while connected", async () => {
  const token = await register("phone-calls@example.com");
  const calls = [
    { number: "+91 98100 00000", name: "Ravi", type: 1, startedAt: Date.now() - 60_000, seconds: 200 },
    { number: "", type: 3, startedAt: Date.now() - 30_000, seconds: 0 },
  ];
  const send = () => call("POST", "/api/signals/android_voice/calls", token, { calls });
  assert.equal((await send()).statusCode, 409);
  await call("POST", "/api/signals/android_voice/connect", token, {});
  assert.deepEqual((await send()).json(), { stored: 2 });
  assert.deepEqual((await send()).json(), { stored: 0 });
  const items = (await call("GET", "/api/items", token)).json().items;
  assert.deepEqual(items.map((i: any) => [i.title, i.snippet]), [
    ["Missed call from an unknown number", ""],
    ["Incoming call from Ravi", "+91 98100 00000 · 3 min 20 s"],
  ]);
  await call("POST", "/api/signals/android_voice/disconnect", token, {});
  assert.equal((await send()).statusCode, 409);
});

test("unexpected errors do not reveal internals", async () => {
  const broken = await buildApp({
    db: { ...db, query: async () => { throw new Error("relation \"users\" does not exist"); } },
    jwtSecret: "test-secret-test-secret-test-secret",
  });
  const res = await broken.inject({ method: "POST", url: "/api/auth/login", payload: { email: "a@example.com", password: "test-password-1" } });
  assert.equal(res.statusCode, 500);
  assert.equal(res.json().message, "Something went wrong");
  await broken.close();
});

test("a NUL character in a title does not fail the capture", async () => {
  const token = await register("nul@example.com");
  await call("POST", "/api/signals/apple_siri/connect", token, {});
  const res = await call("POST", "/api/signals/apple_siri/notes", token, { title: "a\u0000b", text: "c\u0000d" });
  assert.equal(res.statusCode, 201, res.body);
});
