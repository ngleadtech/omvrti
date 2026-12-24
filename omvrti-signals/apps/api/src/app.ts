import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import cors from "@fastify/cors";
import jwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyRequest } from "fastify";
import { AppError, captureItem, captureRecording, disconnect, getAttachment, getItem, MAX_FILE, MAX_RECORDING_SECONDS, listItems, listSignals, startConnect, type Connector } from "./core.js";
import { AppleMail } from "./connectors/applemail.js";
import { GoogleCalendar } from "./connectors/google.js";
import { MicrosoftOutlook } from "./connectors/microsoft.js";
import { OAuthConnector, signalInState, startedInApp } from "./connectors/oauth.js";
import { SlackMessages, type SlackPayload } from "./connectors/slack.js";
import { TeamsChat, type Notification } from "./connectors/teams.js";
import type { Db } from "./db.js";
import { registerMcp } from "./mcp.js";
import { hashPassword, hashToken, verifyPassword } from "./security.js";

const MAX_USERS = 100;
/** The phone app's own link scheme, registered in its Android manifest. */
const APP_LINK = "ai.omvrti.signals://oauth";

const credentials = {
  type: "object",
  required: ["email", "password"],
  properties: {
    email: { type: "string", pattern: "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", maxLength: 200 },
    password: { type: "string", minLength: 10, maxLength: 200 },
  },
};

const note = {
  type: "object",
  required: ["text"],
  properties: {
    text: { type: "string", minLength: 1, maxLength: 5000 },
    title: { type: "string", maxLength: 200 },
    id: { type: "string", maxLength: 200 },
    occurredAt: { type: "string", format: "date-time" },
  },
};

type Note = { text: string; title?: string; id?: string; occurredAt?: string };
const toItem = (n: Note) => ({
  kind: "voice_note",
  sourceId: n.id,
  title: n.title || "Voice note",
  snippet: n.text,
  occurredAt: n.occurredAt,
});

const phoneCalls = {
  type: "object",
  required: ["calls"],
  properties: {
    calls: {
      type: "array",
      maxItems: 200,
      items: {
        type: "object",
        required: ["type", "startedAt", "seconds"],
        properties: {
          number: { type: "string", maxLength: 200 },
          name: { type: "string", maxLength: 200 },
          type: { type: "integer" },
          startedAt: { type: "integer", minimum: 0, maximum: 4_102_444_800_000 },
          seconds: { type: "integer", minimum: 0 },
        },
      },
    },
  },
};

type PhoneCall = { number?: string; name?: string; type: number; startedAt: number; seconds: number };
/** Android's call types. */
const CALL_TYPES: Record<number, string> = { 1: "Incoming call from", 2: "Outgoing call to", 3: "Missed call from", 5: "Declined call from" };

function callItem({ number = "", name = "", type, startedAt, seconds }: PhoneCall) {
  const length = seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`;
  return {
    kind: "call",
    sourceId: `call:${startedAt}:${number}`,
    title: `${CALL_TYPES[type] ?? "Call with"} ${name || number || "an unknown number"}`,
    snippet: [name ? number : "", seconds ? length : ""].filter(Boolean).join(" · "),
    occurredAt: new Date(startedAt).toISOString(),
  };
}

export interface Options {
  db: Db;
  jwtSecret: string;
  corsOrigins?: string[];
  logger?: boolean;
  trustProxyHops?: number;
  /** Providers that have credentials configured. */
  connectors?: Connector[];
  /** Where the browser returns after a provider sign-in. */
  appUrl?: string;
  /** Email addresses that may register. Leave out to let anyone. */
  allowedEmails?: string[];
}

export async function buildApp({ db, jwtSecret, corsOrigins = [], logger = false, trustProxyHops = 0, connectors = [], appUrl = "", allowedEmails }: Options) {
  const invited = allowedEmails && new Set(allowedEmails.map((email) => email.trim().toLowerCase()));
  const app = Fastify({
    // Query strings can carry sign-in codes, so they are kept out of the logs.
    logger: logger && {
      serializers: { req: (r: { method: string; url: string }) => ({ method: r.method, url: r.url.split("?")[0] }) },
    }, bodyLimit: 64 * 1024, trustProxy: (_address: string, hop: number) => hop < trustProxyHops });
  // Messages written for people are passed on; unexpected errors are logged, not shown.
  app.setErrorHandler((error: Error & { statusCode?: number }, req, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 500) req.log.error(error);
    const message = status >= 500 && !(error instanceof AppError) ? "Something went wrong" : error.message;
    return reply.code(status).send({ statusCode: status, message });
  });
  await app.register(cors, { origin: corsOrigins });
  await app.register(jwt, { secret: jwtSecret, sign: { expiresIn: "7d" } });
  await app.register(rateLimit, { max: 300, timeWindow: "1 minute" });

  // Lets Microsoft Teams show the web app in a tab, and blocks other framing.
  app.addHook("onSend", async (_req, reply) => {
    reply.header(
      "content-security-policy",
      "frame-ancestors 'self' https://teams.microsoft.com https://*.teams.microsoft.com https://*.cloud.microsoft",
    );
    reply.header("x-content-type-options", "nosniff");
  });

  const userId = async (req: FastifyRequest) => {
    try {
      const { sub } = await req.jwtVerify<{ sub: string }>();
      const [user] = await db.query("select id from users where id = $1", [sub]);
      if (user) return sub;
    } catch {
      // fall through to the 401 below
    }
    throw new AppError(401, "Please sign in");
  };

  const authLimit = { rateLimit: { max: 10, timeWindow: "1 minute" } };
  const session = (id: string) => ({ token: app.jwt.sign({ sub: id }) });

  app.post<{ Body: { email: string; password: string } }>(
    "/api/v1/auth/register",
    { schema: { body: credentials }, config: authLimit },
    async (req, reply) => {
      const email = req.body.email.toLowerCase();
      if (invited && !invited.has(email)) {
        throw new AppError(403, "Sign-up is by invitation. Ask the owner to add your email address.");
      }
      const passwordHash = await hashPassword(req.body.password);
      const id = await db.tx(async (query) => {
        // Serializes sign-ups so the user cap holds under concurrent requests.
        await query("select pg_advisory_xact_lock(1)");
        const [{ count }] = await query<{ count: number }>("select count(*)::int as count from users");
        if (count >= MAX_USERS) throw new AppError(403, "This MVP is full (100 users)");
        const [user] = await query<{ id: string }>(
          `insert into users (email, password_hash) values ($1, $2)
           on conflict (email) do nothing returning id`,
          [email, passwordHash],
        );
        if (!user) throw new AppError(409, "That email is already registered");
        return user.id;
      });
      return reply.code(201).send(session(id));
    },
  );

  app.post<{ Body: { email: string; password: string } }>(
    "/api/v1/auth/login",
    { schema: { body: credentials }, config: authLimit },
    async (req) => {
      const [user] = await db.query<{ id: string; password_hash: string }>(
        "select id, password_hash from users where email = $1",
        [req.body.email.toLowerCase()],
      );
      if (!user || !(await verifyPassword(req.body.password, user.password_hash))) {
        throw new AppError(401, "Wrong email or password");
      }
      return session(user.id);
    },
  );

  app.get("/api/v1/signals", async (req) =>
    listSignals(db, await userId(req), connectors.flatMap((c) => c.signals)),
  );

  app.post<{ Params: { id: string } }>("/api/v1/signals/:id/connect", async (req) => {
    const user = await userId(req);
    const fromApp = (req.body as { app?: boolean } | undefined)?.app === true;
    return startConnect(db, connectors, user, req.params.id, fromApp);
  });

  // The provider redirects the browser here. The code is handed to the web app, which
  // finishes the connection with the user's own sign-in (see OAuthConnector.complete).
  app.get<{ Params: { provider: string }; Querystring: { code?: string; state?: string; error?: string } }>(
    "/api/oauth/:provider/callback",
    async (req, reply) => {
      const { provider } = req.params;
      if (!["google", "microsoft", "slack"].includes(provider)) throw new AppError(404, "Unknown provider");
      const { code, state, error } = req.query;
      const fragment = new URLSearchParams({
        oauth: provider,
        ...(code && state ? { code, state } : { error: error ?? "failed" }),
      });
      reply.header("referrer-policy", "no-referrer").header("cache-control", "no-store");
      if (!startedInApp(state)) return reply.redirect(`${appUrl}/#${fragment}`);

      // Browsers may not follow a redirect into an app by themselves, so there is a link too.
      // URLSearchParams has already encoded everything but "&".
      const link = `${APP_LINK}?${fragment}`.replaceAll("&", "&amp;");
      return reply.type("text/html; charset=utf-8").send(
        `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">` +
          `<meta http-equiv="refresh" content="0;url=${link}"><title>Omvrti Signals</title>` +
          `<p style="font: 1.2rem sans-serif; text-align: center; margin-top: 30vh">` +
          `<a href="${link}">Return to Omvrti Signals</a></p>`,
      );
    },
  );

  app.post<{ Params: { provider: string }; Body: { code: string; state: string } }>(
    "/api/v1/oauth/:provider/complete",
    {
      schema: {
        body: {
          type: "object",
          required: ["code", "state"],
          properties: { code: { type: "string" }, state: { type: "string" } },
        },
      },
    },
    async (req) => {
      const user = await userId(req);
      // Outlook and Teams share Microsoft's sign-in, so the signal picks between them.
      const ofProvider = connectors.filter((c) => c instanceof OAuthConnector && c.provider === req.params.provider) as OAuthConnector[];
      const connector = ofProvider.find((c) => c.signals.includes(signalInState(req.body.state))) ?? ofProvider[0];
      if (!connector) throw new AppError(409, "That sign-in is not set up on the server yet");
      return connector.complete(user, req.body.code, req.body.state);
    },
  );

  // Microsoft calls this for Teams chat: once to check the address, then for each new message.
  const teams = connectors.find((c) => c instanceof TeamsChat);
  if (teams) {
    app.post<{ Querystring: { validationToken?: string }; Body: { value?: Notification[] } }>(
      "/api/webhooks/teams",
      { config: { rateLimit: { max: 3000, timeWindow: "1 minute" } } },
      async (req, reply) => {
        const { validationToken } = req.query;
        if (validationToken !== undefined) return reply.type("text/plain; charset=utf-8").send(validationToken);
        teams.notify(Array.isArray(req.body?.value) ? req.body.value : []);
        return reply.code(202).send();
      },
    );
  }

  // Outlook mail and calendar pushes, checked and answered like the Teams ones.
  const outlook = connectors.find((c) => c instanceof MicrosoftOutlook);
  if (outlook?.pushUrl) {
    app.post<{ Querystring: { validationToken?: string }; Body: { value?: Notification[] } }>(
      "/api/webhooks/outlook",
      { config: { rateLimit: { max: 3000, timeWindow: "1 minute" } } },
      async (req, reply) => {
        const { validationToken } = req.query;
        if (validationToken !== undefined) return reply.type("text/plain; charset=utf-8").send(validationToken);
        outlook.receive(Array.isArray(req.body?.value) ? req.body.value : []);
        return reply.code(202).send();
      },
    );
  }

  const google = connectors.find((c) => c instanceof GoogleCalendar);
  if (google?.pushUrl) {
    app.register(async (scope) => {
      // Everything Google sends is in the headers, whatever body type it names.
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser("*", { parseAs: "string" }, (_req, body, done) => done(null, body));
      scope.post(
        "/api/webhooks/google",
        { config: { rateLimit: { max: 3000, timeWindow: "1 minute" } } },
        async (req, reply) => {
          google.receive(req.headers["x-goog-channel-token"], req.headers["x-goog-resource-state"]);
          return reply.code(200).send();
        },
      );
    });
  }

  const slack = connectors.find((c) => c instanceof SlackMessages);
  if (slack?.push) {
    // Its own scope: the signature is checked against the exact text Slack sent.
    app.register(async (scope) => {
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => done(null, body));
      scope.post<{ Body: string }>(
        "/api/webhooks/slack",
        { config: { rateLimit: { max: 3000, timeWindow: "1 minute" } } },
        async (req, reply) => {
          const { "x-slack-request-timestamp": time, "x-slack-signature": signature } = req.headers;
          if (!slack.signed(req.body, time, signature)) throw new AppError(401, "Not signed by Slack");
          const payload: SlackPayload = JSON.parse(req.body);
          if (payload.type === "url_verification") return { challenge: payload.challenge };
          if (payload.type === "event_callback") slack.notify(payload);
          return reply.code(200).send();
        },
      );
    });
  }

  // Apple Mail: the app-specific password comes from the signed-in person's own screen.
  app.post<{ Body: { email: string; password: string } }>(
    "/api/v1/signals/apple_mail/credentials",
    {
      schema: {
        body: {
          type: "object",
          required: ["email", "password"],
          properties: {
            email: { type: "string", pattern: "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", maxLength: 200 },
            password: { type: "string", minLength: 8, maxLength: 100 },
          },
        },
      },
      // Keeps this server from being used to guess passwords at Apple.
      config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
    },
    async (req) => {
      const user = await userId(req);
      const mail = connectors.find((c) => c instanceof AppleMail);
      if (!mail) throw new AppError(409, "Apple Mail is not set up on the server yet");
      return mail.connectPassword(user, req.body.email, req.body.password);
    },
  );

  app.post<{ Params: { id: string }; Body: { deleteData?: boolean } }>(
    "/api/v1/signals/:id/disconnect",
    {
      schema: { body: { type: "object", properties: { deleteData: { type: "boolean" } } } },
    },
    async (req) => {
      const user = await userId(req);
      return disconnect(db, connectors, user, req.params.id, req.body.deleteData ?? false);
    },
  );

  // A note typed or dictated inside the signed-in app.
  app.post<{ Params: { id: string }; Body: Note }>(
    "/api/v1/signals/:id/notes",
    { schema: { body: note } },
    async (req, reply) => {
      const user = await userId(req);
      if (!["apple_siri", "android_voice"].includes(req.params.id)) {
        throw new AppError(404, "That signal does not take notes");
      }
      return reply.code(201).send(await captureItem(db, user, req.params.id, toItem(req.body)));
    },
  );

  // Recent calls read by the Android app. Sending the same call again changes nothing.
  app.post<{ Body: { calls: PhoneCall[] } }>(
    "/api/v1/signals/android_voice/calls",
    { schema: { body: phoneCalls } },
    async (req) => {
      const user = await userId(req);
      let stored = 0;
      for (const call of req.body.calls) {
        if ((await captureItem(db, user, "android_voice", callItem(call))).stored) stored++;
      }
      return { stored };
    },
  );

  // For an Apple Shortcut or a device: authenticates with the connection's own token.
  app.post<{ Body: Note }>("/api/v1/ingest", { schema: { body: note } }, async (req, reply) => {
    const token = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
    const [connection] = await db.query<{ user_id: string; signal: string }>(
      "select user_id, signal from connections where ingest_token_hash = $1 and status = 'connected'",
      [hashToken(token)],
    );
    if (!connection) throw new AppError(401, "Invalid or disconnected token");
    return reply.code(201).send(await captureItem(db, connection.user_id, connection.signal, toItem(req.body)));
  });

  // The body is the audio itself. In its own scope, so only this route accepts audio.
  app.register(async (scope) => {
    scope.addContentTypeParser(/^audio\//, { parseAs: "buffer" }, (_req, body, done) => done(null, body));
    scope.post<{ Params: { id: string }; Querystring: { seconds: number }; Body: unknown }>(
      "/api/v1/signals/:id/recordings",
      {
        bodyLimit: MAX_FILE,
        config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
        // Checked before the upload is read.
        onRequest: async (req) => void (await userId(req)),
        schema: {
          querystring: {
            type: "object",
            required: ["seconds"],
            properties: { seconds: { type: "integer", minimum: 1, maximum: MAX_RECORDING_SECONDS } },
          },
        },
      },
      async (req, reply) => {
        if (!Buffer.isBuffer(req.body)) throw new AppError(415, "That audio format is not supported");
        const owner = await userId(req);
        const type = req.headers["content-type"] ?? "";
        return reply.code(201).send(await captureRecording(db, owner, req.params.id, req.body, type, req.query.seconds));
      },
    );
  });

  app.get<{ Querystring: { limit?: number; cursor?: string } }>(
    "/api/v1/items",
    {
      schema: {
        querystring: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 100 },
            cursor: { type: "string" },
          },
        },
      },
    },
    async (req) => listItems(db, await userId(req), req.query.limit ?? 50, req.query.cursor),
  );

  app.get<{ Params: { id: string } }>("/api/v1/items/:id", async (req) =>
    getItem(db, await userId(req), req.params.id),
  );

  app.get<{ Params: { id: string; fileId: string } }>("/api/v1/items/:id/attachments/:fileId", async (req, reply) => {
    const file = await getAttachment(db, await userId(req), req.params.id, req.params.fileId);
    const name = encodeURIComponent(file.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
    // Always a download of unknown type: a file from a stranger must never open as a page of ours.
    return reply
      .header("content-type", "application/octet-stream")
      .header("content-disposition", `attachment; filename*=UTF-8''${name}`)
      .header("x-content-type-options", "nosniff")
      .header("cache-control", "private, no-store")
      .send(file.content);
  });

  registerMcp(app, { db, connectors, appUrl, signedInUser: userId });

  // Serves the built web app, so one HTTPS address covers mobile web and the Teams tab.
  const webDist = fileURLToPath(new URL("../../web/dist", import.meta.url));
  if (existsSync(webDist)) await app.register(fastifyStatic, { root: webDist });

  return app;
}
