# Omvrti Signals

First slice of the MVP: accounts (up to 100), connect and disconnect, a captured-items feed, and voice notes as the first working signal.

## Run it (Node 20.19 or newer)

```bash
npm install
npm run dev:api     # terminal 1, http://localhost:3000
npm run dev:web     # terminal 2, open http://localhost:5173
```

No database setup is needed: without `DATABASE_URL` the API uses an embedded PostgreSQL stored in `apps/api/.data`. Sign-ins end when the API restarts unless `JWT_SECRET` is set.

Checks: `npm test` and `npm run typecheck`. To test against a PostgreSQL server, set `TEST_DATABASE_URL` to an empty database.

## Status

| Signal | State |
| --- | --- |
| Apple Siri, Android voice notes | Typed or dictated in the app, or posted to `/api/ingest` |
| Google Calendar | Next |
| Outlook email and calendar, Slack, Teams, Apple Mail | Not built |
| Android call log, native Siri command | Not built (need native code) |
| Teams tab, MCP server for Glean | Not built |

## Deploy (one HTTPS address for API and web)

- Build command: `npm ci --include=dev && npm run build`
- Start command: `npm start`
- Environment: see `.env.example`. These are read from the host's settings, not from a `.env` file.

The server creates its tables on start.

## iOS and Android

Deploy first, because a phone cannot reach `localhost` on your computer. Then, from `apps/web`:

```bash
VITE_API_URL=https://your-app.example.com npm run build
npx cap add ios        # once, needs a Mac with Xcode
npx cap add android    # once, needs Android Studio
npx cap sync
npx cap open ios       # or: npx cap open android
```

## Layout

- `apps/api/src/core.ts` - shared logic; every connector stores data through `captureItem`
- `apps/api/src/app.ts` - REST API
- `apps/api/src/signals.ts` - the eight signals
- `apps/api/src/db.ts` - schema and database access
- `apps/web/src` - React screens

## API

| Method and path | Purpose |
| --- | --- |
| `POST /api/auth/register`, `/api/auth/login` | Returns a sign-in token |
| `GET /api/signals` | Status of the eight signals |
| `POST /api/signals/:id/connect`, `/disconnect` | Disconnect takes `{"deleteData": true}` to erase items |
| `POST /api/signals/:id/notes` | Save a note from the signed-in app |
| `POST /api/ingest` | Save a note using a connection's own token |
| `GET /api/items?limit=&cursor=` | Captured items, newest first |

## Known limits

- The feed checks for new items every 5 seconds and shows the latest 50.
- The web app keeps the sign-in token in browser storage.
- Sign-in uses the backend's own password hashing (scrypt); there is no password reset.
