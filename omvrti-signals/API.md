# API reference

Base address: the server's own, for example `https://omvrti-signals.onrender.com`. Requests and responses are JSON unless stated. IDs and tokens in the examples are shortened.

## Versioning

The endpoints a client calls are under `/api/v1`. A change that would break a client would go in `/api/v2`, with `/api/v1` kept while clients move.

Sign-in callbacks (`/api/oauth/:provider/callback`), webhooks and `/mcp` have no version, because providers and assistants are configured with those addresses.

## Paging

Captured items are the only list that grows. It is paged with a cursor, not page numbers, so items arriving between requests do not shift later pages or repeat items. Treat `nextCursor` as opaque: pass it back unchanged, URL-encoded. Assistant search pages the same way. The signals list is always eight.

## Conventions

| Authentication | Sent as | Used by | Lasts |
| --- | --- | --- | --- |
| Sign-in token | `Authorization: Bearer <token>` | The app's own screens | 7 days |
| Device token | `Authorization: Bearer omv_…` | `POST /api/v1/ingest` | Until that signal is disconnected or connected again |
| Assistant key | `x-api-key: omv_…` or `Authorization: Bearer omv_…` | `POST /mcp` | 30 days |

Errors look like `{"statusCode": 409, "message": "That signal is not connected"}`. Any endpoint can also return `400` (invalid input), `401` (not signed in), `429` (rate limit) or `500` (`"Something went wrong"`).

Rate limits per address: 300 requests a minute overall; 10 for register and log in; 5 for Apple Mail credentials; 30 for recordings; 3000 for each webhook. Request bodies are limited to 64 KB, or 5 MB for recordings.

Signal IDs: `google_calendar`, `outlook_calendar`, `outlook_email`, `apple_mail`, `slack`, `teams`, `apple_siri`, `android_voice`.

## Accounts

### POST /api/v1/auth/register
No authentication. Password: 10 to 200 characters.
```json
{"email": "asha@example.com", "password": "at-least-10-characters"}
```
`201`
```json
{"token": "eyJhbGci…"}
```
Errors: `403` the address is not invited (see `ALLOWED_EMAILS` in the README) or the MVP is full (100 users); `409` email already registered.

### POST /api/v1/auth/login
Same request. `200` with `{"token": "…"}`. Error: `401` wrong email or password.

## Signals

All need a sign-in token.

### GET /api/v1/signals
`200`: the eight signals. `status` is `disconnected`, `connected` or `needs_reconnect`. `available` is false when the server is not set up for that provider.
```json
[{"id": "google_calendar", "name": "Google Calendar", "category": "Calendar",
  "available": true, "provider": "google", "status": "disconnected"}]
```

### POST /api/v1/signals/:id/connect
Request: `{}`, or `{"app": true}` from the phone app so that provider sign-in returns to it.

`200`, one of three answers:
```json
{"authUrl": "https://accounts.google.com/o/oauth2/v2/auth?…"}
{"needsPassword": true}
{"status": "connected", "ingestToken": "omv_…"}
```
The first is for Google, Microsoft and Slack: open the address. The second is for Apple Mail. The third is for the two voice signals; the device token is shown only here.

Errors: `404` unknown signal; `409` sign-in not set up on the server.

### POST /api/v1/signals/:id/disconnect
A JSON body is required, even `{}`. `deleteData` also erases captured items and their files.
```json
{"deleteData": false}
```
`200`
```json
{"status": "disconnected"}
```
Error: `404` unknown signal.

### POST /api/v1/signals/apple_mail/credentials
```json
{"email": "asha@icloud.com", "password": "app-specific password"}
```
`200` `{"status": "connected", "warning": null}`. `warning` is text if the first read failed.

Errors: `400` iCloud refused the address and password; `409` not set up on the server; `502` iCloud not reachable.

## Provider sign-in

### GET /api/oauth/:provider/callback
`provider` is `google`, `microsoft` or `slack`. The provider sends the browser here with `?code=…&state=…` (or `?error=…`). No authentication.

`302` to `/#oauth=google&code=…&state=…`. For a sign-in begun in the phone app, `200` with a small HTML page that returns to the app.

Error: `404` unknown provider.

### POST /api/v1/oauth/:provider/complete
Sign-in token. The web app passes on what the callback received.
```json
{"code": "…", "state": "…"}
```
`200` `{"status": "connected", "warning": null}`

Errors: `400` the link is not for this account or has expired, the provider refused, or access was not granted; `409` not set up on the server.

## Capturing from the app and phone

`stored` is false when the same item was already saved.

### POST /api/v1/signals/:id/notes
Sign-in token. `:id` is `apple_siri` or `android_voice`. Only `text` is required (up to 5000 characters).
```json
{"text": "Call the hotel", "title": "Reminder", "id": "note-17", "occurredAt": "2026-12-23T09:30:00Z"}
```
`201` `{"stored": true}`

Errors: `404` this signal takes no notes; `409` not connected.

### POST /api/v1/ingest
Device token, for an Apple Shortcut. Request and response as for notes.

Error: `401` invalid or disconnected token.

### POST /api/v1/signals/android_voice/calls
Sign-in token. Up to 200 calls. `type`: 1 incoming, 2 outgoing, 3 missed, 5 declined. `startedAt` is in milliseconds.
```json
{"calls": [{"number": "+15550100", "name": "Asha", "type": 1, "startedAt": 1798000000000, "seconds": 95}]}
```
`200` `{"stored": 1}` (how many were new). Error: `409` not connected.

### POST /api/v1/signals/:id/recordings?seconds=12
Sign-in token. `:id` is `apple_siri` or `android_voice`. The body is the audio itself, with `Content-Type` `audio/webm`, `audio/mp4` or `audio/ogg`. `seconds` is 1 to 120.

`201` `{"stored": true}`

Errors: `400` empty; `404` this signal takes no recordings; `409` not connected, or file storage is full; `413` over 5 MB; `415` unsupported format.

## Captured items

All need a sign-in token and return only the signed-in person's data.

### GET /api/v1/items?limit=50&cursor=…
Newest first. `limit` is 1 to 100 (default 50). For the next page, pass `nextCursor` back as `cursor`; `null` means there is no more.

`200`
```json
{
  "items": [{
    "id": "a5dddded-…", "signal": "outlook_email", "kind": "email",
    "occurred_at": "2026-12-23T07:36:42.654Z", "starts_at": null,
    "title": "Itinerary", "snippet": "Asha Rao · Tickets attached", "has_body": true,
    "attachments": [{"id": "396681b7-…", "name": "ticket.pdf", "size": 5, "type": "application/pdf", "saved": true}]
  }],
  "nextCursor": "2026-12-23T07:36:42.654Z|a5dddded-…"
}
```
`kind` is `email`, `calendar_event`, `message`, `call` or `voice_note`. `saved` is false when only the file's name and size were kept. `starts_at` is set for calendar events.

Error: `400` invalid cursor.

### GET /api/v1/items/:id
`200`: the same fields, with `body` (the full text, or `null`) instead of `has_body`.

Error: `404` not found.

### GET /api/v1/items/:id/attachments/:fileId
`200`: the file's bytes, as `application/octet-stream` with `Content-Disposition: attachment`. Also used to play recordings.

Error: `404` not found, not yours, or only its name was kept.

## Assistant key

All need a sign-in token.

| Endpoint | Response `200` |
| --- | --- |
| `GET /api/v1/assistant-key` | `{"expiresAt": "2027-01-22T07:36:42.675Z"}`, or `null` if there is no live key |
| `POST /api/v1/assistant-key` | `{"key": "omv_…", "expiresAt": "…"}`. Replaces any earlier key; shown once |
| `POST /api/v1/assistant-key/revoke` | `{"expiresAt": null}` |

## Assistant server (MCP)

### POST /mcp
Assistant key. JSON-RPC 2.0, following the Model Context Protocol, with `Accept: application/json, text/event-stream`.
```json
{"jsonrpc": "2.0", "id": 2, "method": "tools/call",
 "params": {"name": "search_captured_items", "arguments": {"query": "hotel", "limit": 5}}}
```
`200`. The tool's answer is JSON inside a text field.
```json
{"jsonrpc": "2.0", "id": 2,
 "result": {"content": [{"type": "text", "text": "{\"nextCursor\":null,\"items\":[{\"id\":\"725e5f60-…\",\"title\":\"Voice note\"}]}"}]}}
```

| Tool | Arguments | Returns |
| --- | --- | --- |
| `list_signals` | none | As `GET /api/v1/signals` |
| `search_captured_items` | `query`, `signal`, `limit` (1 to 50, default 20), `cursor`, all optional | `{"nextCursor", "items"}`; items have `has_full_text` and `attachment_names` |
| `get_item` | `id` | As `GET /api/v1/items/:id` |
| `connect_signal` | `signal` | `message`, plus `authUrl` for a provider sign-in |
| `disconnect_signal` | `signal` | `{"status": "disconnected"}`; captured items are kept |

`tools/list` returns the full argument schemas. Errors: `401` missing, wrong or expired key; `405` for `GET` or `DELETE`.

## Webhooks

Called by providers, not by clients. Each exists only when the server is set up for it, and returns `404` otherwise.

| Endpoint | Request | How it is checked | Response |
| --- | --- | --- | --- |
| `POST /api/webhooks/google` | No body. Headers `X-Goog-Channel-Token`, `X-Goog-Resource-State` | Signed token we gave Google | `200` |
| `POST /api/webhooks/outlook` | `{"value": [{"clientState": "…", "lifecycleEvent": "…"}]}` | Signed `clientState` | `202` |
| `POST /api/webhooks/teams` | `{"value": [{"subscriptionId": "…", "clientState": "…", "resource": "…"}]}` | Secret `clientState` for that subscription | `202` |
| `POST /api/webhooks/slack` | Slack event | Slack's signature headers | `200`; `{"challenge": "…"}` for setup; `401` unsigned |

Outlook and Teams also call with `?validationToken=…` when subscribing; the answer is `200` with that text. A notification that fails the check is ignored.
