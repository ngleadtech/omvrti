// Creates .env for local development. Never overwrites an existing one.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

const key = () => randomBytes(32).toString("hex");
try {
  writeFileSync(
    new URL("../.env", import.meta.url),
    `JWT_SECRET=${key()}
TOKEN_ENCRYPTION_KEY=${key()}
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
MICROSOFT_CLIENT_ID=
MICROSOFT_CLIENT_SECRET=
`,
    { flag: "wx", mode: 0o600 },
  );
  console.log("Created .env. Add your Google and Microsoft client IDs and secrets to it.");
} catch (error) {
  if (error.code !== "EEXIST") throw error;
  console.log(".env already exists; left unchanged.");
}
