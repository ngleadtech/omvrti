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
