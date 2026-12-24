# Omvrti Signals

An MVP that captures calendar events, email, messages, phone calls and voice notes into one database: accounts (up to 100), connect and disconnect, and a captured-items feed, in the browser, on Android and iPhone, in Microsoft Teams and through an AI assistant.

## Try it without installing

Open https://omvrti-signals.onrender.com and sign in with the account you were given. The first load can take a minute, because the free server sleeps when idle. New registrations are by invitation.

## Run it on your computer

You need Git and Node.js 22.

```bash
git clone https://github.com/ngleadtech/omvrti.git
cd omvrti/omvrti-signals
npm install
npm run setup       # once: creates .env with random keys
npm run dev:api     # terminal 1, http://localhost:3000
npm run dev:web     # terminal 2, in the same folder
```

Open http://localhost:5173 and register any email address with a password of at least 10 characters. Anyone can register on a local copy.

Without provider keys you can still use voice notes (**Apple Siri voice notes** or **Android calls and voice notes**) and Apple Mail. The other signals need the settings below. Teams chat also needs a public HTTPS address.

For Google Calendar, paste your OAuth client ID and secret into `.env` and restart the API. The Google Cloud client is a **Web application** with the redirect address `http://localhost:3000/api/oauth/google/callback`.

For Outlook, add `MICROSOFT_CLIENT_ID` and `MICROSOFT_CLIENT_SECRET`. Register the app in Microsoft Entra for **accounts in any organizational directory and personal Microsoft accounts**, with a **Web** redirect address of `http://localhost:3000/api/oauth/microsoft/callback`.

No database setup is needed: without `DATABASE_URL` the API uses an embedded PostgreSQL stored in `apps/api/.data`. Do not commit `.env`.

Checks: `npm test` and `npm run typecheck`. To test against a PostgreSQL server, set `TEST_DATABASE_URL` to an empty, disposable database: some tests delete tables in it.

## Status

"Works" means confirmed by hand on the deployed site. "Simulator only" means automated tests pass against a stand-in for the provider.

| Signal or surface | How | State |
| --- | --- | --- |
| Google Calendar | Pushed by Google on a public address, with a check every 30 seconds as backup | Polling works; push tried only against a simulated Google |
| Outlook email, Outlook Calendar | Pushed by Microsoft on a public address, with a check every 30 seconds as backup; email keeps the full text | Polling works; push and full text not yet tried live |
| Slack | Pushed by Slack when a signing secret is set; otherwise checked every 30 seconds | Works, including push |
| Microsoft Teams chats and channels | Microsoft notifies the server | Simulator only |
| Apple Mail (iCloud) | Checked every 60 seconds with an app-specific password; keeps the full text | Simulator only |
| Apple Siri (substitute) | Notes typed or dictated in the app, or sent by an Apple Shortcut | Shortcut not yet tested |
| Android phone | Call log, read by the Android app; also voice notes | Call log and notes work on a phone; audio recording not yet tried on it |
| Web app, Teams tab | Same React screens | Works |
| MCP server | For Glean and other assistants | Works with MCP Inspector; not connected to Glean |
| Android app | Capacitor | Works on a phone; audio recording not yet tried |
| iPhone app | Capacitor | Not tested on an iPhone |
| iPhone call history | iOS gives apps no access to it | Not possible |

## Apple Mail

Needs only `TOKEN_ENCRYPTION_KEY` on the server. Create an app-specific password at account.apple.com (**Sign-In and Security > App-Specific Passwords**; the account needs two-factor authentication), then connect **Apple Mail (iCloud)** in the app with your iCloud address and that password. The password is stored encrypted, is never sent to AI assistants, and can be revoked at Apple. It gives access to more than reading mail, which is why the server only opens the Inbox read-only; use a test account.

## Siri

Connect **Apple Siri voice notes**, open **Send notes from a Shortcut** and copy the token. In the iPhone Shortcuts app, create a shortcut with **Dictate Text**, then **Get Contents of URL**: `POST https://<host>/api/v1/ingest`, header `Authorization: Bearer <token>`, JSON body with a text field `text` set to the dictated text. Say its name to Siri.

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

## Who can register

On a live server only the addresses in `ALLOWED_EMAILS` (comma-separated) can register. If it is empty, nobody new can; existing accounts still sign in. In Render, add it under **Environment**. The list does not prove that someone owns an address, so register your accounts soon after adding them. Local development has no restriction.

## Attachments and full text

Outlook and Apple Mail attachments are saved in PostgreSQL, up to 5 MB a file and 500 MB in all. Larger files, attached emails and cloud links are listed by name and size. Pictures inside a message are skipped. Only the owner can download a file, from the web app; AI assistants are given file names, not files. Long Slack and Teams messages keep their whole text. Files shared inside Slack or Teams are not saved: that needs more permissions at each provider.

Adding the attachments table makes Outlook mail read its past day again. Other mail and messages captured earlier are not read again.

## Voice recordings

With **Apple Siri voice notes** or **Android calls and voice notes** connected, **Record a voice note** saves up to 2 minutes of audio with the note, under the same owner-only access and storage limit as attachments. Recordings are not turned into text, so search and AI assistants cannot read what was said. The Android app asks for the microphone on first use; reinstall it to get this. Not tried in the Teams tab, which may not allow the microphone.

## Teams chats and channels

Uses the same Microsoft app registration as Outlook, with the delegated Graph permissions `Chat.Read` and `User.Read`. Sign in with a work or school account; personal accounts have no chat access. It is offered only when the server has a public HTTPS address, because Microsoft calls `/api/webhooks/teams` when a message arrives. Microsoft allows polling Teams only once a day, so this connector does not poll.

### Channels

Channels are off by default, because Microsoft requires an administrator's approval to read them. To turn them on:

1. In Microsoft Entra, open the app registration, then **API permissions > Add a permission > Microsoft Graph > Delegated permissions**. Add `Team.ReadBasic.All`, `Channel.ReadBasic.All` and `ChannelMessage.Read.All`.
2. On the same page, choose **Grant admin consent**.
3. Set `TEAMS_CHANNELS=true` on the server. Do this after step 2: without approval, Teams sign-in is refused.
4. In the app, disconnect Microsoft Teams (keeping captured items) and connect it again.

Posts and replies from the past day are read on connecting, and new ones are pushed by Microsoft. Microsoft allows one subscription per channel, so people who share a channel share it, and each person's copy is read with their own sign-in. A channel created or joined later is picked up by the daily check; reconnect to get it at once.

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

## Layout

- `apps/api/src/core.ts` - shared logic; every connector stores data through `captureItem`
- `apps/api/src/app.ts` - REST API
- `apps/api/src/connectors/oauth.ts` - sign-in, token refresh and polling shared by connectors
- `apps/api/src/connectors/google.ts` - Google Calendar
- `apps/api/src/connectors/microsoft.ts` - Outlook mail and calendar
- `apps/api/src/connectors/teams.ts` - Teams chats and channels, pushed by Microsoft
- `apps/api/src/connectors/slack.ts` - Slack messages
- `apps/api/src/connectors/applemail.ts` - iCloud mail over IMAP
- `apps/api/src/signals.ts` - the eight signals
- `apps/api/src/db.ts` - schema and database access
- `apps/web/src` - React screens
- `apps/web/android`, `apps/web/ios` - the two phone app projects

## API

Request and response examples are in [API.md](API.md). The endpoints clients call are under `/api/v1`.

| Method and path | Purpose |
| --- | --- |
| `POST /api/v1/auth/register`, `/api/v1/auth/login` | Returns a sign-in token |
| `GET /api/v1/signals` | Status of the eight signals |
| `POST /api/v1/signals/:id/connect`, `/disconnect` | Disconnect takes `{"deleteData": true}` to erase items |
| `GET /api/oauth/:provider/callback`, `POST /api/v1/oauth/:provider/complete` | Provider sign-in |
| `POST /api/v1/signals/apple_mail/credentials` | Connect iCloud mail with an app-specific password |
| `POST /api/v1/signals/:id/notes` | Save a note from the signed-in app |
| `POST /api/v1/signals/android_voice/calls` | Calls sent by the Android app |
| `POST /api/v1/ingest` | Save a note using a connection's own token |
| `GET /api/v1/items?limit=&cursor=` | Captured items, newest first |
| `GET /api/v1/items/:id` | One item with its full text |
| `GET /api/v1/items/:id/attachments/:fileId` | Downloads one saved file |
| `POST /api/v1/signals/:id/recordings?seconds=N` | Saves a voice recording (the audio is the body) |
| `GET`, `POST /api/v1/assistant-key`, `POST /api/v1/assistant-key/revoke` | Key that AI assistants use |
| `POST /mcp` | Assistant server (Model Context Protocol) |
| `POST /api/webhooks/google`, `/outlook`, `/teams`, `/slack` | Notifications from providers |

## Known limits

- Attachments and message text are not encrypted in the database. Use test mailboxes.
- The Android and iPhone apps list attachments but cannot download them. Downloads in the Teams tab are untested.
- Google and Outlook announce changes to a public HTTPS server and are also checked every 30 seconds, so a missed push costs at most one check. How fast a push arrives is up to the provider: Microsoft quotes under a minute on average and up to 3 minutes for mail. Teams chat and Slack (with a signing secret) push their messages. The screen asks the server every 5 seconds.
- Slack names only one person on each event, so every other connected member costs one history read per message. Larger workspaces need `apps.event.authorizations.list` and a job queue.
- Apple Mail covers the iCloud Inbox only; other mailboxes on an iPhone are not reached.
- Calls are captured only while the Android app is open, and at most 200 from the past day.
- Accounts are checked one after another, which suits a demonstration, not many users.
- Sign-ins last 7 days and cannot be withdrawn from the server before then. Rate limits count per network address.
- Outlook mail covers new messages in the Inbox from the last day onward. The subject, sender and full message text (up to 100,000 characters) are stored, with its attachments (see above). Neither is encrypted in the database.
- Outlook Calendar covers the next 180 days.
- Slack thread replies, edits and deletions are not captured.
- Teams channel messages are captured only when `TEAMS_CHANNELS` is on (see above). Edits and deletions are not captured. If the host sleeps (Render's free plan), messages can arrive late.
- Disconnecting Outlook erases the stored token. To withdraw consent too, remove the app in your Microsoft account.
- Google sign-in expires after 7 days while the Google app is in Testing; the app then shows "Reconnect needed".
- Sign-in from the iPhone app has not been run on a device.
- The feed checks for new items every 5 seconds and shows the latest 50.
- The web app keeps the sign-in token in browser storage.
- Sign-in uses the backend's own password hashing (scrypt); there is no password reset.
