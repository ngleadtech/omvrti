// A database made before full email text was stored gains the column and reads mail again.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../src/db.js";

test("adding the email text column resets the Outlook mail cursor once", async () => {
  const url = process.env.TEST_DATABASE_URL;
  const dir = url ? undefined : mkdtempSync(join(tmpdir(), "upgrade-"));
  let db = await openDb(url, dir);
  const [{ id }] = await db.query<{ id: string }>(
    "insert into users (email, password_hash) values ('upgrade@example.com', 'x') returning id",
  );
  const cursor = async () =>
    Object.fromEntries(
      (await db.query("select signal, sync_cursor from connections where user_id = $1", [id])).map((r) => [r.signal, r.sync_cursor]),
    );
  const add = () =>
    db.query(
      `insert into connections (user_id, signal, sync_cursor)
       values ($1, 'outlook_email', 'old'), ($1, 'google_calendar', 'keep')`,
      [id],
    );
  await db.query("alter table items drop column body");
  await add();
  await db.close();

  db = await openDb(url, dir);
  assert.deepEqual(await cursor(), { outlook_email: null, google_calendar: "keep" });
  await db.query("update connections set sync_cursor = 'new' where user_id = $1 and signal = 'outlook_email'", [id]);
  await db.close();

  db = await openDb(url, dir);
  assert.equal((await cursor()).outlook_email, "new", "later starts leave the cursor alone");
  await db.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test("adding attachments reads Outlook mail again once", async () => {
  const url = process.env.TEST_DATABASE_URL;
  const dir = url ? undefined : mkdtempSync(join(tmpdir(), "upgrade-"));
  let db = await openDb(url, dir);
  const [{ id }] = await db.query<{ id: string }>(
    "insert into users (email, password_hash) values ('upgrade-files@example.com', 'x') returning id",
  );
  await db.query("drop table attachments");
  await db.query("insert into connections (user_id, signal, sync_cursor) values ($1, 'outlook_email', 'old')", [id]);
  await db.close();

  db = await openDb(url, dir);
  const cursor = async () => (await db.query("select sync_cursor from connections where user_id = $1", [id]))[0].sync_cursor;
  assert.equal(await cursor(), null);
  await db.query("update connections set sync_cursor = 'new' where user_id = $1", [id]);
  await db.close();

  db = await openDb(url, dir);
  assert.equal(await cursor(), "new");
  await db.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});
