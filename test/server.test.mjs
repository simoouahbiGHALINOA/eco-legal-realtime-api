import test from "node:test";
import assert from "node:assert/strict";
import { RealtimeMatterStore } from "../dist/store.js";
import { createRealtimeServer } from "../dist/server.js";

async function withServer(run, store = new RealtimeMatterStore()) {
  const server = createRealtimeServer(store);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function createMatter(base, id = "matter-1") {
  return fetch(`${base}/matters`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, title: "Contract dispute", status: "open" }),
  });
}

test("creates matters, validates status changes, and assigns monotonic cursors", async () => {
  await withServer(async (base) => {
    const created = await createMatter(base);
    const createdBody = await created.json();
    assert.equal(created.status, 201);
    assert.equal(createdBody.cursor, 1);
    const changed = await fetch(`${base}/matters/matter-1/status`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "pending" }),
    });
    const changedBody = await changed.json();
    assert.equal(changed.status, 200);
    assert.equal(changedBody.cursor, 2);
    assert.equal(changedBody.matter.status, "pending");
    const listing = await fetch(`${base}/matters`).then((response) => response.json());
    assert.equal(listing.cursor, 2);
    assert.equal(listing.matters[0].status, "pending");
  });
});

test("rejects malformed or duplicate matters and unsupported statuses", async () => {
  await withServer(async (base) => {
    const created = await createMatter(base);
    assert.equal(created.status, 201);
    assert.equal((await createMatter(base)).status, 409);
    const extra = await fetch(`${base}/matters`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "m2", title: "Matter", status: "open", arbitrary: true }),
    });
    assert.equal(extra.status, 422);
    const invalidStatus = await fetch(`${base}/matters/matter-1/status`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "dismissed" }),
    });
    assert.equal(invalidStatus.status, 422);
  });
});

test("replays events by cursor and reports expired or future cursors", async () => {
  const store = new RealtimeMatterStore({ retainedEvents: 1 });
  await withServer(async (base) => {
    await createMatter(base);
    await fetch(`${base}/matters/matter-1/status`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "closed" }),
    });
    const replay = await fetch(`${base}/events?after=1`).then((response) => response.json());
    assert.deepEqual(replay.events.map((event) => event.cursor), [2]);
    assert.equal((await fetch(`${base}/events?after=0`)).status, 410);
    assert.equal((await fetch(`${base}/events?after=3`)).status, 400);
  }, store);
});

test("streams retained events using server-sent events", async () => {
  await withServer(async (base) => {
    await createMatter(base);
    const controller = new AbortController();
    const response = await fetch(`${base}/events/stream?after=0`, { signal: controller.signal });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    const reader = response.body.getReader();
    const { value } = await reader.read();
    const frame = new TextDecoder().decode(value);
    assert.match(frame, /id: 1/);
    assert.match(frame, /event: matter\.created/);
    await reader.cancel();
    controller.abort();
  });
});

test("bounds matter state and rejects requests exceeding the body limit", async () => {
  const store = new RealtimeMatterStore({ matters: 1 });
  await withServer(async (base) => {
    assert.equal((await createMatter(base)).status, 201);
    assert.equal((await createMatter(base, "matter-2")).status, 429);
    const large = await fetch(`${base}/matters`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "m", title: "x".repeat(17_000), status: "open" }),
    });
    assert.equal(large.status, 413);
  }, store);
});
