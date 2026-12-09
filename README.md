# ECO Legal Realtime API

A bounded, in-memory TypeScript service for observing legal matter status. Matter state changes receive monotonic event cursors, are available through a replay endpoint, and can be streamed using Server-Sent Events (SSE).

## Run locally

Requires Node.js 22 or later.

```powershell
npm ci
npm run build
npm start
```

Default address: `http://127.0.0.1:4174`. Set `PORT` or `HOST` to override.

## API

- `GET /health`
- `GET /matters` — returns the current matter snapshot and cursor.
- `GET /matters/:id`
- `POST /matters` — strict JSON `{ "id", "title", "status" }`.
- `PATCH /matters/:id/status` — strict JSON `{ "status" }`.
- `GET /events?after=<cursor>` — replay events after an inclusive position.
- `GET /events/stream?after=<cursor>` — SSE replay followed by live updates. `Last-Event-ID` is used when `after` is omitted.

Matter statuses are `open`, `pending`, and `closed`. Creating a matter and changing its status produces an event; setting the current status again is a no-op. Event `id` values are the monotonic cursor.

## Bounded operation

The default process retains at most 5,000 matters, 1,000 events, and 100 SSE subscribers. Request bodies are limited to 16 KB and each SSE connection is closed if its outgoing buffer exceeds 64 KB. A replay cursor older than the retained window receives `410 cursor_expired` with the earliest available cursor; future or malformed cursors receive `400`. State is in memory and resets on restart.

## Quality checks

```powershell
npm run lint
npm run check
npm test
npm run build
```

See [architecture notes](docs/architecture.md) for cursor retention and stream lifecycle details.
