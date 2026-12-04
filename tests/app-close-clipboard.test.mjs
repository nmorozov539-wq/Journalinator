import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const dom = new JSDOM("<!doctype html><body></body>", {
  pretendToBeVisual: true, url: "http://localhost/"
});
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) globalThis[key] = dom.window[key];
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);

const gm = makeUser("AppCloseGM000001", { isGM: true });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env);
foundry.applications = {
  api: {
    ApplicationV2: class {
      constructor() { this.element = null; }
      render() { return this; }
      close() { this.closed = true; return this; }
    },
    DialogV2: {
      confirm: async () => true, prompt: async () => null, wait: async () => null
    }
  }
};
foundry.utils.cleanHTML = html => html;
const { default: JournalApp } = await import("../scripts/app/journal-app.mjs");
const { buildClipboardTransfer } = await import("../scripts/private-transfer.mjs");
const { sharedSourceExpectation } = await import("../scripts/clipboard-model.mjs");
const { layoutPage } = await import("../scripts/socket/core.mjs");
const { clipboardService } = await import("../scripts/clipboard-service.mjs");
const { bindMessageHandler } = await import("../scripts/socket/transport.mjs");
const { handleMessage } = await import("../scripts/socket/router.mjs");

async function sourceCut() {
  const note = await JournalEntryPage.create({
    name: `app-close-${foundry.utils.randomID()}`,
    type: "fvtt-journalinator.note",
    system: { body: "# App close source", authorId: gm.id }
  }, { parent: containers.shared });
  const layout = layoutPage(containers.shared).system;
  await containers.shared.pages.get(containers.ids.layoutPage).update({
    "system.cards": {
      ...(layout.cards ?? {}),
      [note.id]: { x: 20, y: 20, anchors: { main: { kind: "main", x: 0.5, y: 0 } } }
    }
  });
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: layoutPage(containers.shared).system
  }, { noteIds: [note.id], fromUserId: gm.id });
  const expectation = sharedSourceExpectation(
    containers.shared.pages, layoutPage(containers.shared).system, [note.id], []
  );
  const state = clipboardService.setCut({
    origin: "shared", transfer, expectation,
    source: { kind: "shared", userId: gm.id, worldId: game.world.id, noteIds: [note.id], freePinIds: [] }
  });
  return { note, state };
}

function mountApp() {
  const app = new JournalApp();
  app.element = document.createElement("main");
  document.body.append(app.element);
  return app;
}

function destinationFor(app) {
  const canvas = {
    root: app.element,
    newCardPosition: () => ({ x: 100, y: 100 }),
    selection: { setSelection() {} }
  };
  let started;
  let release;
  const began = new Promise(resolve => { started = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const destination = {
    page: { id: `AppCloseDest${foundry.utils.randomID()}` },
    canvas,
    importClipboardTransfer: async () => {
      started();
      return pending;
    }
  };
  return {
    canvas,
    host: {
      element: app.element,
      _currentView: () => "private",
      _privateWorkspace: () => destination
    },
    began,
    release: value => release(value),
    destination
  };
}

test("T1 actual JournalApp close disarms Cut before deferred shared-editor teardown", async () => {
  const { note, state } = await sourceCut();
  const app = mountApp();
  const destination = destinationFor(app);
  let releaseEditor;
  let startedEditor;
  const editorStarted = new Promise(resolve => { startedEditor = resolve; });
  const editorPending = new Promise(resolve => { releaseEditor = resolve; });
  app._sharedEditor().deactivate = () => { startedEditor(); return editorPending; };
  let removals = 0;
  bindMessageHandler(async (message, sender) => {
    if (message.type === "clipboardRemoveShared") removals += 1;
    return handleMessage(message, sender);
  });
  try {
    const operation = app._clipboard.pasteState(state, destination.host, destination.canvas);
    await destination.began;
    const closing = app._onClose();
    assert.equal(clipboardService.isCut, false, "Cut is disarmed before the first teardown await");
    await editorStarted;
    destination.release({ ok: true, noteIds: ["AppCloseDestNote"], freePinRefs: [] });
    const result = await operation;
    assert.equal(result.cancelled, true);
    assert.equal(notesStorePage(note.id).system.deleted ?? null, null, "shared source stays live");
    assert.equal(removals, 0, "no source-removal request is issued during close");
    releaseEditor();
    await closing;
  } finally {
    bindMessageHandler(handleMessage);
    clipboardService.clear();
  }
});

test("T1 actual JournalApp close disarms Cut before deferred private-workspace destroy", async () => {
  const { note, state } = await sourceCut();
  const app = mountApp();
  const destination = destinationFor(app);
  app._sharedEditor().deactivate = async () => {};
  let releasePrivate;
  let startedPrivate;
  const privateStarted = new Promise(resolve => { startedPrivate = resolve; });
  const privatePending = new Promise(resolve => { releasePrivate = resolve; });
  app._privateWorkspace().destroy = () => { startedPrivate(); return privatePending; };
  let removals = 0;
  bindMessageHandler(async (message, sender) => {
    if (message.type === "clipboardRemoveShared") removals += 1;
    return handleMessage(message, sender);
  });
  try {
    const operation = app._clipboard.pasteState(state, destination.host, destination.canvas);
    await destination.began;
    const closing = app._onClose();
    assert.equal(clipboardService.isCut, false, "Cut is disarmed before private teardown await");
    await privateStarted;
    destination.release({ ok: true, noteIds: ["AppCloseDestNote2"], freePinRefs: [] });
    const result = await operation;
    assert.equal(result.cancelled, true);
    assert.equal(notesStorePage(note.id).system.deleted ?? null, null);
    assert.equal(removals, 0);
    releasePrivate();
    await closing;
  } finally {
    bindMessageHandler(handleMessage);
    clipboardService.clear();
  }
});

function notesStorePage(noteId) {
  return game.journal.get(containers.ids.shared)?.pages.get(noteId);
}
