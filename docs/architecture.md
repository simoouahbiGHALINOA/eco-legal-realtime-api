# Architecture

## State and event model

`RealtimeMatterStore` keeps matters in a bounded map and a bounded chronological event ring. Each matter create or actual status transition increments a process-local, monotonic integer cursor. Event history is intentionally ephemeral; it is not an audit ledger and resets on restart. Reads of the same status are no-ops.

The HTTP layer emits an event to active subscribers and includes the resulting cursor in the write response. `GET /events?after=N` replays retained events with cursor greater than `N`. A caller whose cursor is older than `earliestRetainedCursor - 1` gets `410`, and can resynchronize from `GET /matters` before reconnecting from the current cursor.

## SSE lifecycle

`GET /events/stream` validates the requested cursor before committing SSE headers, replays the available tail, then subscribes for live events. The `id` field carries the cursor and `event` contains the domain event type. If `after` is absent, `Last-Event-ID` supports browser/EventSource reconnection. Heartbeats keep intermediaries aware of the connection. Response close removes the subscriber.

Admission is capped at 100 subscribers. Each stream has a 64 KiB write-buffer ceiling; slow consumers are disconnected rather than accumulating unbounded output. Event history is capped at 1,000 entries and matter state at 5,000 entries. Request bodies are limited to 16 KiB.

## HTTP contract

The service accepts strict JSON objects; unknown fields are rejected. Matter IDs use a restricted identifier alphabet, titles are trimmed and bounded, and status is one of `open`, `pending`, or `closed`. Duplicate IDs return `409`; exhausted matter capacity returns `429`; validation errors return `422`. The dependency-free Node HTTP server listens on loopback by default.
