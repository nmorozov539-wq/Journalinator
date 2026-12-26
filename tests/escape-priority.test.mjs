import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createEscapeController } from "../scripts/app/journal-app/escape.mjs";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
const doc = dom.window.document;

function harness() {
  const root = doc.createElement("div");
  doc.body.append(root);
  const calls = [];
  const canvas = {
    root: doc.createElement("div"),
    visualBoards: {
      armed: false,
      gesture: null,
      selectedId: null,
      cancel() { calls.push("cancel-board-gesture"); },
      deactivate() { calls.push("deactivate-board"); this.armed = false; },
      clearSelection() { calls.push("clear-board"); this.selectedId = null; },
      permitted: () => true
    },
    pinInteraction: null,
    input: {
      active: false,
      cancelActiveGesture() { if (!this.active) return false; calls.push("cancel-input-drag"); this.active = false; return true; },
      hasActiveGesture() { return this.active; }
    },
    notePlacement: false,
    linkPlacement: null,
    pinTool: false,
    selectedNoteId: null,
    selectedNoteIds: new Set(),
    selectedPinRef: null,
    selectedPinRefs: new Set(),
    selectedLinkId: null,
    selectedLinkIds: new Set(),
    selectedLabelIds: new Set(),
    cancelNotePlacement() { calls.push("cancel-note"); this.notePlacement = false; },
    cancelLinkThread() {
      if (!this.linkPlacement?.unfinished) return false;
      calls.push("cancel-link-thread");
      this.linkPlacement = { ...this.linkPlacement, unfinished: false };
      return true;
    },
    cancelLinkTool() { calls.push("cancel-link"); this.linkPlacement = null; },
    deactivatePinTool() { calls.push("deactivate-pin"); this.pinTool = false; },
    closePinPopover(options) { calls.push(`close-pin-popover:${options?.restoreFocus}`); this.pinPopover = null; },
    clearSelection() {
      calls.push("clear-selection");
      this.selectedNoteId = null; this.selectedNoteIds.clear();
      this.selectedPinRef = null; this.selectedPinRefs.clear();
      this.selectedLinkId = null; this.selectedLinkIds.clear();
      this.selectedLabelIds.clear();
    },
    pins: { clearSelection() { calls.push("clear-pins"); } },
    selection: { closeLinkToolbar() { calls.push("close-link-toolbar"); } },
    selectionBar: { collapseSections() { calls.push("collapse-bar"); } },
    inspector: { closePopover() { calls.push("close-inspector-popover"); } },
    contextMenuController: { close() { calls.push("close-context-menu"); } }
  };
  const sharedEditor = { isEditing: () => true, close: async () => { calls.push("close-editor"); } };
  const privateEditor = { isEditing: true, close: async () => { calls.push("close-private-editor"); } };
  const host = {
    element: root,
    _currentView: () => "shared",
    _sharedCanvas: () => canvas,
    _privateWorkspace: () => ({ canvas, editor: privateEditor }),
    _sharedEditor: () => sharedEditor,
    _privateEditor: () => privateEditor,
    _laser: {
      armed: false,
      isArmed() { return this.armed; },
      deactivate() { calls.push("deactivate-laser"); this.armed = false; }
    },
    _undo: { closeHistory() { calls.push("close-history"); } },
    _transfers: { closePanels() { calls.push("close-transfer"); } },
    _creation: {
      closeActiveMenu() { return false; },
      cancelShortcutPlacement() { calls.push("cancel-shortcut-choice"); }
    }
  };
  return {
    host, canvas, calls, root,
    event: { target: root, preventDefault() {}, stopImmediatePropagation() {} }
  };
}

test("Escape dismisses an open popup before touching the editor or selection", async () => {
  const { host, canvas, calls, root, event } = harness();
  root.innerHTML = '<div class="jn-pin-popover"></div>';
  canvas.pinPopover = { anchor: null };
  canvas.selectedNoteId = "note";
  canvas.selectedNoteIds.add("note");
  assert.equal(await createEscapeController(host).handle(event), true);
  assert.deepEqual(calls, ["close-pin-popover:true"]);
});

test("Escape closes the editor before cancelling a gesture, tool or selection", async () => {
  const { host, canvas, calls, event } = harness();
  canvas.selectedNoteId = "note";
  canvas.selectedNoteIds.add("note");
  assert.equal(await createEscapeController(host).handle(event), true);
  assert.deepEqual(calls, ["close-editor"]);
});

test("Escape restores an uncommitted gesture and keeps the selection", async () => {
  const { host, canvas, calls, event } = harness();
  host._sharedEditor = () => ({ isEditing: () => false });
  canvas.visualBoards.gesture = { kind: "move" };
  canvas.selectedNoteId = "note";
  canvas.selectedNoteIds.add("note");
  assert.equal(await createEscapeController(host).handle(event), true);
  assert.deepEqual(calls, ["cancel-board-gesture"]);
});

test("Escape cancels the input controller's ordinary card/pin/stamp gesture first", async () => {
  const { host, canvas, calls, event } = harness();
  host._sharedEditor = () => ({ isEditing: () => false });
  canvas.input.active = true;
  canvas.selectedNoteId = "note";
  canvas.selectedNoteIds.add("note");
  assert.equal(await createEscapeController(host).handle(event), true);
  assert.deepEqual(calls, ["cancel-input-drag"]);
});

test("Escape deactivates one armed tool without clearing selected objects", async () => {
  const { host, canvas, calls, event } = harness();
  host._sharedEditor = () => ({ isEditing: () => false });
  canvas.notePlacement = true;
  canvas.selectedNoteId = "note";
  canvas.selectedNoteIds.add("note");
  assert.equal(await createEscapeController(host).handle(event), true);
  assert.deepEqual(calls, ["cancel-note", "cancel-shortcut-choice"]);
});

test("Escape clears one complete canvas selection, including a selected board", async () => {
  const { host, canvas, calls, event } = harness();
  host._sharedEditor = () => ({ isEditing: () => false });
  canvas.visualBoards.selectedId = "board";
  canvas.selectedNoteId = "note";
  canvas.selectedNoteIds.add("note");
  canvas.selectedLabelIds.add("stamp");
  canvas.selectedPinRefs.add("p:one");
  canvas.selectedLinkIds.add("wire");
  assert.equal(await createEscapeController(host).handle(event), true);
  assert.deepEqual(calls, [
    "clear-board", "clear-pins", "clear-selection", "close-link-toolbar",
    "collapse-bar", "close-inspector-popover"
  ]);
});

test("with nothing pending Escape is left to Foundry's normal window close", async () => {
  const { host, event } = harness();
  host._sharedEditor = () => ({ isEditing: () => false });
  assert.equal(await createEscapeController(host).handle(event), false);
});

test("the note editor keeps its own local Escape handling", async () => {
  const { host, event } = harness();
  const editor = doc.createElement("div");
  editor.className = "jn-note-editor";
  const input = doc.createElement("textarea");
  editor.append(input);
  event.target = input;
  assert.equal(await createEscapeController(host).handle(event), false);
});

test("recovery and image dialogs keep their own Escape handling outside the app root", async () => {
  const { host, canvas, event } = harness();
  host._sharedEditor = () => ({ isEditing: () => false });
  canvas.selectedNoteId = "note";
  canvas.selectedNoteIds.add("note");
  const controller = createEscapeController(host);
  for (const className of ["jn-recovery", "jn-image-dialog"]) {
    const dialog = doc.createElement("div");
    dialog.className = className;
    doc.body.append(dialog);
    try {
      const localEvent = { ...event, target: dialog };
      assert.equal(controller.hasPending(localEvent), false, className);
      assert.equal(await controller.handle(localEvent), false, className);
      assert.equal(canvas.selectedNoteId, "note", "canvas selection is untouched");
    } finally {
      dialog.remove();
    }
  }
});

test("Escape backs out of an unfinished Link thread first, then the armed Link tool", async () => {
  const { host, canvas, calls, event } = harness();
  host._sharedEditor = () => ({ isEditing: () => false });
  canvas.linkPlacement = { unfinished: true };
  const controller = createEscapeController(host);
  assert.equal(await controller.handle(event), true);
  assert.deepEqual(calls, ["cancel-link-thread"]);
  assert.ok(canvas.linkPlacement, "the Link tool stays armed after dropping its thread");
  calls.length = 0;
  assert.equal(await controller.handle(event), true);
  assert.deepEqual(calls, ["cancel-link"]);
  assert.equal(canvas.linkPlacement, null, "the second Escape exits the Link tool");
});

test("Escape disarms Note placement while its freshly placed blank editor keeps open", async () => {
  const { host, canvas, calls, event } = harness();
  canvas.notePlacement = true;
  canvas.notePlacementBlankNoteId = "blankNote";
  const editorTextarea = doc.createElement("textarea");
  const editor = doc.createElement("div");
  editor.className = "jn-note-editor";
  editor.append(editorTextarea);
  doc.body.append(editor);
  host._privateEditor = () => ({ isEditing: true, noteId: "blankNote" });
  host._currentView = () => "private";
  host._privateWorkspace = () => ({ canvas, editor: host._privateEditor() });
  const localEvent = { ...event, target: editorTextarea };
  const controller = createEscapeController(host);
  assert.equal(controller.hasPending(localEvent), true);
  assert.equal(await controller.handle(localEvent), true);
  assert.deepEqual(calls, ["cancel-note"]);
  assert.equal(canvas.notePlacement, false, "first Escape only disarms the Note tool");
  assert.equal(editor.isConnected, true, "the still-blank editor stays open");
  editor.remove();
});
