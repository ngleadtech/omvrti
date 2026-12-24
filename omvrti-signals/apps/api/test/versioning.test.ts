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

test("both pages of items can be read, and paths without a version are gone", async () => {
  const account = { email: "v1@example.com", password: "test-password-1" };
  const made = await app.inject({ method: "POST", url: "/api/v1/auth/register", payload: account });
  assert.equal(made.statusCode, 201, made.body);
  const headers = { authorization: `Bearer ${made.json().token}` };
  const get = (url: string) => app.inject({ url, headers });

  await app.inject({ method: "POST", url: "/api/v1/signals/apple_siri/connect", headers, payload: {} });
  for (const text of ["one", "two", "three"]) {
    await app.inject({ method: "POST", url: "/api/v1/signals/apple_siri/notes", headers, payload: { text } });
  }
  const first = (await get("/api/v1/items?limit=2")).json();
  const second = (await get(`/api/v1/items?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`)).json();
  assert.equal(second.nextCursor, null);
  assert.deepEqual([...first.items, ...second.items].map((i: any) => i.snippet).sort(), ["one", "three", "two"]);
  for (const url of ["/api/items", "/api/signals", "/api/assistant-key", "/api/v2/items"]) {
    assert.equal((await get(url)).statusCode, 404, url);
  }
});

test("a malformed cursor is refused", async () => {
  const account = { email: "v2@example.com", password: "test-password-1" };
  const token = (await app.inject({ method: "POST", url: "/api/v1/auth/register", payload: account })).json().token;
  const id = "00000000-0000-0000-0000-000000000000";
  for (const cursor of ["abc", `2026|${id}`, `2026-12-01T00:00:00.000Z|${"-".repeat(36)}`, `2026-13-45T00:00:00.000Z|${id}`]) {
    const res = await app.inject({ url: `/api/v1/items?cursor=${encodeURIComponent(cursor)}`, headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.statusCode, 400, `${cursor}: ${res.body}`);
  }
});
