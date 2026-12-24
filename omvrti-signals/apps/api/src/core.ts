// Shared business logic. The REST API uses it now; the MCP server for Glean
// should call these same functions. Every query is scoped to one user.
import { randomUUID } from "node:crypto";
import type { AppleMail } from "./connectors/applemail.js";
import type { OAuthConnector } from "./connectors/oauth.js";
import type { Db } from "./db.js";
import { hashToken, newIngestToken } from "./security.js";
import { findSignal, SIGNALS } from "./signals.js";

export class AppError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}

export interface NewItem {
  sourceId?: string;
  kind: string;
  title: string;
  snippet?: string;
  /** Full text, kept for email only. */
  body?: string;
  occurredAt?: string;
  startsAt?: string;
}

const MAX_BODY = 100_000;

export const audit = (db: Db, userId: string, action: string) =>
  db.query("insert into audit_log (user_id, action) values ($1, $2)", [userId, action]);

export async function listSignals(db: Db, userId: string, ready: string[] = []) {
  const rows = await db.query<{ signal: string; status: string }>(
    "select signal, status from connections where user_id = $1",
    [userId],
  );
  const status = new Map(rows.map((r) => [r.signal, r.status]));
  return SIGNALS.map((s) => ({
    ...s,
    available: s.available || ready.includes(s.id),
    status: status.get(s.id) ?? "disconnected",
  }));
}

export async function connectSignal(db: Db, userId: string, signalId: string) {
  const signal = findSignal(signalId);
  if (!signal) throw new AppError(404, "Unknown signal");
  if (!signal.available) throw new AppError(409, `${signal.name} is not built yet`);

  const ingestToken = newIngestToken();
  await db.query(
    `insert into connections (user_id, signal, status, ingest_token_hash)
     values ($1, $2, 'connected', $3)
     on conflict (user_id, signal)
     do update set status = 'connected', ingest_token_hash = $3, updated_at = now()`,
    [userId, signalId, hashToken(ingestToken)],
  );
  await audit(db, userId, `connect:${signalId}`);
  return { status: "connected", ingestToken };
}

export async function disconnectSignal(db: Db, userId: string, signalId: string, deleteData: boolean) {
  if (!findSignal(signalId)) throw new AppError(404, "Unknown signal");
  await db.query(
    `update connections set status = 'disconnected', ingest_token_hash = null,
       encrypted_token = null, sync_cursor = null, subscription_id = null, expires_at = null,
       push_expires_at = null, updated_at = now()
     where user_id = $1 and signal = $2`,
    [userId, signalId],
  );
  if (deleteData) {
    await db.query(
      `delete from items where user_id = $1 and connection_id in
         (select id from connections where user_id = $1 and signal = $2)`,
      [userId, signalId],
    );
  }
  await audit(db, userId, `disconnect:${signalId}${deleteData ? ":delete" : ""}`);
  return { status: "disconnected" };
}

/** Every connector: OAuth providers, plus Apple Mail, which takes a password instead. */
export type Connector = OAuthConnector | AppleMail;

const connectorFor = (connectors: Connector[], signalId: string) =>
  connectors.find((c) => c.signals.includes(signalId));

/** Connects a voice signal at once; otherwise says how the person signs in to the provider. */
export async function startConnect(
  db: Db,
  connectors: Connector[],
  userId: string,
  signalId: string,
  fromApp = false,
) {
  const connector = connectorFor(connectors, signalId);
  if (connector) {
    if ("authUrl" in connector) return { authUrl: connector.authUrl(userId, signalId, fromApp) };
    return { needsPassword: true };
  }
  if (findSignal(signalId)?.provider) throw new AppError(409, "That sign-in is not set up on the server yet");
  return connectSignal(db, userId, signalId);
}

export async function disconnect(
  db: Db,
  connectors: Connector[],
  userId: string,
  signalId: string,
  deleteData: boolean,
) {
  await connectorFor(connectors, signalId)?.revoke(userId, signalId);
  return disconnectSignal(db, userId, signalId, deleteData);
}

/** The one path by which any connector stores data. Repeated source IDs are ignored unless `update` is set. */
export async function captureItem(
  db: Db,
  userId: string,
  signalId: string,
  item: NewItem,
  { update = false } = {},
) {
  const [connection] = await db.query<{ id: string }>(
    "select id from connections where user_id = $1 and signal = $2 and status = 'connected'",
    [userId, signalId],
  );
  if (!connection) throw new AppError(409, "That signal is not connected");

  // PostgreSQL text cannot hold NUL, and one bad message must not stall a whole sync.
  const clean = (text: string) => text.replaceAll("\u0000", "");
  const rows = await db.query(
    `insert into items (user_id, connection_id, source_id, kind, occurred_at, title, snippet, starts_at, body)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (connection_id, source_id) ${
       update
         ? "do update set title = excluded.title, snippet = excluded.snippet, occurred_at = excluded.occurred_at, starts_at = excluded.starts_at, body = excluded.body"
         : "do nothing"
     }
     returning id`,
    [
      userId,
      connection.id,
      clean(item.sourceId ?? randomUUID()),
      item.kind,
      item.occurredAt ? new Date(item.occurredAt) : new Date(),
      clean(item.title).slice(0, 200),
      clean(item.snippet ?? "").slice(0, 500),
      item.startsAt ? new Date(item.startsAt) : null,
      // The cap guards against enormous messages.
      clean(item.body ?? "").slice(0, MAX_BODY) || null,
    ],
  );
  return { stored: rows.length === 1 };
}

export async function listItems(
  db: Db,
  userId: string,
  limit: number,
  cursor?: string,
  filter: { query?: string; signal?: string } = {},
) {
  const [time, id] = cursor?.split("|") ?? [];
  if (cursor && (Number.isNaN(Date.parse(time)) || !/^[0-9a-f-]{36}$/i.test(id ?? ""))) {
    throw new AppError(400, "Invalid cursor");
  }
  const params: unknown[] = [userId, limit];
  const add = (value: unknown) => `$${params.push(value)}`;
  const where = ["i.user_id = $1"];
  if (cursor) where.push(`(i.occurred_at, i.id) < (${add(time)}, ${add(id)})`);
  if (filter.signal) where.push(`c.signal = ${add(filter.signal)}`);
  if (filter.query) {
    // % and _ in the search text are matched literally.
    const like = add(`%${filter.query.replace(/[\\%_]/g, "\\$&")}%`);
    where.push(`(i.title ilike ${like} or i.snippet ilike ${like} or i.body ilike ${like})`);
  }

  const rows = await db.query<any>(
    `select i.id, c.signal, i.kind, i.occurred_at, i.starts_at, i.title, i.snippet, i.body is not null as has_body
     from items i join connections c on c.id = i.connection_id
     where ${where.join(" and ")}
     order by i.occurred_at desc, i.id desc
     limit $2`,
    params,
  );
  const last = rows.at(-1);
  return {
    items: rows,
    nextCursor: rows.length === limit ? `${new Date(last.occurred_at).toISOString()}|${last.id}` : null,
  };
}

/** One item with its full text. The list leaves bodies out to stay small. */
export async function getItem(db: Db, userId: string, itemId: string) {
  const [item] = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(itemId)
    ? await db.query(
        `select i.id, c.signal, i.kind, i.occurred_at, i.starts_at, i.title, i.snippet, i.body
         from items i join connections c on c.id = i.connection_id
         where i.id = $1 and i.user_id = $2`,
        [itemId, userId],
      )
    : [];
  if (!item) throw new AppError(404, "That item was not found");
  return item;
}
