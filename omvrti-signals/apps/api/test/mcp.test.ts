// Talks to the MCP server over HTTP with the official MCP client, as Glean would.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openDb, type Db } from "../src/db.js";

let db: Db;
let app: Awaited<ReturnType<typeof buildApp>>;
let base: string;

before(async () => {
  db = await openDb(process.env.TEST_DATABASE_URL);
  app = await buildApp({ db, jwtSecret: "s".repeat(40), appUrl: "https://app.example" });
  base = await app.listen({ port: 0, host: "127.0.0.1" });
});
after(async () => {
  await app.close();
  await db.close();
});

async function call(method: string, path: string, token?: string, body?: object) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
const register = async (email: string) =>
  (await call("POST", "/api/v1/auth/register", undefined, { email, password: "test-password-1" })).body.token as string;

async function assistant(key: string) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", base), {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    }),
  );
  return client;
}
const use = async (client: Client, name: string, args = {}) => {
  const result: any = await client.callTool({ name, arguments: args });
  return result.isError ? result : JSON.parse(result.content[0].text);
};

test("an assistant sees only its owner's data, and can disconnect", async () => {
  const mine = await register("mcp1@example.com");
  const theirs = await register("mcp2@example.com");
  for (const [token, text] of [[mine, "Fly to Chicago, 100% sure"], [theirs, "Secret Chicago plan"]]) {
    await call("POST", "/api/v1/signals/apple_siri/connect", token, {});
    await call("POST", "/api/v1/signals/apple_siri/notes", token, { text });
  }

  const key = (await call("POST", "/api/v1/assistant-key", mine, {})).body.key;
  const client = await assistant(key);
  const tools = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(tools, ["connect_signal", "disconnect_signal", "get_item", "list_signals", "search_captured_items"]);

  const found = await use(client, "search_captured_items", { query: "chicago" });
  assert.deepEqual(found.items.map((i: any) => i.snippet), ["Fly to Chicago, 100% sure"]);
  assert.equal((await use(client, "get_item", { id: found.items[0].id })).snippet, "Fly to Chicago, 100% sure");
  const [other] = await db.query("select id from items where snippet = 'Secret Chicago plan'");
  assert.equal((await use(client, "get_item", { id: other.id })).isError, true);
  assert.equal((await use(client, "search_captured_items", { query: "100% sure" })).items.length, 1);
  assert.equal((await use(client, "search_captured_items", { query: "%plan" })).items.length, 0);
  assert.equal((await use(client, "search_captured_items", { signal: "slack" })).items.length, 0);

  await call("POST", "/api/v1/signals/apple_siri/notes", mine, { text: "Second note" });
  const first = await use(client, "search_captured_items", { limit: 1 });
  const next = await use(client, "search_captured_items", { limit: 1, cursor: first.nextCursor });
  assert.equal(first.items.length + next.items.length, 2);
  assert.notEqual(first.items[0].id, next.items[0].id);
  assert.equal((await use(client, "search_captured_items", { cursor: "nonsense" })).isError, true);

  const connect = await use(client, "connect_signal", { signal: "apple_siri" });
  assert.match(connect.message, /https:\/\/app\.example/);
  assert.ok(!("ingestToken" in connect));
  assert.equal((await use(client, "connect_signal", { signal: "google_calendar" })).isError, true);

  await use(client, "disconnect_signal", { signal: "apple_siri" });
  const signals = await use(client, "list_signals");
  assert.equal(signals.find((s: any) => s.id === "apple_siri").status, "disconnected");
  await client.close();

  // Revoked and wrong keys, and a normal sign-in token, are all refused.
  await call("POST", "/api/v1/assistant-key/revoke", mine, {});
  await assert.rejects(assistant(key));
  await assert.rejects(assistant("wrong"));
  await assert.rejects(assistant(theirs));
});

test("an assistant key expires", async () => {
  const token = await register("mcp3@example.com");
  const key = (await call("POST", "/api/v1/assistant-key", token, {})).body.key;
  await (await assistant(key)).close();
  await db.query("update assistant_keys set created_at = now() - interval '31 days'");
  await assert.rejects(assistant(key));
  assert.equal((await call("GET", "/api/v1/assistant-key", token)).body.expiresAt, null);
});
