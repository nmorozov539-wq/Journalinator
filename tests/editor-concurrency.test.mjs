import { test } from "node:test";
import assert from "node:assert/strict";
import { DraftStore } from "../scripts/editor/drafts.mjs";
import { NoteEditorSession, noteBodyHash } from "../scripts/editor/session.mjs";

const NOTE_ID = "Note000000000001";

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

function makeDrafts(clock, storage, overrides = {}) {
  return new DraftStore({
    origin: "https://test.invalid",
    worldId: "world-1",
    userId: "user-1",
    canvasId: "shared",
    storage,
    now: clock.now,
    timers: clock,
    ...overrides
  });
}

async function settle(rounds = 30) {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

function lease(session = "sess-a", token = "lease-1") {
  return {
    canvasId: "shared",
    noteId: NOTE_ID,
    userId: "user-1",
    clientSessionId: session,
    leaseToken: token,
    gmEpoch: "epoch-1"
  };
}

/** Lease-like transport whose save/state answers each test supplies. */
function transportFor(clock, { body = "server", revision = 4, lastSequence = 0 } = {}) {
  const calls = { save: [], state: [], begin: [] };
  const transport = {
    calls,
    leaseToken: "lease-1",
    begin: async args => {
      calls.begin.push(args);
      return {
        type: "noteEditGranted",
        lease: lease(),
        revision,
        body,
        layout: "plain",
        skin: null,
        deleted: false,
        lastSave: lastSequence ? { sequence: lastSequence, clientSessionId: "sess-a" } : null,
        lastSequence
      };
    },
    heartbeat: async () => ({ type: "noteEditHeartbeatAck", leaseToken: lease().leaseToken }),
    preview: () => {},
    save: async args => {
      calls.save.push(args);
      return {
        type: "noteSaveAck",
        revision: args.baseRevision + 1,
        sequence: args.sequence,
        bodyHash: noteBodyHash(args.body),
        accepted: true
      };
    },
    appearance: async args => ({ type: "noteAppearanceAck", layout: args.layout, skin: args.skin }),
    end: async () => ({ type: "noteEditEnded", revision: revision + 1, released: true }),
    state: async () => {
      calls.state.push({});
      return { note: { noteId: NOTE_ID, revision, body, deleted: false } };
    },
    now: clock.now,
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: id => clock.clearTimeout(id)
  };
  return transport;
}

function makeSession(transport, drafts, { sessionId = "sess-a", note } = {}) {
  return new NoteEditorSession({
    noteId: NOTE_ID,
    note: note ?? { body: "server", revision: 4 },
    transport,
    drafts,
    clientSessionId: sessionId,
    now: transport.now
  });
}

test("a save accepted before the 600 ms settle was beaten keeps its exact body locally", async () => {
  const clock = makeClock();
  const drafts = makeDrafts(clock, new MemoryStorage());
  const transport = transportFor(clock);
  const session = makeSession(transport, drafts);
  await session.open();

  session.setBody("Alice exact # Markdown");
  const ack = await session.flush({ reason: "manual" });
  assert.equal(ack.type, "noteSaveAck");
  assert.equal(session.dirty, false);
  assert.equal(drafts.load(NOTE_ID, "sess-a"), null, "ack retires the clean draft");

  // The competing save reached replication after the server's settle window, so the ack above
  // could not observe it. The client must not treat its accepted body as disposable.
  clock.advance(601);
  session.applyRemote({ body: "Bob later body", revision: 6 }, { adoptCleanBody: true });

  assert.equal(session.body, "Bob later body");
  assert.equal(session.confirmedBody, "Bob later body");
  assert.equal(session.confirmedRevision, 6);
  assert.equal(session.superseded, true);
  assert.deepEqual(
    { body: session.lastAccepted.body, revision: session.lastAccepted.revision },
    { body: "Alice exact # Markdown", revision: 5 }
  );

  const retained = drafts.load(NOTE_ID, "sess-a");
  assert.ok(retained, "the losing accepted body is retained");
  assert.equal(retained.body, "Alice exact # Markdown");
  assert.equal(retained.unresolved, true);
  assert.equal(retained.retired, true);
  assert.equal(retained.acknowledgedBody, "Bob later body");
  assert.equal(retained.acknowledgedRevision, 6);
});

test("a same-revision or same-body remote update is not treated as a lost save", async () => {
  const clock = makeClock();
  const drafts = makeDrafts(clock, new MemoryStorage());
  const transport = transportFor(clock);
  const session = makeSession(transport, drafts);
  await session.open();
  session.setBody("Alice body");
  await session.flush({ reason: "manual" });

  session.applyRemote({ body: "Alice body", revision: 5 }, { adoptCleanBody: true });
  assert.equal(session.superseded, false);

  session.applyRemote({ body: "Older copy", revision: 5 }, { adoptCleanBody: true });
  assert.equal(session.superseded, false, "an equal revision cannot prove a later write");
  assert.equal(drafts.load(NOTE_ID, "sess-a"), null);
});

test("a lost save ack reconciles from authoritative state instead of claiming success", async () => {
  const clock = makeClock();
  const storage = new MemoryStorage();
  const drafts = makeDrafts(clock, storage);
  const transport = transportFor(clock, { body: "server", revision: 4 });
  transport.save = async args => {
    transport.calls.save.push(args);
    return { type: "timeout" };
  };
  transport.state = async () => ({
    note: { noteId: NOTE_ID, revision: 5, body: "Alice reconciled", deleted: false }
  });

  const session = makeSession(transport, drafts);
  await session.open();
  session.setBody("Alice reconciled");
  const result = await session.flush({ reason: "manual" });

  assert.equal(result.type, "noteSaveAck");
  assert.equal(result.reconciled, true);
  assert.equal(session.confirmedRevision, 5);
  assert.equal(session.dirty, false);
  assert.equal(drafts.load(NOTE_ID, "sess-a"), null);

  // Reload: the grant carries the same body/revision and there is nothing left to prompt for.
  const reloaded = makeSession(
    transportFor(clock, { body: "Alice reconciled", revision: 5 }),
    makeDrafts(clock, storage)
  );
  await reloaded.open();
  assert.equal(reloaded.body, "Alice reconciled");
  assert.equal(reloaded.dirty, false);
});

test("an uncertain save with a different authoritative body keeps both sides across reload", async () => {
  const clock = makeClock();
  const storage = new MemoryStorage();
  const drafts = makeDrafts(clock, storage);
  const transport = transportFor(clock, { body: "server", revision: 4 });
  transport.save = async () => ({ type: "timeout" });
  transport.state = async () => ({
    note: { noteId: NOTE_ID, revision: 7, body: "Peer winner", deleted: false }
  });

  const session = makeSession(transport, drafts);
  await session.open();
  session.setBody("My losing Markdown\nsecond line");
  const result = await session.flush({ reason: "manual" });

  assert.equal(result.type, "noteSaveRejected");
  assert.equal(result.reason, "staleRevision");
  assert.equal(session.state, "conflict");
  assert.equal(session.body, "My losing Markdown\nsecond line");

  const retained = drafts.load(NOTE_ID, "sess-a");
  assert.equal(retained.body, "My losing Markdown\nsecond line");
  assert.equal(retained.unresolved, true);

  const reloaded = makeDrafts(clock, storage).load(NOTE_ID, "sess-a");
  assert.equal(reloaded.body, "My losing Markdown\nsecond line");
});

test("closing while a save is in flight waits for the ack and does not lose the body", async () => {
  const clock = makeClock();
  const storage = new MemoryStorage();
  const drafts = makeDrafts(clock, storage);
  const transport = transportFor(clock);
  let resolveSave;
  transport.save = args => new Promise(resolve => { resolveSave = resolve; });

  const session = makeSession(transport, drafts);
  await session.open();
  session.setBody("Closing during save");

  const saving = session.flush({ reason: "manual" });
  await settle();
  assert.equal(session.state, "saving");

  const closing = session.close({ reason: "done" });
  await settle();
  assert.equal(session.state, "saving", "close waits instead of dropping the pending save");

  resolveSave({
    type: "noteSaveAck",
    revision: 5,
    sequence: 1,
    bodyHash: noteBodyHash("Closing during save"),
    accepted: true
  });
  const result = await closing;
  await saving.catch(() => {});

  assert.equal(result.ok, true);
  assert.equal(result.type, "noteEditEnded");
  assert.equal(session.state, "closed");
  assert.equal(session.confirmedRevision, 5);
  assert.equal(drafts.load(NOTE_ID, "sess-a"), null);
});

test("closing while a save is in flight and the lease dies keeps the exact draft", async () => {
  const clock = makeClock();
  const storage = new MemoryStorage();
  const drafts = makeDrafts(clock, storage);
  const transport = transportFor(clock);
  let resolveSave;
  transport.save = () => new Promise(resolve => { resolveSave = resolve; });

  const session = makeSession(transport, drafts);
  await session.open();
  session.setBody("Lease died during close");

  const saving = session.flush({ reason: "manual" });
  await settle();
  const closing = session.close({ reason: "done" });
  await settle();

  resolveSave({ type: "noteSaveRejected", reason: "leaseLost" });
  const result = await closing;
  await saving.catch(() => {});

  assert.equal(result.ok, false);
  assert.equal(session.state, "leaseLost");
  const retained = drafts.load(NOTE_ID, "sess-a");
  assert.ok(retained);
  assert.equal(retained.body, "Lease died during close");
  assert.equal(retained.unresolved, true);
});

test("two tabs on the same note: the stale tab keeps its body and the winner stays visible", async () => {
  const clock = makeClock();
  let page = { body: "server", revision: 4, claims: [] };
  const transportForTab = (clientSessionId) => ({
    calls: { save: [], state: [] },
    begin: async () => ({
      type: "noteEditGranted",
      lease: lease(clientSessionId),
      revision: page.revision,
      body: page.body,
      layout: "plain",
      skin: null,
      deleted: false
    }),
    heartbeat: async () => ({ type: "noteEditHeartbeatAck", leaseToken: lease().leaseToken }),
    preview: () => {},
    save: async args => {
      if (args.baseRevision !== page.revision) {
        page = {
          ...page,
          claims: [...page.claims, {
            id: `claim-${clientSessionId}`, body: args.body, at: clock.now(),
            authorId: "user-1", baseRevision: args.baseRevision, revision: page.revision,
            outcome: "stale"
          }]
        };
        return { type: "noteSaveRejected", reason: "staleRevision", revision: page.revision };
      }
      page = { ...page, body: args.body, revision: page.revision + 1 };
      return {
        type: "noteSaveAck",
        revision: page.revision,
        sequence: args.sequence,
        bodyHash: noteBodyHash(args.body),
        accepted: true
      };
    },
    appearance: async args => ({ type: "noteAppearanceAck", layout: args.layout, skin: args.skin }),
    end: async () => ({ type: "noteEditEnded", revision: page.revision, released: true }),
    state: async () => ({ note: { noteId: NOTE_ID, ...page, deleted: false, claims: page.claims } }),
    now: clock.now,
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: id => clock.clearTimeout(id)
  });

  const drafts = makeDrafts(clock, new MemoryStorage());
  const tabA = makeSession(transportForTab("tab-a"), drafts, { sessionId: "tab-a" });
  const tabB = makeSession(transportForTab("tab-b"), drafts, { sessionId: "tab-b" });
  await tabA.open();
  await tabB.open();

  tabA.setBody("Tab A body");
  tabB.setBody("Tab B body");

  const ackA = await tabA.flush({ reason: "manual" });
  assert.equal(ackA.type, "noteSaveAck");
  const rejectedB = await tabB.flush({ reason: "manual" });

  assert.equal(rejectedB.type, "noteSaveRejected");
  assert.equal(rejectedB.reason, "staleRevision");
  assert.equal(tabB.state, "conflict");
  assert.equal(tabB.body, "Tab B body");
  assert.equal(page.body, "Tab A body");
  assert.ok(page.claims.some(claim => claim.body === "Tab B body"));
  assert.equal(drafts.load(NOTE_ID, "tab-b").body, "Tab B body");
  assert.equal(drafts.load(NOTE_ID, "tab-b").unresolved, true);
  assert.equal(drafts.load(NOTE_ID, "tab-a"), null);
});

test("a reconnect reacquires the lease and continues above the persisted sequence", async () => {
  const clock = makeClock();
  const storage = new MemoryStorage();
  const drafts = makeDrafts(clock, storage);

  const firstTransport = transportFor(clock, { lastSequence: 5 });
  const first = makeSession(firstTransport, drafts);
  await first.open();
  first.applyLeaseLost("leaseLost");
  assert.equal(first.state, "leaseLost");
  assert.equal(drafts.load(NOTE_ID, "sess-a"), null, "nothing was dirty yet");

  // An unsent local edit after the lease is lost must survive to the next open.
  first.setBody("Recovered after reconnect");
  first.flushDraft();
  assert.equal(drafts.load(NOTE_ID, "sess-a").body, "Recovered after reconnect");
  assert.equal(drafts.load(NOTE_ID, "sess-a").unresolved, true);

  const secondTransport = transportFor(clock, {
    body: "server", revision: 4, lastSequence: 5
  });
  const second = makeSession(secondTransport, makeDrafts(clock, storage));
  assert.equal(second.sequence, 0);
  await second.open();
  assert.equal(second.sequence, 5, "the grant seeds the persisted sequence");
  // The app applies the recovered draft body after the grant (never silently makes it clean).
  second.setBody("Recovered after reconnect");
  assert.equal(second.dirty, true);

  const ack = await second.flush({ reason: "manual" });
  assert.equal(ack.type, "noteSaveAck");
  assert.equal(secondTransport.calls.save[0].sequence, 6);
});

test("a sequenceOutOfOrder rejection reseeds and retries instead of stranding text", async () => {
  const clock = makeClock();
  const drafts = makeDrafts(clock, new MemoryStorage());
  const transport = transportFor(clock);
  const sequences = [];
  transport.save = async args => {
    sequences.push(args.sequence);
    if (sequences.length === 1) {
      return {
        type: "noteSaveRejected",
        reason: "sequenceOutOfOrder",
        revision: 4,
        receipt: { sequence: 9, clientSessionId: "sess-a" }
      };
    }
    return {
      type: "noteSaveAck",
      revision: 5,
      sequence: args.sequence,
      bodyHash: noteBodyHash(args.body),
      accepted: true
    };
  };

  const session = makeSession(transport, drafts);
  await session.open();
  session.setBody("Retry sequence body");
  const first = await session.flush({ reason: "manual" });
  assert.equal(first.retry, true);
  assert.equal(session.state, "editing");

  const second = await session.flush({ reason: "manual" });
  assert.equal(second.type, "noteSaveAck");
  assert.deepEqual(sequences, [1, 10]);
  assert.equal(session.dirty, false);
});

test("routine typing is coalesced instead of storing every keystroke", async () => {
  const clock = makeClock();
  const storage = new MemoryStorage();
  const drafts = makeDrafts(clock, storage);
  let writes = 0;
  const save = drafts.save.bind(drafts);
  drafts.save = (...args) => { writes += 1; return save(...args); };

  const transport = transportFor(clock);
  const session = makeSession(transport, drafts);
  await session.open();
  for (let index = 0; index < 20; index += 1) {
    session.setBody(`keystroke ${index}`);
    clock.advance(5);
  }
  session.flushDraft();

  assert.equal(writes, 1, "twenty keystrokes inside the debounce share one local write");
  assert.equal(drafts.load(NOTE_ID, "sess-a").history, undefined);
});
