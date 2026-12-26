import { test } from "node:test";
import assert from "node:assert/strict";
import { NoteEditorSession, noteBodyHash, AUTOSAVE_MS } from "../scripts/editor/session.mjs";
import { DraftStore } from "../scripts/editor/drafts.mjs";
import { setImageCaption, setImageLayout } from "../scripts/editor/image-caption.mjs";

const NOTE = "Note000000000001";
const SESSION = "sess-a";
const INITIAL = "# Mara Vey\n\n![Mara](modules/fvtt-journalinator/portrait.png)\n"
  + "Keeper of the tide clock\n\nShe saw the bell.\n\nAnother clue.";

function makeClock(start = 10000) {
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
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const timer of timers.values()) {
          if (timer.at > target) continue;
          if (!next || timer.at < next.at || (timer.at === next.at && timer.id < next.id)) {
            next = timer;
          }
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

async function settle(rounds = 40) {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

class MemoryStorage {
  constructor() {
    this.map = new Map();
  }

  get length() {
    return this.map.size;
  }

  key(index) {
    return [...this.map.keys()][index] ?? null;
  }

  getItem(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }

  setItem(key, value) {
    this.map.set(key, String(value));
  }

  removeItem(key) {
    this.map.delete(key);
  }
}

class DirectTransport {
  constructor(clock, server) {
    this.clock = clock;
    this.server = server;
    this.defer = false;
    this.pending = [];
    this.calls = { save: [], end: [] };
    this.leaseCount = 0;
  }

  now() { return this.clock.now(); }
  setTimeout(fn, ms) { return this.clock.setTimeout(fn, ms); }
  clearTimeout(id) { this.clock.clearTimeout(id); }

  lease() {
    this.leaseCount += 1;
    return {
      canvasId: "shared",
      noteId: NOTE,
      userId: "user-1",
      clientSessionId: SESSION,
      leaseToken: `lease-${this.leaseCount}`,
      gmEpoch: "epoch-1"
    };
  }

  async begin() {
    return {
      type: "noteEditGranted",
      lease: this.lease(),
      revision: this.server.revision,
      body: this.server.body,
      layout: this.server.layout,
      skin: this.server.skin,
      deleted: false
    };
  }

  async heartbeat(args) {
    return {
      type: "noteEditHeartbeatAck",
      leaseToken: args.lease.leaseToken,
      gmEpoch: args.lease.gmEpoch,
      revision: this.server.revision
    };
  }

  preview() {}

  save(args) {
    this.calls.save.push(args);
    if (this.defer) {
      return new Promise((resolve, reject) => {
        this.pending.push({ args, resolve, reject });
      });
    }
    return Promise.resolve(this.accept(args));
  }

  accept(args) {
    this.server.body = args.body;
    this.server.revision += 1;
    return {
      type: "noteSaveAck",
      accepted: true,
      revision: this.server.revision,
      sequence: args.sequence,
      bodyHash: noteBodyHash(args.body)
    };
  }

  async appearance(args) {
    return { type: "noteAppearanceAck", layout: args.layout, skin: args.skin };
  }

  async end(args) {
    this.calls.end.push(args);
    if (typeof args.body === "string") {
      this.server.body = args.body;
      this.server.revision += 1;
    }
    return {
      type: "noteEditEnded",
      released: true,
      revision: this.server.revision
    };
  }

  async state() {
    return {
      notes: [{
        noteId: NOTE,
        body: this.server.body,
        revision: this.server.revision,
        deleted: false
      }]
    };
  }
}

function makeDrafts(clock, storage) {
  return new DraftStore({
    origin: "https://test.invalid",
    worldId: "world-1",
    userId: "user-1",
    canvasId: "shared",
    storage,
    now: clock.now,
    timers: clock
  });
}

function makeSession(clock, transport, drafts, server) {
  return new NoteEditorSession({
    noteId: NOTE,
    note: {
      body: server.body,
      revision: server.revision,
      layout: server.layout,
      skin: server.skin
    },
    transport,
    drafts,
    clientSessionId: SESSION,
    directShared: true,
    now: clock.now,
    timers: clock
  });
}

test("caption typing with a stale own save does not leave spurious recovery after the final save", async () => {
  const clock = makeClock();
  const storage = new MemoryStorage();
  const server = { body: "", revision: 0, layout: "plain", skin: null };
  const transport = new DirectTransport(clock, server);
  const drafts = makeDrafts(clock, storage);

  // Create an ordinary note with the Markdown shown in the integration scenario.
  const first = makeSession(clock, transport, drafts, server);
  await first.open();
  first.setBody(INITIAL);
  const initialSave = await first.flush();
  assert.equal(initialSave.type, "noteSaveAck");
  const initialClose = await first.close();
  assert.equal(initialClose.type, "noteEditEnded");
  assert.equal(server.body, INITIAL);
  assert.equal(drafts.load(NOTE, SESSION), null);

  // Reopen the saved note in direct mode.
  const session = makeSession(clock, transport, drafts, server);
  await session.open();
  const leftBody = setImageLayout(INITIAL, 0, "left");
  assert.notEqual(leftBody, INITIAL);

  // Click Left: its autosave is now in flight while the caption is being typed.
  session.setBody(leftBody);
  transport.defer = true;
  clock.advance(AUTOSAVE_MS);
  await settle();
  assert.equal(transport.pending.length, 1);
  transport.defer = false;

  const captionBase = "Keeper of the tide clock\n";
  const typedText = "North Harbour";
  let typed = "";
  for (let index = 0; index < typedText.length; index += 1) {
    clock.advance(110);
    typed += typedText[index];
    session.setBody(setImageCaption(leftBody, 0, captionBase + typed));
    if (typed === "Nor") {
      const pending = transport.pending.shift();
      pending.resolve(transport.accept(pending.args));
      await settle();
    }
  }

  const expectedBody = setImageCaption(leftBody, 0, captionBase + typedText);
  assert.equal(session.body, expectedBody);

  // The live unsaved copy is present before the queued final autosave finishes.
  clock.advance(160);
  await settle();
  const liveDraft = drafts.load(NOTE, SESSION);
  assert.ok(liveDraft, "the live unsaved caption is kept locally");
  assert.equal(liveDraft.body, expectedBody);

  // Wait past the final autosave, then Escape/close.
  clock.advance(3000);
  await settle();
  assert.equal(session.dirty, false);
  assert.equal(server.body, expectedBody);
  const closed = await session.close();
  assert.equal(closed.type, "noteEditEnded");

  // Reload: the saved note already has the full caption, so there is nothing to recover.
  const reloadedDrafts = makeDrafts(clock, storage);
  const reloaded = reloadedDrafts.load(NOTE, SESSION);
  assert.equal(
    reloaded,
    null,
    `spurious recovery draft remains: ${JSON.stringify(reloaded?.body)}`
  );
});
