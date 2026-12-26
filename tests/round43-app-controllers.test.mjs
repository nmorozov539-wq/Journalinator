/**
 * Round 43 characterizations for the extracted render scheduler, document router and shared
 * camera seams. These pin coalescing/cancellation, deferred shell renders, hook ownership,
 * outbox identity and private/shared change routing without mounting the full app shell.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const gm = makeUser("Round43GM0000001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm], worldId: "round43-world" });
const containers = await makeContainers(env);
const { createRenderScheduler } = await import("../scripts/app/journal-app/render-scheduler.mjs");
const {
  createDocumentRouter, documentScope, isOutboxPage
} = await import("../scripts/app/journal-app/document-router.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");

function schedulerHarness() {
  const frames = new Map();
  let nextFrame = 1;
  const previousWindow = globalThis.window;
  globalThis.window = {
    requestAnimationFrame(callback) {
      const id = nextFrame++;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id) {
      frames.delete(id);
    }
  };
  const events = [];
  const state = { closing: false, defer: false, rendered: true, shared: true };
  const scheduler = createRenderScheduler({
    isClosing: () => state.closing,
    shouldDeferShellRender: () => state.defer,
    isShellRendered: () => state.rendered,
    isSharedBoardView: () => state.shared,
    renderShell: () => events.push("render"),
    refreshBoardImpl: dirtyCardIds => {
      const hint = dirtyCardIds instanceof Set ? [...dirtyCardIds] : null;
      events.push(["refresh", hint]);
    }
  });
  return {
    scheduler, frames, events, state,
    flushFrames() {
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback();
    },
    restore() {
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
    }
  };
}

test("render scheduler coalesces shell microtasks and board frames, unions dirty ids and cancels on close", async () => {
  const h = schedulerHarness();
  try {
    h.scheduler.scheduleShellRender();
    h.scheduler.scheduleShellRender();
    await Promise.resolve();
    assert.deepEqual(h.events, ["render"], "multiple invalidations coalesce into one shell render");

    h.events.length = 0;
    h.scheduler.scheduleBoardRefresh(["card-a"]);
    h.scheduler.scheduleBoardRefresh(["card-b", "card-a"]);
    assert.equal(h.frames.size, 1, "position hints share one animation frame");
    h.flushFrames();
    assert.deepEqual(h.events, [["refresh", ["card-a", "card-b"]]],
      "coalesced dirty ids union into one narrow refresh");

    h.events.length = 0;
    h.scheduler.scheduleBoardRefresh(["card-c"]);
    h.scheduler.scheduleBoardRefresh();
    h.flushFrames();
    assert.deepEqual(h.events, [["refresh", null]],
      "a mixed update invalidates the pending narrow hint");

    h.events.length = 0;
    h.scheduler.scheduleBoardRefresh(["card-d"]);
    h.scheduler.refreshBoard();
    assert.equal(h.frames.size, 0, "a direct refresh cancels the queued frame");
    assert.deepEqual(h.events, [["refresh", null]]);

    h.events.length = 0;
    h.state.defer = true;
    h.scheduler.scheduleShellRender();
    assert.deepEqual(h.events, [["refresh", null]],
      "a deferred shell render refreshes the board without rendering the shell");
    h.state.defer = false;
    h.scheduler.resumeDeferredShellRender();
    await Promise.resolve();
    assert.deepEqual(h.events, [["refresh", null], "render"],
      "resuming flushes exactly the pending deferred shell render");

    h.events.length = 0;
    h.scheduler.scheduleShellRender();
    h.scheduler.scheduleBoardRefresh(["card-e"]);
    h.state.closing = true;
    h.scheduler.cancel();
    assert.equal(h.frames.size, 0, "close cancels the queued board frame");
    await Promise.resolve();
    assert.deepEqual(h.events, [], "queued microtasks and frames are no-ops after close");
    h.scheduler.scheduleShellRender();
    await Promise.resolve();
    assert.deepEqual(h.events, [], "a closed scheduler schedules no new shell work");
  } finally {
    h.restore();
  }
});

test("render scheduler invalidation falls back to full refresh and skips rendered/view mismatches", () => {
  const h = schedulerHarness();
  try {
    h.scheduler.scheduleBoardRefresh(["card-a"]);
    h.scheduler.invalidatePendingBoardHint();
    h.flushFrames();
    assert.deepEqual(h.events, [["refresh", null]]);

    h.events.length = 0;
    h.state.rendered = false;
    h.scheduler.scheduleBoardRefresh(["card-b"]);
    h.flushFrames();
    assert.deepEqual(h.events, [], "unrendered shell skips board refresh");

    h.state.rendered = true;
    h.state.shared = false;
    h.scheduler.scheduleBoardRefresh(["card-c"]);
    h.flushFrames();
    assert.deepEqual(h.events, [], "private view skips shared board refresh");
  } finally {
    h.restore();
  }
});

function routerHarness({ view = "shared", privatePageId = null, sharedNoteRefreshed = false, reloadError = null } = {}) {
  const calls = {
    shell: 0, board: [], invalidate: 0, refreshBoard: 0, refreshNote: [],
    filter: 0, privateChrome: 0, inbox: 0, removed: [], reloaded: []
  };
  let currentView = view;
  let currentPrivatePageId = privatePageId;
  const router = createDocumentRouter({
    getView: () => currentView,
    privatePageId: () => currentPrivatePageId,
    handlePrivatePageRemoved: pageId => calls.removed.push(pageId),
    reloadPrivateWorkspace: pageId => {
      calls.reloaded.push(pageId);
      if (reloadError) throw reloadError;
    },
    refreshPrivateChrome: () => { calls.privateChrome += 1; },
    refreshInbox: () => { calls.inbox += 1; },
    scheduleShellRender: () => { calls.shell += 1; },
    scheduleBoardRefresh: positionIds => calls.board.push(positionIds),
    invalidatePendingBoardHint: () => { calls.invalidate += 1; },
    refreshBoard: () => { calls.refreshBoard += 1; },
    refreshSharedNote: noteId => {
      calls.refreshNote.push(noteId);
      return sharedNoteRefreshed;
    },
    updateFilterIndicator: () => { calls.filter += 1; }
  });
  return {
    router, calls,
    setView(next) { currentView = next; },
    setPrivatePageId(next) { currentPrivatePageId = next; }
  };
}

test("document scope resolves containers, private flags and rejects foreign parents", () => {
  const shared = { id: "SharedPage43", parent: { id: containers.shared.id }, flags: {} };
  const history = { id: "HistoryPage43", parent: { id: containers.history.id }, flags: {} };
  const priv = { id: "PrivatePage43", parent: { id: containers.private.id }, flags: {} };
  const foreign = { id: "ForeignPage43", parent: { id: "ForeignEntry43" }, flags: {} };
  const flagged = { id: "FlaggedPage43", parent: { id: containers.shared.id },
    flags: { "fvtt-journalinator": { private: true } } };
  assert.equal(documentScope(shared), "shared");
  assert.equal(documentScope(history), "history");
  assert.equal(documentScope(priv), "private");
  assert.equal(documentScope(foreign), null);
  assert.equal(documentScope(flagged), "private");
  assert.equal(documentScope({ id: "Orphan43" }), null);
});

test("outbox pages are matched only through the trusted private parent registry", () => {
  const originalRegistry = privateStore.provisioningRegistry;
  try {
    privateStore.provisioningRegistry = () => ({
      [gm.id]: { outboxPageId: "OutboxPage43" }
    });
    assert.equal(isOutboxPage({ id: "OutboxPage43", parent: { id: containers.private.id } }), true);
    assert.equal(isOutboxPage({ id: "OtherPage43", parent: { id: containers.private.id } }), false);
    assert.equal(isOutboxPage({ id: "OutboxPage43", parent: { id: containers.shared.id } }), false);
  } finally {
    privateStore.provisioningRegistry = originalRegistry;
  }
});

test("router keeps shared note content fast paths and routes other shared updates to board hints", () => {
  const h = routerHarness({ sharedNoteRefreshed: true });
  h.router.syncSharedCompatibility();
  const note = { id: "SharedNote43", type: "fvtt-journalinator.note",
    parent: { id: containers.shared.id }, flags: {} };
  h.router.handlePageChange(note, "update", {
    "system.body": "# Edited", "system.revision": 2
  });
  assert.deepEqual(h.calls.refreshNote, ["SharedNote43"]);
  assert.equal(h.calls.filter, 1, "note content fast path updates the filter indicator");
  assert.equal(h.calls.board.length, 0, "note content fast path skips the board refresh queue");

  const activity = containers.shared.pages.get(containers.ids.activityPage);
  h.router.handlePageChange(activity, "update", { "system.activity.x": 1 });
  assert.deepEqual(h.calls.board, [null], "non-note shared updates fall back to the coalesced board queue");

  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  h.router.handlePageChange(layout, "update", { "system.labels.extra.x": 10 });
  assert.deepEqual(h.calls.board, [null, null], "layout updates without a position-only shape stay full");
});

test("router compatibility transitions invalidate pending board hints and schedule one shell rebuild", () => {
  const h = routerHarness();
  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  const originalSchema = layout.system.schemaVersion;
  h.router.syncSharedCompatibility();
  try {
    layout.system.schemaVersion = 1;
    const note = { id: "CompatNote43", type: "fvtt-journalinator.note",
      parent: { id: containers.shared.id }, flags: {} };
    h.router.handlePageChange(note, "update", {
      "system.body": "# Incompatible", "system.revision": 2
    });
    assert.equal(h.calls.invalidate, 1, "a pending position hint is invalidated");
    assert.equal(h.calls.shell, 1, "compatibility transition rebuilds the shell once");
    assert.equal(h.calls.board.length, 0);
    assert.equal(h.calls.refreshNote.length, 0);
  } finally {
    layout.system.schemaVersion = originalSchema;
  }
});

test("private router refreshes only the active page and preserves pending/outbox identities", () => {
  const originalFindActive = privateStore.findActive;
  const originalFindPending = privateStore.findPending;
  const originalRegistry = privateStore.provisioningRegistry;
  const h = routerHarness({ view: "private", privatePageId: "ActiveDesk43" });
  try {
    privateStore.findActive = () => ({ id: "ActiveDesk43" });
    privateStore.findPending = () => null;
    h.router.setRenderedPrivatePendingId(null);

    const active = { id: "ActiveDesk43", parent: { id: containers.private.id }, flags: {} };
    h.router.handlePageChange(active, "update", { "system.x": 1 });
    assert.deepEqual(h.calls.reloaded, ["ActiveDesk43"]);
    assert.equal(h.calls.privateChrome, 1);
    assert.equal(h.calls.shell, 0);

    const stale = { id: "OtherDesk43", parent: { id: containers.private.id }, flags: {} };
    h.router.handlePageChange(stale, "update", { "system.x": 2 });
    assert.deepEqual(h.calls.reloaded, ["ActiveDesk43"],
      "another private page never reloads the mounted workspace");
    assert.equal(h.calls.privateChrome, 1);

    privateStore.findPending = () => ({ id: "OfferDesk43" });
    h.router.handlePageChange(active, "update", { "system.x": 3 });
    assert.equal(h.calls.shell, 1, "a changed pending offer schedules a shell render");
    h.router.setRenderedPrivatePendingId("OfferDesk43");

    privateStore.findActive = () => null;
    h.router.handlePageChange(active, "delete", {});
    assert.deepEqual(h.calls.removed, ["ActiveDesk43"],
      "deleting the active page drops the mounted workspace");
    assert.equal(h.calls.shell, 2);

    privateStore.provisioningRegistry = () => ({ [gm.id]: { outboxPageId: "OutboxPage43" } });
    const outbox = { id: "OutboxPage43", parent: { id: containers.private.id }, flags: {} };
    h.router.handlePageChange(outbox, "update", { "system.offer": true });
    assert.equal(h.calls.inbox, 1, "outbox changes refresh only the inbox badge/list");
    assert.equal(h.calls.shell, 2, "outbox changes never rebuild the open private workspace");
    assert.deepEqual(h.calls.removed, ["ActiveDesk43"]);
  } finally {
    privateStore.findActive = originalFindActive;
    privateStore.findPending = originalFindPending;
    privateStore.provisioningRegistry = originalRegistry;
  }
});

test("private incompatible reload failures schedule a shell render without touching private chrome", () => {
  const originalFindActive = privateStore.findActive;
  const originalFindPending = privateStore.findPending;
  const error = new Error("incompatible");
  error.name = "JN.Private.IncompatibleFormat";
  const h = routerHarness({ view: "private", privatePageId: "ActiveDesk43", reloadError: error });
  try {
    privateStore.findActive = () => ({ id: "ActiveDesk43" });
    privateStore.findPending = () => null;
    const active = { id: "ActiveDesk43", parent: { id: containers.private.id }, flags: {} };
    h.router.handlePageChange(active, "update", { "system.x": 1 });
    assert.equal(h.calls.shell, 1);
    assert.equal(h.calls.privateChrome, 0);
  } finally {
    privateStore.findActive = originalFindActive;
    privateStore.findPending = originalFindPending;
  }
});

test("document router binds one hook set, routes events and removes listeners on dispose", () => {
  const h = routerHarness();
  h.router.syncSharedCompatibility();
  const onNames = [];
  const offNames = [];
  const originalOn = Hooks.on;
  const originalOff = Hooks.off;
  const activity = containers.shared.pages.get(containers.ids.activityPage);
  try {
    Hooks.on = function on(name, fn) {
      onNames.push(name);
      return originalOn(name, fn);
    };
    Hooks.off = function off(name, id) {
      offNames.push(name);
      return originalOff(name, id);
    };
    h.router.bindHooks();
    h.router.bindHooks();
    assert.deepEqual(onNames, [
      "createJournalEntryPage", "updateJournalEntryPage",
      "deleteJournalEntryPage", "updateJournalEntry"
    ], "rebinding a live router registers no duplicate hooks");
    Hooks.callAll("updateJournalEntryPage", activity, {});
    assert.deepEqual(h.calls.board, [null]);
    h.router.dispose();
    h.router.dispose();
    assert.deepEqual(offNames.slice().sort(), onNames.slice().sort(),
      "dispose removes every registered hook exactly once");
    h.calls.board.length = 0;
    Hooks.callAll("updateJournalEntryPage", activity, {});
    assert.deepEqual(h.calls.board, [], "disposed hooks are inert");
  } finally {
    Hooks.on = originalOn;
    Hooks.off = originalOff;
    h.router.dispose();
  }
});
