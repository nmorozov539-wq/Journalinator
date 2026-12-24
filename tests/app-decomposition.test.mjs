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
  default: JournalApp, clipboardEntryForNote, themeApplicationChanged, isTextEntryTarget
} = await import("../scripts/app/journal-app.mjs");
const undo = await import("../scripts/app/journal-app/undo.mjs");
const appearanceBridge = await import("../scripts/app/journal-app/appearance-bridge.mjs");
const { createEditorHost } = await import("../scripts/app/journal-app/editor-host.mjs");
const { createTransferController } = await import("../scripts/app/journal-app/transfers.mjs");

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

  assert.equal(clipboardEntryForNote, undo.clipboardEntryForNote);
  assert.equal(isTextEntryTarget, undo.isTextEntryTarget);
  assert.equal(themeApplicationChanged, appearanceBridge.themeApplicationChanged);
  assert.equal(typeof createEditorHost, "function");
  assert.equal(typeof createTransferController, "function");
});

test("shared multi-delete keeps undo ordering and one acknowledgement notice", async () => {
  const a = await note("# Undo A\n\nFirst");
  const b = await note("# Undo B\n\nSecond");
  const previousUser = game.user;
  game.user = player;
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
    const wrote = await waitFor(() => env.socketLog.some(entry => entry.message.type === "deleteNotes"));
    assert.equal(wrote, true, "multi-selection sends one deleteNotes request");
    const request = env.socketLog.find(entry => entry.message.type === "deleteNotes").message;
    assert.deepEqual([...request.noteIds].sort(), [a.id, b.id].sort());
    assert.equal(typeof request.undoId, "string");
    assert.ok(request.undoId);

    const noticesBefore = env.notifications.length;
    Hooks.callAll("journalinatorWriteApplied", {
      forUserId: player.id, kind: "delete", undoId: request.undoId, noteIds: [a.id]
    });
    assert.equal(env.notifications.length, noticesBefore,
      "one acknowledgement does not show the batch notice yet");
    Hooks.callAll("journalinatorWriteApplied", {
      forUserId: player.id, kind: "delete", undoId: request.undoId, noteIds: [b.id]
    });
    assert.deepEqual(env.notifications.at(-1), ["info", "Deleted 2 notes"]);

    const beforeUndo = env.socketLog.length;
    // Deleting the focused card leaves DOM focus on <body>; the app still owns the shortcut.
    assert.equal(document.activeElement === document.body || document.activeElement === null
      || host.contains(document.activeElement), true);
    document.body.dispatchEvent(new KeyboardEvent("keydown", {
      key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true
    }));
    const restored = await waitFor(() => env.socketLog.slice(beforeUndo)
      .some(entry => entry.message.type === "canvasHistory" && entry.message.direction === "undo"));
    assert.equal(restored, true, "Ctrl+Z from body still uses the unified canvas history protocol");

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
  const previous = game.user;
  game.user = player;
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
  controller.bindGlobalKeydown();
  const press = (target, key, extra = {}) => {
    const event = new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true, ...extra });
    target.dispatchEvent(event); return event;
  };
  try {
    controller.onHistoryState({ forUserId: player.id, canUndo: true, canRedo: true });
    assert.equal(root.querySelector(".jn-canvas-undo").disabled, false);
    assert.equal(root.querySelector(".jn-canvas-redo").disabled, false);
    const start = env.socketLog.length;
    press(canvas.root, "z"); press(canvas.root, "Z", { shiftKey: true }); press(canvas.root, "y");
    assert.deepEqual(env.socketLog.slice(start).map(entry => entry.message.direction), ["undo", "redo", "redo"]);
    const textStart = env.socketLog.length;
    for (const field of root.querySelectorAll("textarea, input")) {
      assert.equal(press(field, "z").defaultPrevented, false);
      assert.equal(press(field, "Z", { shiftKey: true }).defaultPrevented, false);
    }
    assert.equal(press(document.body, "z").defaultPrevented, false);
    assert.equal(env.socketLog.length, textStart);
    view = "private"; controller.syncButtons();
    assert.equal(root.querySelector(".jn-canvas-undo").disabled, true, "empty private history never falls through to shared");
    assert.equal(root.querySelector(".jn-canvas-redo").disabled, false);
    press(canvas.root, "z"); press(canvas.root, "Z", { shiftKey: true });
    assert.equal(privateUndo, 1); assert.equal(privateRedo, 1);
    assert.equal(env.socketLog.length, textStart, "private Undo/Redo sends no shared writes");
    press(root.querySelector(".jn-canvas-redo"), "z", { shiftKey: true });
    assert.equal(privateRedo, 2, "focused history buttons still target their canvas");
  } finally { controller.disposeKeydown(); root.remove(); game.user = previous; }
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
