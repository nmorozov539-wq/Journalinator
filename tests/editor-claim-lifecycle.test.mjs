import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "CompositionEvent", "Range", "NodeFilter"
]) {
  globalThis[key] = dom.window[key];
}

const { default: NoteEditor, getTabSessionId } = await import("../scripts/app/editor.mjs");
const { DraftStore } = await import("../scripts/editor/drafts.mjs");
const { noteBodyHash } = await import("../scripts/editor/session.mjs");
const { ClaimResolutionStore } = await import("../scripts/app/editor/claim-recovery.mjs");

const NOTE_ID = "Note000000000001";
const NOW = 10_000_000;

const STRINGS = {
  "JN.Recovery.ClaimsTitle": "Recover another saved version?",
  "JN.Recovery.ClaimsNotice": "Compare copies from saves that lost a race.",
  "JN.Recovery.CurrentSaved": "Current saved text",
  "JN.Recovery.ClaimFrom": "Saved by {author} · {time}",
  "JN.Recovery.CopyText": "Copy text",
  "JN.Recovery.SaveAsNote": "Save as new note",
  "JN.Recovery.RestoreClaim": "Restore this version",
  "JN.Recovery.DiscardClaim": "Ignore this copy",
  "JN.Recovery.KeepCurrent": "Keep current text",
  "JN.Recovery.Retention": "Copies are bounded.",
  "JN.Recovery.Title": "Recover unsaved text?",
  "JN.Recovery.CurrentSavedText": "Current saved text",
  "JN.Recovery.YourDraft": "Your unsaved draft",
  "JN.Recovery.RecoverDraft": "Recover draft",
  "JN.Recovery.Discard": "Discard",
  "JN.Recovery.UnknownAuthor": "Another author"
};
const t = (key, data) => {
  const value = STRINGS[key] ?? key;
  if (!data) return value;
  return value.replace(/\{(\w+)\}/g, (_, name) => String(data[name] ?? ""));
};

class MemoryStorage {
  constructor() { this.map = new Map(); }
  get length() { return this.map.size; }
  key(index) { return [...this.map.keys()][index] ?? null; }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  setItem(key, value) { this.map.set(key, String(value)); }
  removeItem(key) { this.map.delete(key); }
}

function claim(id, body, overrides = {}) {
  return {
    id, body, authorId: "alice", at: NOW - 100,
    requestId: `req-${id}`, clientSessionId: "other-tab",
    sequence: 1, baseRevision: 3, revision: 4, bodyHash: `hash-${id}`,
    outcome: "stale", ...overrides
  };
}

function makeDrafts(storage) {
  return new DraftStore({
    origin: "https://test.invalid",
    worldId: "world-1",
    userId: "user-1",
    canvasId: "shared",
    storage,
    now: () => NOW,
    timers: {
      setTimeout: (fn, ms) => {
        const timer = setTimeout(fn, ms);
        timer?.unref?.();
        return timer;
      },
      clearTimeout: id => clearTimeout(id)
    }
  });
}

function makeResolutions(storage) {
  return new ClaimResolutionStore({
    origin: "https://test.invalid",
    worldId: "world-1",
    userId: "user-1",
    canvasId: "shared",
    storage,
    now: () => NOW
  });
}

class EditorTransport {
  constructor({ body = "Current saved", revision = 7, claims = [] } = {}) {
    this.body = body;
    this.revision = revision;
    this.claims = claims;
    this.resolveCalls = [];
    this.saves = [];
  }
  lease() {
    return {
      canvasId: "shared", noteId: NOTE_ID, userId: "user-1",
      clientSessionId: "tab-test", leaseToken: "lease-1", gmEpoch: "epoch-1"
    };
  }
  begin() {
    return Promise.resolve({
      type: "noteEditGranted",
      lease: this.lease(),
      revision: this.revision,
      body: this.body,
      layout: "plain",
      skin: null,
      deleted: false,
      saveClaims: this.claims
    });
  }
  heartbeat() {
    return Promise.resolve({ type: "noteEditHeartbeatAck", leaseToken: "lease-1" });
  }
  preview() {}
  save(args) {
    this.saves.push(args);
    this.body = args.body;
    this.revision += 1;
    return Promise.resolve({
      type: "noteSaveAck", revision: this.revision, sequence: args.sequence,
      bodyHash: noteBodyHash(args.body), accepted: true
    });
  }
  appearance(args) {
    return Promise.resolve({ type: "noteAppearanceAck", layout: args.layout, skin: args.skin });
  }
  end() {
    return Promise.resolve({ type: "noteEditEnded", revision: this.revision, released: true });
  }
  state() {
    return Promise.resolve({
      type: "noteEditState",
      note: {
        noteId: NOTE_ID, revision: this.revision, body: this.body,
        deleted: false, saveClaims: this.claims
      }
    });
  }
  resolveClaim(args) {
    this.resolveCalls.push({ ...args });
    return Promise.resolve({
      type: "noteSaveClaimResolved",
      claimId: args.claimId,
      resolution: args.resolution,
      resolvedAt: NOW
    });
  }
}

function installDirectMode() {
  globalThis.game = {
    settings: { get: () => "direct" },
    world: { id: "world-1" },
    user: { id: "user-1" },
    users: new Map([["alice", { id: "alice", name: "Alice" }]])
  };
}

function makeEditor({ transport, drafts, resolutions }) {
  const editor = new NoteEditor({ transport, drafts, claimResolutions: resolutions, t, now: () => NOW });
  const host = document.createElement("div");
  document.body.appendChild(host);
  return { editor, host };
}

function clearBody() {
  document.body.replaceChildren();
}

async function settle(rounds = 40) {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

test("direct mode surfaces shared claims with no local draft and resolves a restore", async () => {
  clearBody();
  installDirectMode();
  const storage = new MemoryStorage();
  globalThis.sessionStorage = storage;
  const drafts = makeDrafts(new MemoryStorage());
  const resolutions = makeResolutions(new MemoryStorage());
  const claims = [claim("a", "Alice Markdown\nline 2")];
  const transport = new EditorTransport({ body: "Current saved", revision: 7, claims });
  const { editor, host } = makeEditor({ transport, drafts, resolutions });

  const opening = editor.open(NOTE_ID, {
    host,
    note: { system: { body: "Current saved", revision: 7, layout: "plain", skin: null } }
  });
  await settle();

  const dialog = document.body.querySelector(".jn-recovery-claims");
  assert.ok(dialog, "a claim is surfaced even though this tab has no draft");
  assert.equal(
    dialog.querySelector(".jn-recovery-claim .jn-recovery-preview").textContent,
    "Alice Markdown\nline 2"
  );

  dialog.querySelector('.jn-recovery-claim [data-action="restore"]').click();
  const result = await opening;
  assert.equal(result.ok, true);
  assert.equal(editor.draftBody, "Alice Markdown\nline 2");
  assert.deepEqual(transport.resolveCalls, [{
    noteId: NOTE_ID, claimId: "a", resolution: "restored"
  }]);
  assert.equal(resolutions.get(NOTE_ID, "a").durable, true);
  await editor.close({ reason: "test" });
});

test("a reload does not prompt for an already-restored claim", async () => {
  clearBody();
  installDirectMode();
  globalThis.sessionStorage = new MemoryStorage();
  const resolutionStorage = new MemoryStorage();
  const claims = [claim("a", "Resolved claim text")];

  const firstTransport = new EditorTransport({ body: "Current saved", revision: 7, claims });
  const first = makeEditor({
    transport: firstTransport,
    drafts: makeDrafts(new MemoryStorage()),
    resolutions: makeResolutions(resolutionStorage)
  });
  const opening = first.editor.open(NOTE_ID, {
    host: first.host,
    note: { system: { body: "Current saved", revision: 7, layout: "plain", skin: null } }
  });
  await settle();
  document.body.querySelector('.jn-recovery-claim [data-action="discard"]').click();
  await opening;
  await first.editor.close({ reason: "test" });

  clearBody();
  const secondTransport = new EditorTransport({ body: "Current saved", revision: 7, claims });
  const second = makeEditor({
    transport: secondTransport,
    drafts: makeDrafts(new MemoryStorage()),
    resolutions: makeResolutions(resolutionStorage)
  });
  const reopened = await second.editor.open(NOTE_ID, {
    host: second.host,
    note: { system: { body: "Current saved", revision: 7, layout: "plain", skin: null } }
  });
  assert.equal(reopened.ok, true);
  assert.equal(document.body.querySelector(".jn-recovery-claims"), null,
    "a dismissed claim is not offered again after reload");
  assert.equal(secondTransport.resolveCalls.length, 0);
  await second.editor.close({ reason: "test" });
});

test("choosing a local draft and then a shared claim keeps the local body recoverable", async () => {
  clearBody();
  installDirectMode();
  const tabStorage = new MemoryStorage();
  globalThis.sessionStorage = tabStorage;
  const drafts = makeDrafts(new MemoryStorage());
  const sessionId = getTabSessionId(tabStorage);
  drafts.save(NOTE_ID, sessionId, {
    body: "Local draft body",
    baseRevision: 6,
    acknowledgedBody: "Current saved",
    acknowledgedRevision: 6,
    at: NOW - 1200,
    unresolved: true
  });

  const resolutions = makeResolutions(new MemoryStorage());
  const claims = [claim("a", "Shared claim chosen")];
  const transport = new EditorTransport({ body: "Current saved", revision: 7, claims });
  const { editor, host } = makeEditor({ transport, drafts, resolutions });

  const opening = editor.open(NOTE_ID, {
    host,
    note: { system: { body: "Current saved", revision: 7, layout: "plain", skin: null } }
  });
  await settle();
  const localDialog = document.body.querySelector(".jn-recovery");
  assert.ok(localDialog, "the local draft comparison comes first");
  localDialog.querySelector('[data-action="recover"]').click();
  await settle();

  const claimDialog = document.body.querySelector(".jn-recovery-claims");
  assert.ok(claimDialog, "the shared claim follows the resolved local draft");
  claimDialog.querySelector('.jn-recovery-claim [data-action="restore"]').click();

  const result = await opening;
  assert.equal(result.ok, true);
  assert.equal(editor.draftBody, "Shared claim chosen");
  const retained = drafts.load(NOTE_ID, sessionId);
  assert.ok(retained, "the losing local body is not deleted");
  assert.equal(retained.body, "Local draft body");
  assert.equal(retained.retired, true);
  assert.equal(retained.unresolved, true);
  await editor.close({ reason: "test" });
});
