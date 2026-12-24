import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";
import { AppleMail } from "./connectors/applemail.js";
import { GoogleCalendar } from "./connectors/google.js";
import { MicrosoftOutlook } from "./connectors/microsoft.js";
import { SlackMessages } from "./connectors/slack.js";
import { TeamsChat } from "./connectors/teams.js";
import { OAuthConnector, type OAuthConfig } from "./connectors/oauth.js";
import type { Connector } from "./core.js";
import { openDb } from "./db.js";

try {
  // Local development reads the .env file in the project folder; hosts set real variables.
  process.loadEnvFile(fileURLToPath(new URL("../../../.env", import.meta.url)));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
const env = process.env;
if (env.NODE_ENV === "production" && (!env.JWT_SECRET || env.JWT_SECRET.length < 32 || !env.DATABASE_URL)) {
  throw new Error("Production needs DATABASE_URL and a JWT_SECRET of at least 32 characters");
}

const db = await openDb(env.DATABASE_URL, fileURLToPath(new URL("../.data", import.meta.url)));
const publicUrl = env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${env.PORT || 3000}`;
const appUrl = env.APP_URL || (env.NODE_ENV === "production" ? publicUrl : "http://localhost:5173");

// A provider is switched on by putting its client ID and secret in the environment.
function oauthConfig(provider: "google" | "microsoft" | "slack"): OAuthConfig | undefined {
  const prefix = provider.toUpperCase();
  const clientId = env[`${prefix}_CLIENT_ID`];
  if (!clientId) return undefined;
  const clientSecret = env[`${prefix}_CLIENT_SECRET`];
  if (!clientSecret || !/^[0-9a-f]{64}$/i.test(env.TOKEN_ENCRYPTION_KEY ?? "")) {
    throw new Error(`${prefix} sign-in needs ${prefix}_CLIENT_SECRET and a 64-character hex TOKEN_ENCRYPTION_KEY`);
  }
  return {
    clientId,
    clientSecret,
    redirectUri: `${publicUrl}/api/oauth/${provider}/callback`,
    key: Buffer.from(env.TOKEN_ENCRYPTION_KEY!, "hex"),
  };
}

const connectors: Connector[] = [];
// Apple Mail needs no developer registration, only the key that encrypts stored passwords.
if (/^[0-9a-f]{64}$/i.test(env.TOKEN_ENCRYPTION_KEY ?? "")) {
  connectors.push(new AppleMail(db, Buffer.from(env.TOKEN_ENCRYPTION_KEY!, "hex")));
}
const googleConfig = oauthConfig("google");
if (googleConfig) connectors.push(new GoogleCalendar(db, googleConfig));
const microsoftConfig = oauthConfig("microsoft");
if (microsoftConfig) connectors.push(new MicrosoftOutlook(db, microsoftConfig));
// Teams chat needs Microsoft to reach this server, so it is offered only on a public HTTPS address.
if (microsoftConfig && publicUrl.startsWith("https://")) {
  // Channels need an administrator's approval at Microsoft, so they are off unless asked for.
  connectors.push(new TeamsChat(db, microsoftConfig, `${publicUrl}/api/webhooks/teams`, fetch, console.error, env.TEAMS_CHANNELS === "true"));
}
const slackConfig = oauthConfig("slack");
if (slackConfig) connectors.push(new SlackMessages(db, slackConfig, fetch, env.SLACK_SIGNING_SECRET));

// Google and Microsoft can announce changes only to a public HTTPS address.
if (publicUrl.startsWith("https://")) {
  for (const connector of connectors) {
    if (connector instanceof GoogleCalendar) connector.pushUrl = `${publicUrl}/api/webhooks/google`;
    if (connector instanceof MicrosoftOutlook) connector.pushUrl = `${publicUrl}/api/webhooks/outlook`;
  }
}

// Who may register. On the live server an empty list means nobody new.
const invited = (env.ALLOWED_EMAILS ?? "").split(",").map((email) => email.trim()).filter(Boolean);

const app = await buildApp({
  allowedEmails: invited.length || env.NODE_ENV === "production" ? invited : undefined,
  connectors,
  appUrl,
  db,
  // Without JWT_SECRET (local development) sign-ins end when the server restarts.
  jwtSecret: env.JWT_SECRET || randomBytes(32).toString("hex"),
  corsOrigins: (env.CORS_ORIGINS || "http://localhost:5173,capacitor://localhost,https://localhost").split(","),
  logger: true,
  // Without this every caller behind the host's proxy would share one rate limit.
  trustProxyHops: Number(env.TRUST_PROXY_HOPS || (env.RENDER ? 1 : 0)),
});

for (const connector of connectors) {
  if (connector instanceof OAuthConnector) connector.reportError = (error) => app.log.error(error);
}

await app.listen({ port: Number(env.PORT || 3000), host: "0.0.0.0" });

// Check connected accounts every 30 seconds, never overlapping.
let syncing = false;
const poller = setInterval(async () => {
  if (syncing) return;
  syncing = true;
  try {
    await Promise.all(connectors.map((c) => c.syncAll((error) => app.log.error(error))));
  } catch (error) {
    app.log.error(error);
  } finally {
    syncing = false;
  }
}, 30_000);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    clearInterval(poller);
    await app.close();
    await db.close();
    process.exit(0);
  });
}
