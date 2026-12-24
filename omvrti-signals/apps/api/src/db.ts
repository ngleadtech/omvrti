import { mkdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

type Query = <T = any>(sql: string, params?: unknown[]) => Promise<T[]>;

export interface Db {
  query: Query;
  tx<T>(fn: (query: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// subscription_id and expires_at hold the Teams notification subscription.
// (Outlook Calendar also uses expires_at, for when to start a new date range.)
const SCHEMA = `
create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  password_hash text not null,
  created_at timestamptz not null default now()
);
create table if not exists connections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  signal text not null,
  status text not null default 'disconnected',
  ingest_token_hash text unique,
  encrypted_token text,
  sync_cursor text,
  subscription_id text,
  expires_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (user_id, signal)
);
create table if not exists items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  connection_id uuid not null references connections(id) on delete cascade,
  source_id text not null,
  kind text not null,
  occurred_at timestamptz not null,
  title text not null,
  snippet text not null default '',
  unique (connection_id, source_id)
);
alter table items add column if not exists starts_at timestamptz;
-- The Teams channels each connection follows. Microsoft allows one subscription per app and channel,
-- so only one of a channel's rows holds it.
create table if not exists teams_channels (
  connection_id uuid not null references connections(id) on delete cascade,
  channel_id text not null,
  team_id text not null,
  title text not null,
  subscription_id text unique,
  expires_at timestamptz,
  primary key (connection_id, channel_id)
);
-- Everything in the channel up to this time has been read.
alter table teams_channels add column if not exists read_at timestamptz;
-- When the Google or Outlook push subscription runs out.
alter table connections add column if not exists push_expires_at timestamptz;
-- Full email text. Adding the column also makes Outlook mail read its past day again.
do $$ begin
  if not exists (select 1 from information_schema.columns
                 where table_schema = current_schema() and table_name = 'items' and column_name = 'body') then
    alter table items add column body text;
    update connections set sync_cursor = null where signal = 'outlook_email';
  end if;
end $$;
-- Email attachments. Without content, only the name and size were kept. They go with their email.
-- Creating the table also makes Outlook mail read its past day again, now asking about attachments.
do $$ begin
  if not exists (select 1 from information_schema.tables
                 where table_schema = current_schema() and table_name = 'attachments') then
    create table attachments (
      id uuid primary key default gen_random_uuid(),
      item_id uuid not null references items(id) on delete cascade,
      position int not null,
      name text not null,
      content_type text not null,
      size bigint not null,
      content bytea,
      unique (item_id, position)
    );
    update connections set sync_cursor = null where signal = 'outlook_email';
  end if;
end $$;
create index if not exists items_feed on items (user_id, occurred_at desc, id desc);
create table if not exists assistant_keys (
  user_id uuid primary key references users(id) on delete cascade,
  token_hash text not null unique,
  created_at timestamptz not null default now()
);
create table if not exists audit_log (
  id bigserial primary key,
  user_id uuid not null references users(id) on delete cascade,
  action text not null,
  at timestamptz not null default now()
);
`;

/** Uses a real PostgreSQL server if databaseUrl is set, otherwise an embedded one. */
export async function openDb(databaseUrl?: string, dataDir?: string): Promise<Db> {
  if (databaseUrl) {
    const pool = new pg.Pool({ connectionString: databaseUrl });
    // A dropped idle connection (database restart, maintenance) must not stop the server.
    pool.on("error", (error) => console.error("Database connection lost:", error.message));
    await pool.query(SCHEMA);
    return {
      query: async (sql, params) => (await pool.query(sql, params)).rows,
      async tx(fn) {
        const client = await pool.connect();
        try {
          await client.query("begin");
          const result = await fn(async (sql, params) => (await client.query(sql, params)).rows);
          await client.query("commit");
          return result;
        } catch (error) {
          await client.query("rollback");
          throw error;
        } finally {
          client.release();
        }
      },
      close: () => pool.end(),
    };
  }

  if (dataDir) mkdirSync(dataDir, { recursive: true });
  const lite = new PGlite(dataDir);
  await lite.exec(SCHEMA);
  return {
    query: async (sql, params) => (await lite.query(sql, params as any[])).rows as any[],
    tx: (fn) =>
      lite.transaction((t) =>
        fn(async (sql, params) => (await t.query(sql, params as any[])).rows as any[]),
      ) as Promise<any>,
    close: () => lite.close(),
  };
}
