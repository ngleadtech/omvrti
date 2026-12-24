# Omvrti Signals

An MVP that captures calendar events, email, messages, phone calls and voice notes into one database: accounts (up to 100), connect and disconnect, and a captured-items feed, in the browser, on Android and iPhone, in Microsoft Teams and through an AI assistant.

## Run it (Node 20.19 or newer)

```bash
npm install
npm run setup       # once: creates .env with random keys
npm run dev:api     # terminal 1, http://localhost:3000
npm run dev:web     # terminal 2, open http://localhost:5173
```

For Google Calendar, paste your OAuth client ID and secret into `.env` and restart the API. The Google Cloud client is a **Web application** with the redirect address `http://localhost:3000/api/oauth/google/callback`.

For Outlook, add `MICROSOFT_CLIENT_ID` and `MICROSOFT_CLIENT_SECRET`. Register the app in Microsoft Entra for **accounts in any organizational directory and personal Microsoft accounts**, with a **Web** redirect address of `http://localhost:3000/api/oauth/microsoft/callback`.

No database setup is needed: without `DATABASE_URL` the API uses an embedded PostgreSQL stored in `apps/api/.data`. Do not commit `.env`.

Checks: `npm test` and `npm run typecheck`. To test against a PostgreSQL server, set `TEST_DATABASE_URL` to an empty database.

## Status

"Works" means confirmed by hand on the deployed site. "Simulator only" means automated tests pass against a stand-in for the provider.

| Signal or surface | How | State |
| --- | --- | --- |
| Google Calendar | Pushed by Google on a public address, with a check every 30 seconds as backup | Polling works; push tried only against a simulated Google |
| Outlook email, Outlook Calendar | Pushed by Microsoft on a public address, with a check every 30 seconds as backup; email keeps the full text | Polling works; push and full text not yet tried live |
| Slack | Pushed by Slack when a signing secret is set; otherwise checked every 30 seconds | Polling works; push tried only against a simulated Slack |
| Microsoft Teams chat | Microsoft notifies the server | Simulator only |
| Apple Mail (iCloud) | Checked every 60 seconds with an app-specific password; keeps the full text | Simulator only |
| Apple Siri (substitute) | Notes typed or dictated in the app, or sent by an Apple Shortcut | Shortcut not yet tested |
| Android phone | Call log, read by the Android app; also voice notes | Not yet tested on a phone |
| Web app, Teams tab | Same React screens | Works |
| MCP server | For Glean and other assistants | Works with MCP Inspector; not connected to Glean |
| Android app | Capacitor | Not yet tested on a phone |
| iPhone app | Capacitor | Project generated; not yet built in Xcode |
| iPhone call history | iOS gives apps no access to it | Not possible |

## Apple Mail

Needs only `TOKEN_ENCRYPTION_KEY` on the server. Create an app-specific password at account.apple.com (**Sign-In and Security > App-Specific Passwords**; the account needs two-factor authentication), then connect **Apple Mail (iCloud)** in the app with your iCloud address and that password. The password is stored encrypted, is never sent to AI assistants, and can be revoked at Apple. It gives access to more than reading mail, which is why the server only opens the Inbox read-only; use a test account.

## Siri

Connect **Apple Siri voice notes**, open **Send notes from a Shortcut** and copy the token. In the iPhone Shortcuts app, create a shortcut with **Dictate Text**, then **Get Contents of URL**: `POST https://<host>/api/ingest`, header `Authorization: Bearer <token>`, JSON body with a text field `text` set to the dictated text. Say its name to Siri.

## Deploy (one HTTPS address for API and web)

On Render: **New > Blueprint**, pick this repository (set **Blueprint Path** to `omvrti-signals/render.yaml`; keep `rootDir` in that file only if the project sits in that folder), and fill in the values it asks for. `render.yaml` creates the web service and PostgreSQL database. Then add these redirect addresses at each provider, replacing the host with yours:

- `https://<host>/api/oauth/google/callback`
- `https://<host>/api/oauth/microsoft/callback`
- `https://<host>/api/oauth/slack/callback`

On another host: build with `npm ci --include=dev && npm run build`, start with `npm start`, and set the variables in `.env.example`. The server creates its tables on start.

For Slack, create an app in your own workspace and add these **User Token Scopes**: `channels:history, groups:history, im:history, mpim:history, channels:read, groups:read, im:read, mpim:read, users:read`.

To have Slack push messages instead of being polled:

1. Copy the **Signing Secret** from the Slack app's **Basic Information** page into `SLACK_SIGNING_SECRET` on the server, and let it restart.
2. In **Event Subscriptions**, turn events on and set the Request URL to `PUBLIC_URL/api/webhooks/slack`.
3. Under **Subscribe to events on behalf of users**, add `message.channels`, `message.groups`, `message.im` and `message.mpim`, then save.

Everything is still read in full every 5 minutes, to catch anything Slack did not deliver.

Google and Outlook push need no setup. When the server has a public HTTPS address (`PUBLIC_URL`, or Render's own), each connected Google Calendar and Outlook account is subscribed within 30 seconds, and the subscription is renewed before it runs out. Google calls `/api/webhooks/google` and Microsoft calls `/api/webhooks/outlook`. A push only says that something changed; the server then reads the change as it does when polling. If a subscription is refused, the log says why and polling carries on.

## Teams chat

Uses the same Microsoft app registration as Outlook, with the delegated Graph permissions `Chat.Read` and `User.Read`. Sign in with a work or school account; personal accounts have no chat access. It is offered only when the server has a public HTTPS address, because Microsoft calls `/api/webhooks/teams` when a message arrives. Microsoft allows polling Teams only once a day, so this connector does not poll.

## Microsoft Teams tab

`npm run teams -- https://your-app.example.com` writes `dist/omvrti-teams.zip`. In Teams: **Apps > Manage your apps > Upload an app > Upload a custom app** (custom app upload must be allowed by the tenant). The same screens run as a personal tab. Provider sign-in opens in the browser, because those pages refuse to load inside a tab.

## Glean and other AI assistants

The API includes an MCP server at `/mcp` (Streamable HTTP). In the app, create a key, then add the server to the assistant with that key as `Authorization: Bearer <key>`. Tools: `list_signals`, `search_captured_items`, `get_item` (full text), `connect_signal`, `disconnect_signal`.

In Glean an administrator adds it under **Platform > Tools** as an MCP server using **API Key** authentication. That key belongs to one person, so everyone using that Glean server sees that person's data: acceptable for a demonstration only. Production needs OAuth, so that each Glean user signs in as themselves.

Without Glean, try it with `npx @modelcontextprotocol/inspector`.

## Android

Deploy first, because a phone cannot reach `localhost` on your computer. You need Node 22 or newer and Android Studio 2025.2.1 or newer. Then, from `apps/web`:

```bash
VITE_API_URL=https://your-app.example.com npm run build
npx cap sync android
npx cap open android
```

In Android Studio, choose your phone and press Run. To make an APK to share: **Build > Generate App Bundles or APKs > Generate APKs**.

Sign-in opens in the phone's browser and returns through `ai.omvrti.signals://`, declared in `android/app/src/main/AndroidManifest.xml`.

**Call log:** connect **Android calls and voice notes**, then tap **Capture my call log** and allow access. Numbers, names, times and durations of the past day's calls are saved, and new ones are sent while the app is open. The code is `CallLogPlugin.java`. Install through Android Studio over USB: Android may refuse call log access to an APK installed from a file, and Google Play allows this permission only for a few kinds of app, so this is for demonstration.

## iPhone

On a Mac with Xcode 26 or newer. From `apps/web`:

```bash
VITE_API_URL=https://your-app.example.com npm run build
npx cap sync ios
npx cap open ios
```

In Xcode: select the **App** target, **Signing & Capabilities**, choose your Apple ID as the **Team** (a free Personal Team works; change the bundle identifier if Xcode says it is taken). Plug in the iPhone, pick it as the destination and press Run. The first time, turn on **Developer Mode** (Settings > Privacy & Security) and trust your developer certificate (Settings > General > VPN & Device Management). An app signed with a free account stops opening after 7 days; run it again from Xcode to renew it.

## CI

`.github/workflows/ci.yml` runs the checks and tests, builds a debug APK, and can compile the iPhone app. GitHub runs workflows only from the repository's top folder, so move it there once:

```bash
mkdir -p ../.github/workflows
mv .github/workflows/ci.yml ../.github/workflows/omvrti-signals.yml
```

## Layout

- `apps/api/src/core.ts` - shared logic; every connector stores data through `captureItem`
- `apps/api/src/app.ts` - REST API
- `apps/api/src/connectors/oauth.ts` - sign-in, token refresh and polling shared by connectors
- `apps/api/src/connectors/google.ts` - Google Calendar
- `apps/api/src/connectors/microsoft.ts` - Outlook mail and calendar
- `apps/api/src/connectors/teams.ts` - Teams chats, pushed by Microsoft
- `apps/api/src/connectors/slack.ts` - Slack messages
- `apps/api/src/connectors/applemail.ts` - iCloud mail over IMAP
- `apps/api/src/signals.ts` - the eight signals
- `apps/api/src/db.ts` - schema and database access
- `apps/web/src` - React screens
- `apps/web/android`, `apps/web/ios` - the two phone app projects

## API

| Method and path | Purpose |
| --- | --- |
| `POST /api/auth/register`, `/api/auth/login` | Returns a sign-in token |
| `GET /api/signals` | Status of the eight signals |
| `POST /api/signals/:id/connect`, `/disconnect` | Disconnect takes `{"deleteData": true}` to erase items |
| `GET /api/oauth/:provider/callback`, `POST /api/oauth/:provider/complete` | Provider sign-in |
| `POST /api/signals/apple_mail/credentials` | Connect iCloud mail with an app-specific password |
| `POST /api/signals/:id/notes` | Save a note from the signed-in app |
| `POST /api/signals/android_voice/calls` | Calls sent by the Android app |
| `POST /api/ingest` | Save a note using a connection's own token |
| `GET /api/items?limit=&cursor=` | Captured items, newest first |
| `GET /api/items/:id` | One item with its full text |

## Known limits

- Google and Outlook announce changes to a public HTTPS server and are also checked every 30 seconds, so a missed push costs at most one check. How fast a push arrives is up to the provider: Microsoft quotes under a minute on average and up to 3 minutes for mail. Teams chat and Slack (with a signing secret) push their messages. The screen asks the server every 5 seconds.
- Slack names only one person on each event, so every other connected member costs one history read per message. Larger workspaces need `apps.event.authorizations.list` and a job queue.
- Apple Mail covers the iCloud Inbox only; other mailboxes on an iPhone are not reached.
- Calls are captured only while the Android app is open, and at most 200 from the past day.
- Accounts are checked one after another, which suits a demonstration, not many users.
- Sign-ins last 7 days and cannot be withdrawn from the server before then. Rate limits count per network address.
- Outlook mail covers new messages in the Inbox from the last day onward. The subject, sender and full message text (up to 100,000 characters) are stored, not attachments. The text is not encrypted in the database.
- Outlook Calendar covers the next 180 days.
- Slack thread replies, edits and deletions are not captured.
- Teams channel posts, edits and deletions are not captured. If the host sleeps (Render's free plan), messages can arrive late.
- Disconnecting Outlook erases the stored token. To withdraw consent too, remove the app in your Microsoft account.
- Google sign-in expires after 7 days while the Google app is in Testing; the app then shows "Reconnect needed".
- Sign-in from the Android and iPhone apps has not been run on a device.
- The feed checks for new items every 5 seconds and shows the latest 50.
- The web app keeps the sign-in token in browser storage.
- Sign-in uses the backend's own password hashing (scrypt); there is no password reset.
