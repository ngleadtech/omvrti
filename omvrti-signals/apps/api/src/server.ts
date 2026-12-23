import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";
import { GoogleCalendar } from "./connectors/google.js";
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
const publicUrl = env.PUBLIC_URL || `http://localhost:${env.PORT || 3000}`;
const appUrl = env.APP_URL || (env.NODE_ENV === "production" ? publicUrl : "http://localhost:5173");

let google: GoogleCalendar | undefined;
if (env.GOOGLE_CLIENT_ID) {
  if (!env.GOOGLE_CLIENT_SECRET || !/^[0-9a-f]{64}$/i.test(env.TOKEN_ENCRYPTION_KEY ?? "")) {
    throw new Error("Google needs GOOGLE_CLIENT_SECRET and a 64-character hex TOKEN_ENCRYPTION_KEY");
  }
  google = new GoogleCalendar(db, {
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    redirectUri: `${publicUrl}/api/oauth/google/callback`,
    key: Buffer.from(env.TOKEN_ENCRYPTION_KEY!, "hex"),
  });
}

const app = await buildApp({
  google,
  appUrl,
  db,
  // Without JWT_SECRET (local development) sign-ins end when the server restarts.
  jwtSecret: env.JWT_SECRET || randomBytes(32).toString("hex"),
  corsOrigins: (env.CORS_ORIGINS || "http://localhost:5173,capacitor://localhost,https://localhost").split(","),
  logger: true,
  trustProxyHops: Number(env.TRUST_PROXY_HOPS || 0),
});

await app.listen({ port: Number(env.PORT || 3000), host: "0.0.0.0" });

// Check connected calendars every 30 seconds, never overlapping.
let syncing = false;
const poller = setInterval(async () => {
  if (!google || syncing) return;
  syncing = true;
  try {
    await google.syncAll((error) => app.log.error(error));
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
