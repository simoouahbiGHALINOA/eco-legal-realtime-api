import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { REALTIME_LIMITS, RealtimeMatterStore, type MatterEvent, type MatterStatus } from "./store.js";

class PayloadTooLargeError extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMatterId(value: unknown): value is string {
  return typeof value === "string" && value.length <= REALTIME_LIMITS.idLength
    && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value);
}

function isMatterTitle(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= REALTIME_LIMITS.titleLength
    && value.trim() === value;
}

function isMatterStatus(value: unknown): value is MatterStatus {
  return value === "open" || value === "pending" || value === "closed";
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += data.byteLength;
    if (size > REALTIME_LIMITS.bodyBytes) throw new PayloadTooLargeError("Request body exceeds the 16 KB limit.");
    chunks.push(data);
  }
  if (size === 0) throw new SyntaxError("Request body must contain JSON.");
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function parseCursor(value: string | null): number | undefined {
  if (value === null) return 0;
  if (!/^(0|[1-9]\d*)$/.test(value)) return undefined;
  const cursor = Number(value);
  return Number.isSafeInteger(cursor) ? cursor : undefined;
}

function writeEvent(response: ServerResponse, event: MatterEvent, limit: number): boolean {
  const frame = `id: ${event.cursor}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  if (response.writableLength + Buffer.byteLength(frame) > limit) {
    response.end();
    return false;
  }
  response.write(frame);
  return true;
}

export function createRealtimeServer(store = new RealtimeMatterStore()) {
  const subscribers = new Set<ServerResponse>();
  const publish = (event: MatterEvent): void => {
    for (const response of subscribers) {
      if (response.destroyed || response.writableEnded) {
        subscribers.delete(response);
      } else if (response.writableLength > store.limits.sseBufferBytes
        || !writeEvent(response, event, store.limits.sseBufferBytes)) {
        subscribers.delete(response);
      }
    }
  };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const pathname = url.pathname;
    if (request.method === "GET" && pathname === "/health") {
      send(response, 200, { status: "ok", service: "eco-legal-realtime-api", cursor: store.cursor });
      return;
    }

    if (request.method === "GET" && pathname === "/matters") {
      send(response, 200, { matters: store.listMatters(), cursor: store.cursor, limits: store.limits });
      return;
    }

    const matterMatch = /^\/matters\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && matterMatch) {
      let id: string;
      try { id = decodeURIComponent(matterMatch[1]); } catch {
        send(response, 400, { error: "invalid_id", message: "Matter ID is malformed." });
        return;
      }
      const matter = store.getMatter(id);
      if (!matter) send(response, 404, { error: "not_found", message: "Matter was not found." });
      else send(response, 200, { matter, cursor: store.cursor });
      return;
    }

    if (request.method === "POST" && pathname === "/matters") {
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) {
        send(response, 415, { error: "unsupported_media_type", message: "Content-Type must be application/json." });
        return;
      }
      try {
        const body = await readJson(request);
        if (!isObject(body) || Object.keys(body).some((key) => !["id", "title", "status"].includes(key))
          || !isMatterId(body.id) || !isMatterTitle(body.title) || !isMatterStatus(body.status)) {
          send(response, 422, { error: "invalid_matter", message: "Provide only id, title, and a supported status (open, pending, closed)." });
          return;
        }
        const created = store.createMatter({ id: body.id, title: body.title, status: body.status });
        if (created.error === "duplicate") send(response, 409, { error: "already_exists", message: "Matter ID already exists." });
        else if (created.error === "limit") send(response, 429, { error: "state_limit_exceeded", message: "Matter capacity has been reached." });
        else {
          publish(created.event!);
          send(response, 201, { matter: created.matter, cursor: created.event!.cursor });
        }
      } catch (error) {
        if (error instanceof PayloadTooLargeError) send(response, 413, { error: "payload_too_large", message: error.message });
        else if (error instanceof SyntaxError) send(response, 400, { error: "invalid_json", message: "Request body must be valid JSON." });
        else send(response, 500, { error: "internal_error", message: "Unable to create matter." });
      }
      return;
    }

    const statusMatch = /^\/matters\/([^/]+)\/status$/.exec(pathname);
    if (request.method === "PATCH" && statusMatch) {
      let id: string;
      try { id = decodeURIComponent(statusMatch[1]); } catch {
        send(response, 400, { error: "invalid_id", message: "Matter ID is malformed." });
        return;
      }
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) {
        send(response, 415, { error: "unsupported_media_type", message: "Content-Type must be application/json." });
        return;
      }
      try {
        const body = await readJson(request);
        if (!isObject(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, "status") || !isMatterStatus(body.status)) {
          send(response, 422, { error: "invalid_status", message: "Provide only a supported status (open, pending, closed)." });
          return;
        }
        const result = store.changeStatus(id, body.status);
        if (result.error) send(response, 404, { error: "not_found", message: "Matter was not found." });
        else {
          if (result.event) publish(result.event);
          send(response, 200, { matter: result.matter, cursor: result.event?.cursor ?? store.cursor, changed: Boolean(result.event) });
        }
      } catch (error) {
        if (error instanceof PayloadTooLargeError) send(response, 413, { error: "payload_too_large", message: error.message });
        else if (error instanceof SyntaxError) send(response, 400, { error: "invalid_json", message: "Request body must be valid JSON." });
        else send(response, 500, { error: "internal_error", message: "Unable to update matter status." });
      }
      return;
    }

    if (request.method === "GET" && pathname === "/events") {
      const cursor = parseCursor(url.searchParams.get("after"));
      if (cursor === undefined) {
        send(response, 400, { error: "invalid_cursor", message: "after must be a non-negative safe integer." });
      } else if (cursor > store.cursor) {
        send(response, 400, { error: "future_cursor", message: "after cannot exceed the current cursor.", currentCursor: store.cursor });
      } else if (store.isCursorExpired(cursor)) {
        send(response, 410, {
          error: "cursor_expired",
          message: "Requested history is no longer retained; resume from the earliest available cursor.",
          earliestCursor: store.earliestCursor,
          currentCursor: store.cursor,
        });
      } else {
        send(response, 200, { events: store.eventsAfter(cursor), cursor: store.cursor, earliestCursor: store.earliestCursor });
      }
      return;
    }

    if (request.method === "GET" && pathname === "/events/stream") {
      const queryCursor = url.searchParams.get("after");
      const headerCursor = request.headers["last-event-id"];
      const rawCursor = queryCursor ?? (typeof headerCursor === "string" && headerCursor.length > 0 ? headerCursor : null);
      const cursor = parseCursor(rawCursor);
      if (cursor === undefined) {
        send(response, 400, { error: "invalid_cursor", message: "after must be a non-negative safe integer." });
      } else if (cursor > store.cursor) {
        send(response, 400, { error: "future_cursor", message: "after cannot exceed the current cursor.", currentCursor: store.cursor });
      } else if (store.isCursorExpired(cursor)) {
        send(response, 410, { error: "cursor_expired", message: "Requested history is no longer retained.", earliestCursor: store.earliestCursor });
      } else if (subscribers.size >= store.subscriberLimit) {
        send(response, 503, { error: "subscriber_limit", message: "Realtime subscriber capacity has been reached." });
      } else {
        response.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        response.flushHeaders();
        for (const event of store.eventsAfter(cursor)) {
          if (!writeEvent(response, event, store.limits.sseBufferBytes)) return;
        }
        subscribers.add(response);
        const heartbeat = setInterval(() => {
          if (response.writableLength + 3 > store.limits.sseBufferBytes) response.end();
          else response.write(": keep-alive\n\n");
        }, 15_000);
        heartbeat.unref();
        response.on("close", () => {
          clearInterval(heartbeat);
          subscribers.delete(response);
        });
      }
      return;
    }

    if (pathname === "/matters" || pathname === "/events" || pathname === "/events/stream") {
      send(response, 405, { error: "method_not_allowed", message: "Method is not supported for this route." });
      return;
    }
    send(response, 404, { error: "not_found", message: "Route not found." });
  });

  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 4174);
  createRealtimeServer().listen(port, process.env.HOST ?? "127.0.0.1", () => {
    console.log(`eco-legal-realtime-api listening on port ${port}`);
  });
}
