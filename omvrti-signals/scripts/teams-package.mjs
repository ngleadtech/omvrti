// Builds the zip to upload to Microsoft Teams:  npm run teams -- https://your-app.onrender.com
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const address = process.argv[2];
if (!address?.startsWith("https://")) {
  console.error("Give your app's address, for example: npm run teams -- https://your-app.onrender.com");
  process.exit(1);
}
const url = new URL(address);
const root = fileURLToPath(new URL("..", import.meta.url));
const out = `${root}dist/teams`;
mkdirSync(out, { recursive: true });

const manifest = {
  $schema: "https://developer.microsoft.com/json-schemas/teams/v1.19/MicrosoftTeams.schema.json",
  manifestVersion: "1.19",
  version: "1.0.0",
  id: "6f1d3c2a-8b4e-4f57-9a1c-2d7e5b90c4a8",
  developer: {
    name: "Omvrti Signals demo",
    websiteUrl: url.origin,
    privacyUrl: `${url.origin}/privacy.html`,
    termsOfUseUrl: `${url.origin}/privacy.html`,
  },
  name: { short: "Omvrti Signals", full: "Omvrti Signals" },
  description: {
    short: "Your captured email, calendar and messages",
    full: "Connect or disconnect your signals and see what has been captured, without installing a separate app.",
  },
  icons: { color: "color.png", outline: "outline.png" },
  accentColor: "#2563EB",
  staticTabs: [
    {
      entityId: "signals",
      name: "Signals",
      contentUrl: `${url.origin}/?host=teams`,
      websiteUrl: url.origin,
      scopes: ["personal"],
    },
  ],
  validDomains: [url.host],
};

writeFileSync(`${out}/manifest.json`, JSON.stringify(manifest, null, 2));
for (const icon of ["color.png", "outline.png"]) copyFileSync(`${root}teams/${icon}`, `${out}/${icon}`);
const zip = `${root}dist/omvrti-teams.zip`;
rmSync(zip, { force: true });
execFileSync("zip", ["-qj", zip, `${out}/manifest.json`, `${out}/color.png`, `${out}/outline.png`]);
console.log(`Created ${zip}`);
