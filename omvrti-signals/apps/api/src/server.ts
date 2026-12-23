import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";
import { openDb } from "./db.js";

const env = process.env;
if (env.NODE_ENV === "production" && (!env.JWT_SECRET || env.JWT_SECRET.length < 32 || !env.DATABASE_URL)) {
  throw new Error("Production needs DATABASE_URL and a JWT_SECRET of at least 32 characters");
}

const db = await openDb(env.DATABASE_URL, fileURLToPath(new URL("../.data", import.meta.url)));
const app = await buildApp({
  db,
  // Without JWT_SECRET (local development) sign-ins end when the server restarts.
  jwtSecret: env.JWT_SECRET || randomBytes(32).toString("hex"),
  corsOrigins: (env.CORS_ORIGINS || "http://localhost:5173,capacitor://localhost,https://localhost").split(","),
  logger: true,
  trustProxyHops: Number(env.TRUST_PROXY_HOPS || 0),
});

await app.listen({ port: Number(env.PORT || 3000), host: "0.0.0.0" });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await app.close();
    await db.close();
    process.exit(0);
  });
}
