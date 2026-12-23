# Omvrti Signals

An MVP that captures calendar events, email, messages and voice notes into one database: accounts (up to 100), connect and disconnect, and a captured-items feed, in the browser, in Microsoft Teams and through an AI assistant.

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
| Google Calendar | Checked every 30 seconds | Works |
| Outlook email, Outlook Calendar | Checked every 30 seconds; email keeps the full text | Works; full text not yet tried live |
| Slack | Checked every 30 seconds | Works |
| Microsoft Teams chat | Microsoft notifies the server | Simulator only |
| Apple Siri, Android voice notes (substitutes) | Typed or dictated in the app, or posted to `/api/ingest` | Siri Shortcut and phone not yet tested |
| Apple Mail | | Not built |
| Web app, Teams tab | Same React screens | Works |
| MCP server | For Glean and other assistants | Works with MCP Inspector; not connected to Glean |
| Android app | Capacitor | Not yet tested on a phone |
| iPhone app, call history | | Not built |

## Siri, without an iPhone app

Connect **Apple Siri voice notes**, open **Send notes from a Shortcut** and copy the token. In the iPhone Shortcuts app, create a shortcut with **Dictate Text**, then **Get Contents of URL**: `POST https://<host>/api/ingest`, header `Authorization: Bearer <token>`, JSON body with a text field `text` set to the dictated text. Say its name to Siri.

## Deploy (one HTTPS address for API and web)

On Render: **New > Blueprint**, pick this repository (set **Blueprint Path** to `omvrti-signals/render.yaml`; keep `rootDir` in that file only if the project sits in that folder), and fill in the values it asks for. `render.yaml` creates the web service and PostgreSQL database. Then add these redirect addresses at each provider, replacing the host with yours:

- `https://<host>/api/oauth/google/callback`
- `https://<host>/api/oauth/microsoft/callback`
- `https://<host>/api/oauth/slack/callback`

On another host: build with `npm ci --include=dev && npm run build`, start with `npm start`, and set the variables in `.env.example`. The server creates its tables on start.

For Slack, create an app in your own workspace and add these **User Token Scopes**: `channels:history, groups:history, im:history, mpim:history, channels:read, groups:read, im:read, mpim:read, users:read`.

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

## iOS

Not set up yet: `npx cap add ios`, then register the `ai.omvrti.signals` URL scheme.

## Layout

- `apps/api/src/core.ts` - shared logic; every connector stores data through `captureItem`
- `apps/api/src/app.ts` - REST API
- `apps/api/src/connectors/oauth.ts` - sign-in, token refresh and polling shared by connectors
- `apps/api/src/connectors/google.ts` - Google Calendar
- `apps/api/src/connectors/microsoft.ts` - Outlook mail and calendar
- `apps/api/src/connectors/teams.ts` - Teams chats, pushed by Microsoft
- `apps/api/src/connectors/slack.ts` - Slack messages
- `apps/api/src/signals.ts` - the eight signals
- `apps/api/src/db.ts` - schema and database access
- `apps/web/src` - React screens

## API

| Method and path | Purpose |
| --- | --- |
| `POST /api/auth/register`, `/api/auth/login` | Returns a sign-in token |
| `GET /api/signals` | Status of the eight signals |
| `POST /api/signals/:id/connect`, `/disconnect` | Disconnect takes `{"deleteData": true}` to erase items |
| `GET /api/oauth/:provider/callback`, `POST /api/oauth/:provider/complete` | Provider sign-in |
| `POST /api/signals/:id/notes` | Save a note from the signed-in app |
| `POST /api/ingest` | Save a note using a connection's own token |
| `GET /api/items?limit=&cursor=` | Captured items, newest first |
| `GET /api/items/:id` | One item with its full text |

## Known limits

- Google, Outlook and Slack are polled every 30 seconds; only Teams chat uses push notifications.
- The CI workflow sits in this subfolder, so GitHub does not run it yet; it needs to move to the repository root.
- Outlook mail covers new messages in the Inbox from the last day onward. The subject, sender and full message text (up to 100,000 characters) are stored, not attachments. The text is not encrypted in the database.
- Outlook Calendar covers the next 180 days.
- Slack thread replies, edits and deletions are not captured.
- Teams channel posts, edits and deletions are not captured. If the host sleeps (Render's free plan), messages can arrive late.
- Disconnecting Outlook erases the stored token. To withdraw consent too, remove the app in your Microsoft account.
- Google sign-in expires after 7 days while the Google app is in Testing; the app then shows "Reconnect needed".
- Sign-in from the Android app has not been run on a device. iOS is not set up.

- The feed checks for new items every 5 seconds and shows the latest 50.
- The web app keeps the sign-in token in browser storage.
- Sign-in uses the backend's own password hashing (scrypt); there is no password reset.
