import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DraftStore,
  DRAFT_HISTORY_LIMIT,
  DRAFT_HISTORY_BODY_LIMIT,
  DRAFT_TTL_MS
} from "../scripts/editor/drafts.mjs";
import { NoteEditorSession, noteBodyHash } from "../scripts/editor/session.mjs";

function makeClock(start = 1_000_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms = 0) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { id, at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const timer of timers.values()) {
          if (timer.at > target) continue;
          if (!next || timer.at < next.at || (timer.at === next.at && timer.id < next.id)) next = timer;
        }
        if (!next) break;
        timers.delete(next.id);
        now = next.at;
        next.fn();
      }
      now = target;
    }
  };
}

class MemoryStorage {
  constructor() { this.map = new Map(); }
  get length() { return this.map.size; }
  key(index) { return [...this.map.keys()][index] ?? null; }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  setItem(key, value) { this.map.set(key, String(value)); }
  removeItem(key) { this.map.delete(key); }
  dump() { return [...this.map.values()][0] ?? null; }
}

const BASE = {
  origin: "https://test.invalid",
  worldId: "world-1",
  userId: "user-1",
  canvasId: "shared"
};

function record(body, overrides = {}) {
  return {
    body,
    baseRevision: 1,
    acknowledgedBody: "server",
    acknowledgedRevision: 1,
    at: 0,
    ...overrides
  };
}

function makeStore(storage, clock, overrides = {}) {
  return new DraftStore({
    ...BASE,
    storage,
    now: clock.now,
    timers: clock,
    ...overrides
  });
}

async function settle(rounds = 20) {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

// A small transport that always rejects a save as a stale revision, like a losing direct save.
function staleTransport(clock, { body = "server", revision = 1 } = {}) {
  const lease = {
    canvasId: "shared",
    noteId: "Note000000000001",
    userId: "user-1",
    clientSessionId: "sess-a",
    leaseToken: "lease-1",
    gmEpoch: "epoch-1"
  };
  return {
    calls: { save: [], state: [] },
    begin: async () => ({
      type: "noteEditGranted",
      lease,
      revision,
      body,
      layout: "plain",
      skin: null,
      deleted: false
    }),
    heartbeat: async () => ({ type: "noteEditHeartbeatAck", leaseToken: lease.leaseToken }),
    preview: () => {},
    save: async args => {
      return {
        type: "noteSaveRejected",
        reason: "staleRevision",
        revision: args.baseRevision + 1
      };
    },
    appearance: async args => ({ type: "noteAppearanceAck", layout: args.layout, skin: args.skin }),
    end: async () => ({ type: "noteEditEnded", revision, released: true }),
    state: async () => ({ notes: [{ noteId: "Note000000000001", revision, body }] }),
    now: clock.now,
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: id => clock.clearTimeout(id)
  };
}

test("legacy single-record draft storage still loads unchanged", () => {
  const storage = new MemoryStorage();
  const clock = makeClock();
  const store = makeStore(storage, clock);
  storage.setItem(store.keyFor("note-1", "sess-a"), JSON.stringify(record("legacy body", { at: 900 })));

  const loaded = store.load("note-1", "sess-a");
  assert.equal(loaded.body, "legacy body");
  assert.equal(loaded.baseRevision, 1);
  assert.equal(loaded.history, undefined);
  assert.deepEqual(store.loadHistory("note-1", "sess-a").map(entry => entry.body), ["legacy body"]);
});

test("a later save from the same tab keeps the earlier losing body", () => {
  const storage = new MemoryStorage();
  const clock = makeClock();
  const store = makeStore(storage, clock);

  store.save("note-1", "sess-a", record("first losing text", {
    at: clock.now(),
    unresolved: true
  }));
  clock.advance(10);
  store.save("note-1", "sess-a", record("second losing text", {
    at: clock.now(),
    unresolved: true
  }));

  const current = store.load("note-1", "sess-a");
  assert.equal(current.body, "second losing text");
  assert.equal(current.history.length, 1);
  assert.equal(current.history[0].body, "first losing text");
  assert.equal(current.history[0].unresolved, true);

  const versions = store.loadHistory("note-1", "sess-a");
  assert.deepEqual(versions.map(entry => entry.body), ["second losing text", "first losing text"]);
});

test("local history is bounded, newest-first and deduplicated by exact body", () => {
  const storage = new MemoryStorage();
  const clock = makeClock();
  const store = makeStore(storage, clock);

  for (let index = 0; index < 10; index += 1) {
    store.save("note-1", "sess-a", record(`body-${index}`, {
      at: clock.now(),
      unresolved: true
    }));
    clock.advance(1);
  }
  const current = store.load("note-1", "sess-a");
  assert.equal(current.body, "body-9");
  assert.equal(current.history.length, DRAFT_HISTORY_LIMIT);
  assert.deepEqual(
    current.history.map(entry => entry.body),
    ["body-8", "body-7", "body-6", "body-5"]
  );

  // Saving the same body again must not push a duplicate copy.
  store.save("note-1", "sess-a", record("body-9", { at: clock.now() }));
  assert.equal(store.load("note-1", "sess-a").history.length, DRAFT_HISTORY_LIMIT);
});

test("a history body larger than the cap is not copied; the live body is unchanged", () => {
  const storage = new MemoryStorage();
  const clock = makeClock();
  const store = makeStore(storage, clock);
  const huge = "x".repeat(DRAFT_HISTORY_BODY_LIMIT + 1);

  store.save("note-1", "sess-a", record(huge, { at: clock.now(), unresolved: true }));
  clock.advance(1);
  store.save("note-1", "sess-a", record("small current", { at: clock.now(), unresolved: true }));

  const current = store.load("note-1", "sess-a");
  assert.equal(current.body, "small current");
  assert.equal(current.history, undefined);
});

test("retiring a confirmed draft keeps an earlier losing body until the user discards it", () => {
  const storage = new MemoryStorage();
  const clock = makeClock();
  const store = makeStore(storage, clock);

  store.save("note-1", "sess-a", record("losing body", {
    at: clock.now(),
    unresolved: true
  }));
  clock.advance(10);
  store.save("note-1", "sess-a", record("confirmed body", {
    at: clock.now(),
    acknowledgedBody: "confirmed body",
    acknowledgedRevision: 2
  }));

  assert.equal(store.retire("note-1", "sess-a"), true);
  const preserved = store.load("note-1", "sess-a");
  assert.equal(preserved.body, "losing body");
  assert.equal(preserved.unresolved, true);
  assert.deepEqual(store.loadHistory("note-1", "sess-a").map(entry => entry.body), ["losing body"]);

  // Opening after the confirmed save shows the old body for explicit recovery; discarding
  // it is a hard delete, not another retire.
  assert.equal(store.remove("note-1", "sess-a"), true);
  assert.equal(store.load("note-1", "sess-a"), null);
});

test("prune keeps unresolved drafts and unresolved history until the TTL", () => {
  const storage = new MemoryStorage();
  let now = 4_000_000_000;
  const store = makeStore(storage, { now: () => now });

  store.save("unresolved", "sess-a", record("same", {
    acknowledgedBody: "same", at: now - 1000, unresolved: true
  }));
  store.save("acknowledged", "sess-a", record("same", {
    acknowledgedBody: "same", at: now - 1000
  }));
  store.save("history-protected", "sess-a", record("same", {
    acknowledgedBody: "same", at: now - 1000
  }));
  // The saved body looks clean, but an older losing body is still recoverable.
  store.save("history-protected", "sess-a", record("older losing body", {
    acknowledgedBody: "base", at: now - 2000, unresolved: true
  }));
  store.save("history-protected", "sess-a", record("same", {
    acknowledgedBody: "same", at: now - 500
  }));

  assert.equal(store.prune(), 1, "only the plain acknowledged draft is pruned");
  assert.ok(store.load("unresolved", "sess-a"));
  assert.ok(store.load("history-protected", "sess-a"));
  assert.ok(
    store.load("history-protected", "sess-a").history
      .some(entry => entry.body === "older losing body")
  );
  assert.equal(store.load("acknowledged", "sess-a"), null);

  now += DRAFT_TTL_MS + 1;
  assert.equal(store.prune(), 2, "expiry still bounds unresolved data");
  assert.equal(store.load("unresolved", "sess-a"), null);
  assert.equal(store.load("history-protected", "sess-a"), null);
});

test("history and drafts stay scoped to tab, world and private canvas", () => {
  const storage = new MemoryStorage();
  const clock = makeClock();
  const shared = makeStore(storage, clock);
  const otherWorld = makeStore(storage, clock, { worldId: "world-2" });
  const privateCanvas = makeStore(storage, clock, { canvasId: "private" });

  shared.save("note-1", "sess-a", record("shared text", { at: clock.now() }));
  shared.save("note-1", "sess-b", record("other tab", { at: clock.now() }));
  shared.save("note-1", "sess-a", record("newer shared text", { at: clock.now() + 1 }));
  otherWorld.save("note-1", "sess-a", record("other world", { at: clock.now() }));
  privateCanvas.save("note-1", "sess-a", record("private text", { at: clock.now() }));

  assert.equal(shared.load("note-1", "sess-a").body, "newer shared text");
  assert.equal(shared.load("note-1", "sess-b").body, "other tab");
  assert.equal(shared.load("note-1", "sess-b").history, undefined);
  assert.equal(otherWorld.load("note-1", "sess-a").body, "other world");
  assert.equal(privateCanvas.load("note-1", "sess-a").body, "private text");
});

test("a same-author conflict followed by a reload keeps both texts recoverable", async () => {
  const storage = new MemoryStorage();
  const clock = makeClock();
  const drafts = makeStore(storage, clock);
  const transport = staleTransport(clock, { body: "server", revision: 1 });

  const first = new NoteEditorSession({
    noteId: "Note000000000001",
    note: { body: "server", revision: 1 },
    transport,
    drafts,
    clientSessionId: "sess-a",
    now: clock.now
  });
  await first.open();
  first.setBody("first losing text");
  const rejected = await first.flush({ reason: "manual" });
  assert.equal(rejected.type, "noteSaveRejected");
  assert.equal(first.state, "conflict");

  const saved = drafts.load("Note000000000001", "sess-a");
  assert.equal(saved.body, "first losing text");
  assert.equal(saved.unresolved, true);

  // The author reloads, types again and loses again: the second write must not erase the
  // first losing body from local storage.
  const second = new NoteEditorSession({
    noteId: "Note000000000001",
    note: { body: "server", revision: 1 },
    transport: staleTransport(clock, { body: "server", revision: 2 }),
    drafts,
    clientSessionId: "sess-a",
    now: clock.now
  });
  await second.open();
  second.setBody("second losing text");
  await second.flush({ reason: "manual" });

  const versions = drafts.loadHistory("Note000000000001", "sess-a");
  assert.deepEqual(
    versions.map(entry => entry.body),
    ["second losing text", "first losing text"]
  );
  assert.equal(versions[0].unresolved, true);
  assert.equal(versions[1].unresolved, true);
});

test("the session exposes normalized saveClaims from begin and later replies", async () => {
  const clock = makeClock();
  const drafts = makeStore(new MemoryStorage(), clock);
  const transport = staleTransport(clock);
  transport.begin = async () => ({
    type: "noteEditGranted",
    lease: {
      canvasId: "shared",
      noteId: "Note000000000001",
      userId: "user-1",
      clientSessionId: "sess-a",
      leaseToken: "lease-1",
      gmEpoch: "epoch-1"
    },
    revision: 1,
    body: "server",
    layout: "plain",
    skin: null,
    deleted: false,
    saveClaims: [
      {
        id: "claim-a", requestId: "req", clientSessionId: "sess-b", sequence: 2,
        baseRevision: 0, revision: 1, bodyHash: "hash-a", body: "Alice claim",
        authorId: "alice", at: clock.now(), outcome: "stale"
      },
      { id: "broken", body: 42, at: clock.now() }
    ]
  });

  const session = new NoteEditorSession({
    noteId: "Note000000000001",
    note: { body: "server", revision: 1 },
    transport,
    drafts,
    clientSessionId: "sess-a",
    now: clock.now
  });
  await session.open();
  assert.deepEqual(session.saveClaims.map(claim => claim.body), ["Alice claim"]);
  assert.equal(session.saveClaims[0].outcome, "stale");

  session.ingestSaveClaims({
    saveClaims: [{
      id: "claim-b", body: "Bob claim", authorId: "bob", at: clock.now() + 1,
      revision: 2, outcome: "saved"
    }]
  });
  assert.deepEqual(session.saveClaims.map(claim => claim.body), ["Bob claim"]);
});

test("a later confirmed save retires but preserves the earlier losing body", async () => {
  const storage = new MemoryStorage();
  const clock = makeClock();
  const drafts = makeStore(storage, clock);
  const first = new NoteEditorSession({
    noteId: "Note000000000001",
    note: { body: "server", revision: 1 },
    transport: staleTransport(clock, { body: "server", revision: 1 }),
    drafts,
    clientSessionId: "sess-a",
    now: clock.now
  });
  await first.open();
  first.setBody("first losing text");
  await first.flush({ reason: "manual" });
  assert.equal(drafts.load("Note000000000001", "sess-a").body, "first losing text");

  const acks = staleTransport(clock, { body: "server", revision: 2 });
  acks.begin = async () => ({
    type: "noteEditGranted",
    lease: {
      canvasId: "shared",
      noteId: "Note000000000001",
      userId: "user-1",
      clientSessionId: "sess-a",
      leaseToken: "lease-2",
      gmEpoch: "epoch-1"
    },
    revision: 2,
    body: "server",
    layout: "plain",
    skin: null,
    deleted: false
  });
  acks.save = async args => ({
    type: "noteSaveAck",
    revision: 3,
    sequence: args.sequence,
    bodyHash: noteBodyHash(args.body),
    accepted: true
  });
  const second = new NoteEditorSession({
    noteId: "Note000000000001",
    note: { body: "server", revision: 2 },
    transport: acks,
    drafts,
    clientSessionId: "sess-a",
    now: clock.now
  });
  await second.open();
  second.setBody("confirmed text");
  await second.flush({ reason: "manual" });
  assert.equal(second.dirty, false);

  const retired = drafts.load("Note000000000001", "sess-a");
  assert.equal(retired.body, "first losing text");
  assert.equal(retired.retired, true);
  assert.equal(retired.unresolved, true);
  assert.deepEqual(drafts.loadHistory("Note000000000001", "sess-a").map(entry => entry.body),
    ["first losing text"]);
});

test("disposing while a save is in flight keeps the pending body and identity", async () => {
  const storage = new MemoryStorage();
  const clock = makeClock();
  const drafts = makeStore(storage, clock);
  const transport = staleTransport(clock);
  let resolveSave;
  transport.save = () => new Promise(resolve => { resolveSave = resolve; });

  const session = new NoteEditorSession({
    noteId: "Note000000000001",
    note: { body: "server", revision: 1 },
    transport,
    drafts,
    clientSessionId: "sess-a",
    now: clock.now
  });
  await session.open();
  session.setBody("closing during save");
  const pending = session.flush({ reason: "manual" });
  await settle();
  assert.equal(session.state, "saving");

  const saved = drafts.load("Note000000000001", "sess-a");
  assert.ok(saved);
  assert.equal(saved.body, "closing during save");
  assert.equal(typeof saved.pendingRequestId, "string");
  assert.equal(typeof saved.pendingBodyHash, "string");

  session.dispose();
  assert.equal(session.state, "disposed");
  assert.equal(drafts.load("Note000000000001", "sess-a").body, "closing during save");

  resolveSave({ type: "noteSaveRejected", reason: "staleRevision", revision: 2 });
  await pending.catch(() => {});
  await settle();
  // A terminal session never lets a late reply remove the preserved local copy.
  assert.equal(drafts.load("Note000000000001", "sess-a").body, "closing during save");
});
