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
    canvasRoot.dispatchEvent(new KeyboardEvent("keydown", {
      key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true
    }));
    const restored = await waitFor(() => env.socketLog.slice(beforeUndo)
      .filter(entry => entry.message.type === "restoreNote").length === 2);
    assert.equal(restored, true, "Ctrl+Z restores every note in the delete batch");
    const restores = env.socketLog.slice(beforeUndo)
      .map(entry => entry.message).filter(message => message.type === "restoreNote");
    assert.deepEqual(restores.map(message => message.noteId).sort(), [a.id, b.id].sort());
    assert.equal(restores.every(message => message.undoId === request.undoId), true,
      "every restore reuses the delete batch undo id");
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
