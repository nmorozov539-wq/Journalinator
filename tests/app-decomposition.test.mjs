import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) {
  globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);

const { Hooks, installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("GM00000000000001", { isGM: true, name: "GM" });
const player = makeUser("Player0000000001", { name: "Alex" });
const env = installFoundry({ user: gm, users: [gm, player] });
const containers = await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
const { reconcileDirectPermissions } = await import("../scripts/store/direct-permissions.mjs");
assert.equal((await reconcileDirectPermissions()).ok, true);

foundry.applications = {
  api: {
    ApplicationV2: class {
      constructor() { this.element = null; }
      render() { return this; }
      close() { this.closed = true; return this; }
    },
    DialogV2: {
      confirm: async () => true,
      prompt: async () => null,
      wait: async () => null
    }
  }
};
foundry.utils.cleanHTML = html => html;

const STRINGS = {
  "JN.Delete.Notice": "Deleted {count} notes",
  "JN.Delete.ConfirmTitle": "Delete notes?",
  "JN.Delete.ConfirmMultiple": "Delete {count} notes?",
  "JN.Common.OK": "OK",
  "JN.Common.Close": "Close",
  "JN.Common.Cancel": "Cancel"
};
const baseLocalize = game.i18n.localize;
game.i18n.localize = (key, data) => {
  const value = STRINGS[key] ?? baseLocalize(key, data);
  return data ? value.replace(/\{(\w+)\}/g, (_, name) => String(data[name] ?? "")) : value;
};

const {
  default: JournalApp, themeApplicationChanged
} = await import("../scripts/app/journal-app.mjs");
const undo = await import("../scripts/app/journal-app/undo.mjs");
const appearanceBridge = await import("../scripts/app/journal-app/appearance-bridge.mjs");
const { createEditorHost } = await import("../scripts/app/journal-app/editor-host.mjs");
const { createTransferController } = await import("../scripts/app/journal-app/transfers.mjs");
const { createActionRegistry } = await import("../scripts/app/actions/registry.mjs");
const { createActionDispatcher } = await import("../scripts/app/actions/dispatcher.mjs");
const { DEFAULT_BINDING_ACTIONS } = await import("../scripts/app/actions/keybindings.mjs");

async function waitFor(check, timeoutMs = 1000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) return false;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return true;
}

async function note(body) {
  return JournalEntryPage.create({
    name: `jn-note-${foundry.utils.randomID()}`,
    type: "fvtt-journalinator.note",
    system: { body, authorId: gm.id }
  }, { parent: containers.shared });
}

async function mountApp() {
  const app = new JournalApp();
  const host = document.createElement("div");
  document.body.append(host);
  app.element = host;
  app._onFirstRender();
  const redraw = async () => {
    app._replaceHTML(await app._renderHTML(await app._prepareContext()), host);
    app._onRender();
  };
  app.render = redraw;
  await redraw();
  return { app, host };
}

function select(host, id, ctrlKey = false) {
  const canvasRoot = host.querySelector(".jn-canvas");
  const card = canvasRoot.querySelector(`.jn-card[data-id="${id}"]`);
  assert.ok(card, `card ${id}`);
  card.dispatchEvent(new MouseEvent("pointerdown", {
    bubbles: true, button: 0, clientX: 10, clientY: 10, ctrlKey
  }));
  canvasRoot.dispatchEvent(new MouseEvent("pointerup", {
    bubbles: true, button: 0, clientX: 10, clientY: 10, ctrlKey
  }));
  return canvasRoot;
}

test("the façade composes the extracted modules and keeps the stable helper export paths", () => {
  const app = new JournalApp();
  assert.equal(typeof app._sharedCanvas, "function");
  assert.equal(typeof app._sharedEditor, "function");
  assert.equal(typeof app._openTrash, "function");
  assert.equal(typeof app._syncSelectionControls, "function");
  assert.equal(typeof app._appearance.resolveNoteAppearance, "function");
  assert.equal(typeof app._editorHost.beginEditing, "function");
  assert.equal(typeof app._transfers.openSendPanel, "function");
  assert.equal(typeof app._undo.promptDeletePins, "function");

  assert.equal(themeApplicationChanged, appearanceBridge.themeApplicationChanged);
  assert.equal(typeof createEditorHost, "function");
  assert.equal(typeof createTransferController, "function");
  for (const removed of [
    "activeClipboardEntries", "clipboardEntryForNote", "clipboardPasteMessage",
    "collectCopyableNotes", "isTextEntryTarget"
  ]) {
    assert.equal(Object.hasOwn(undo, removed), false, `${removed} legacy helper is retired`);
  }
});

test("shared multi-delete keeps undo ordering and stays local", async () => {
  const socket = await import("../scripts/socket.mjs");
  const { clearDirectHistory } = await import("../scripts/direct-history.mjs");
  const a = await note("# Undo A\n\nFirst");
  const b = await note("# Undo B\n\nSecond");
  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  await layout.update({
    [`system.cards.${a.id}`]: { x: 10, y: 10, anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } } },
    [`system.cards.${b.id}`]: { x: 300, y: 10, anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } } }
  });
  const previousUser = game.user;
  game.user = player;
  clearDirectHistory({ userId: player.id, shared: containers.shared });
  const beforeSockets = env.socketLog.length;
  const { app, host } = await mountApp();
  try {
    const canvasRoot = select(host, a.id);
    select(host, b.id, true);
    assert.deepEqual([...app._sharedCanvas().getSelectedNoteIds()].sort(), [a.id, b.id].sort());

    const deleteEvent = new KeyboardEvent("keydown", {
      key: "Delete", bubbles: true, cancelable: true
    });
    canvasRoot.dispatchEvent(deleteEvent);
    assert.equal(deleteEvent.defaultPrevented, true, "the global shortcut handles Delete");
    const deleted = await waitFor(() =>
      Boolean(a.system.deleted) && Boolean(b.system.deleted));
    assert.equal(deleted, true, "multi-selection deletes both notes locally");
    assert.equal(env.socketLog.length, beforeSockets, "shared deletion emits no relay traffic");

    const beforeUndo = env.socketLog.length;
    // Deleting the focused card leaves DOM focus on <body>; the app still owns the shortcut.
    assert.equal(document.activeElement === document.body || document.activeElement === null
      || host.contains(document.activeElement), true);
    document.body.dispatchEvent(new KeyboardEvent("keydown", {
      key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true
    }));
    const restored = await waitFor(() => !a.system.deleted && !b.system.deleted);
    assert.equal(restored, true, "Ctrl+Z from body still replays the local shared history");
    assert.equal(env.socketLog.length, beforeUndo, "undo stays local");
  } finally {
    app._onClose();
    game.user = previousUser;
    host.remove();
  }
});

test("the transfer popover keeps its trigger state and dismisses on Escape and outside pointerdown", async () => {
  const page = await note("# Transfer\n\nSelected");
  const { app, host } = await mountApp();
  try {
    select(host, page.id);
    const button = host.querySelector('.jn-note-controls [data-action="send"]');
    assert.equal(button.disabled, false);
    button.click();

    const panel = host.querySelector(".journalinator-transfer-send");
    assert.equal(panel.hidden, false, "clicking Send opens the popover");
    assert.equal(button.getAttribute("aria-expanded"), "true");
    assert.ok(panel.querySelector(".jn-transfer-recipient"), "recipient options render");

    document.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true
    }));
    assert.equal(panel.hidden, true, "Escape closes the popover");
    assert.equal(button.getAttribute("aria-expanded"), "false");

    button.click();
    assert.equal(panel.hidden, false);
    document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    assert.equal(panel.hidden, true, "an outside pointerdown closes the popover");
    assert.equal(button.getAttribute("aria-expanded"), "false");
  } finally {
    app._onClose();
    host.remove();
  }
});

test("Undo/Redo follows canvas focus and leaves note text, forms and the other canvas alone", async () => {
  const socket = await import("../scripts/socket.mjs");
  const { clearDirectHistory } = await import("../scripts/direct-history.mjs");
  const previous = game.user;
  game.user = player;
  const created = await socket.requestEditReply({
    type: "createNote", body: "# Undo focus", layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    x: 10, y: 20
  });
  assert.equal(created.type, "noteCreated");
  clearDirectHistory({ userId: player.id, shared: containers.shared });
  await socket.requestWrite({ type: "moveCard", noteId: created.noteId, x: 120, y: 140 });
  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  assert.equal(layout.system.cards[created.noteId].x, 120);
  const root = document.createElement("div");
  root.innerHTML = '<div class="jn-canvas" tabindex="0"><textarea></textarea><input></div><div class="jn-canvas-history-actions"><button class="jn-canvas-undo"></button><button class="jn-canvas-redo"></button></div>';
  document.body.append(root);
  let view = "shared", privateUndo = 0, privateRedo = 0;
  const canvas = { root: root.querySelector(".jn-canvas") };
  const workspace = { page: { id: "private" }, canvas,
    undo: () => { privateUndo++; }, redo: () => { privateRedo++; },
    canvasHistoryState: () => ({ canUndo: false, canRedo: true }) };
  const controller = undo.createUndoController({ element: root, _currentView: () => view,
    _sharedCanvas: () => canvas, _privateWorkspace: () => workspace });
  const registry = createActionRegistry([
    { id: "canvas.undo", defaultBindings: DEFAULT_BINDING_ACTIONS["canvas.undo"],
      run: () => controller.undoLatest() },
    { id: "canvas.redo", defaultBindings: DEFAULT_BINDING_ACTIONS["canvas.redo"],
      run: () => controller.redoLatest() }
  ]);
  const dispatcher = createActionDispatcher({
    registry, host: { element: root }, document, platform: globalThis.navigator
  });
  dispatcher.bind();
  const press = (target, key, extra = {}) => {
    const event = new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true, ...extra });
    target.dispatchEvent(event); return event;
  };
  const waitFor = async check => {
    for (let index = 0; index < 100; index += 1) {
      if (check()) return true;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    return false;
  };
  const waitForLayoutX = x => waitFor(() => layout.system.cards[created.noteId].x === x);
  try {
    controller.syncButtons();
    assert.equal(root.querySelector(".jn-canvas-undo").disabled, false);
    const start = env.socketLog.length;
    const firstUndo = press(canvas.root, "z");
    assert.equal(firstUndo.defaultPrevented, true, "shared Ctrl+Z is consumed by the dispatcher");
    assert.equal(await waitForLayoutX(10), true, "shared Ctrl+Z replays the local history");
    press(canvas.root, "Z", { shiftKey: true });
    assert.equal(await waitForLayoutX(120), true, "shared redo replays the local history");
    press(canvas.root, "y");
    assert.equal(await waitForLayoutX(120), true);
    assert.equal(env.socketLog.length, start, "shared Undo/Redo stays local");
    const textStart = env.socketLog.length;
    for (const field of root.querySelectorAll("textarea, input")) {
      assert.equal(press(field, "z").defaultPrevented, false);
      assert.equal(press(field, "Z", { shiftKey: true }).defaultPrevented, false);
    }
    document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    assert.equal(press(document.body, "z").defaultPrevented, false,
      "a deliberate outside interaction releases the shortcut");
    assert.equal(env.socketLog.length, textStart);
    view = "private"; controller.syncButtons();
    assert.equal(root.querySelector(".jn-canvas-undo").disabled, true, "empty private history never falls through to shared");
    assert.equal(root.querySelector(".jn-canvas-redo").disabled, false);
    press(canvas.root, "z"); press(canvas.root, "Z", { shiftKey: true });
    assert.equal(await waitFor(() => privateUndo === 1 && privateRedo === 1), true);
    assert.equal(env.socketLog.length, textStart, "private Undo/Redo sends no shared writes");
    press(root.querySelector(".jn-canvas-redo"), "z", { shiftKey: true });
    assert.equal(await waitFor(() => privateRedo === 2), true,
      "focused history buttons still target their canvas");
  } finally {
    dispatcher.dispose();
    controller.dispose();
    root.remove();
    game.user = previous;
  }
});

test("a failed shared acquisition closes the editor so the next attempt is not alreadyEditing", async () => {
  const created = await note("# Acquire\n\nBody");
  const card = document.createElement("div");
  card.className = "jn-card";
  const cards = new Map([[created.id, card]]);
  let editing = false;
  let openCalls = 0;
  let closeCalls = 0;
  let openResult = { ok: false, type: "timeout", reason: "timeout" };
  const editor = {
    noteId: null,
    root: document.createElement("div"),
    isEditing: () => editing,
    async open(noteId) {
      openCalls += 1;
      this.noteId = noteId;
      if (openResult.ok) editing = true;
      return openResult;
    },
    async close() {
      closeCalls += 1;
      editing = false;
      this.noteId = null;
      return { ok: true, type: "closed", released: false };
    }
  };
  const canvas = {
    cardEls: cards,
    setEditingNote(id) { this.editingNote = id; },
    isNoteLocked: () => false
  };
  const host = {
    _currentView: () => "shared",
    _sharedEditor: () => editor,
    _sharedCanvas: () => canvas,
    _privateWorkspace: () => null,
    _syncSelectionControls() {},
    _resumeDeferredShellRender() {},
    render() {}
  };
  const controller = createEditorHost(host);
  try {
    const first = await controller.beginEditing(created.id);
    assert.equal(first.type, "timeout");
    assert.equal(closeCalls, 1, "the mounted nonterminal session is closed");
    assert.equal(editing, false);
    assert.equal(canvas.editingNote, null);
    assert.equal(card.classList.contains("jn-editing"), false);

    openResult = { ok: true, type: "noteEditGranted" };
    const second = await controller.beginEditing(created.id);
    assert.equal(openCalls, 2, "the next attempt opens instead of returning alreadyEditing");
    assert.equal(second.ok, true);
    assert.equal(editing, true);
  } finally {
    await editor.close().catch(() => {});
  }
});
