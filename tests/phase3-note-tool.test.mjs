import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of ["document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter", "getSelection"]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("Phase3NoteGM000001", { isGM: true });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
foundry.utils.cleanHTML = html => html;
foundry.applications = { api: {
  ApplicationV2: class { constructor() { this.element = null; } render() { return this; } close() { return this; } },
  DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null }
}, apps: { FilePicker: class { render() {} } } };
const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const { startAppearanceRuntime, disposeAppearanceRuntime } = await import("../scripts/appearance/runtime.mjs");
const { default: JournalApp } = await import("../scripts/app/journal-app.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { t } = await import("../scripts/i18n.mjs");

test.afterEach(() => { disposeAppearanceRuntime(); });
const tick = () => new Promise(resolve => setTimeout(resolve, 50));
const waitFor = async (check, timeout = 5000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (check()) return true;
    await tick();
  }
  return check();
};
async function mountPrivate() {
  await startAppearanceRuntime();
  const page = await privateStore.createFor(gm);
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
  app._creation.setSelection({ type: "entry", id: "blank" });
  app._creation.setDefaultEnabled(true);
  app._setView("private");
  await redraw();
  return { app, host, page, workspace: app._privateWorkspace() };
}
async function mountShared() {
  await startAppearanceRuntime();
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
  return { app, host, canvas: app._sharedCanvas() };
}
const clickBoard = (canvas, x, y) => {
  const rect = canvas.root.getBoundingClientRect();
  const clientX = rect.left + canvas.view.x + x * canvas.view.k;
  const clientY = rect.top + canvas.view.y + y * canvas.view.k;
  canvas.root.dispatchEvent(new MouseEvent("pointerdown", {
    bubbles: true, cancelable: true, button: 0, clientX, clientY
  }));
  canvas.root.dispatchEvent(new MouseEvent("pointerup", {
    bubbles: true, cancelable: true, button: 0, clientX, clientY
  }));
};
const editorTextarea = workspace =>
  workspace.editor?.editor?.root?.querySelector("textarea.jn-source-input");

test("Note tool stays armed across placements; blank Esc disarms and keeps the editor open", async () => {
  const { app, host, workspace } = await mountPrivate();
  const canvas = workspace.canvas;
  try {
    const page = workspace.page;
    const noteCount = () => Object.keys(privateStore.read(page).notes).length;
    host.querySelector(".journalinator-private-new").click();
    assert.equal(canvas.notePlacement, true, "the Note button arms placement");
    clickBoard(canvas, 200, 200);
    assert.equal(await waitFor(() => noteCount() === 1 && workspace.editor.isEditing), true);
    assert.equal(canvas.notePlacement, true, "placing a note keeps the Note tool armed");
    const firstId = workspace.editor.noteId;
    assert.equal(canvas.notePlacementBlankNoteId, firstId, "the freshly placed blank note is tracked");
    assert.equal(workspace.editor.isEditing, true, "the new note opens for editing");

    // Another click places another note while the first blank editor/note stays behind.
    clickBoard(canvas, 320, 260);
    assert.equal(await waitFor(() => noteCount() === 2 && workspace.editor.isEditing
      && workspace.editor.noteId !== firstId), true);
    assert.equal(canvas.notePlacement, true, "another click placed another note while armed");
    assert.ok(privateStore.read(page).notes[firstId], "the earlier blank note stays");
    const secondId = workspace.editor.noteId;

    // The first Esc disarms the tool and keeps the still-blank editor open.
    const textarea = editorTextarea(workspace);
    assert.ok(textarea);
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    textarea.dispatchEvent(escape);
    assert.equal(canvas.notePlacement, false, "first Esc disarms the Note tool");
    assert.equal(workspace.editor.isEditing, true, "the blank editor stays open");
    assert.equal(workspace.editor.noteId, secondId);
    assert.equal(escape.defaultPrevented, true);

    // Arming again and placing another note works, then typing quietly disarms.
    await workspace.editor.close();
    assert.equal(workspace.editor.isEditing, false);
    assert.equal(noteCount(), 2, "blank notes already placed stay");
    host.querySelector(".journalinator-private-new").click();
    clickBoard(canvas, 440, 320);
    assert.equal(await waitFor(() => noteCount() === 3 && workspace.editor.isEditing), true);
    assert.equal(canvas.notePlacement, true);
    const thirdTextarea = editorTextarea(workspace);
    thirdTextarea.value = "Typed text";
    thirdTextarea.dispatchEvent(new InputEvent("input", {
      bubbles: true, inputType: "insertText", data: "Typed text"
    }));
    assert.equal(canvas.notePlacement, false, "typing quietly disarms the Note tool");
    assert.equal(workspace.editor.isEditing, true, "typing leaves the editor open");
    await workspace.editor.close();
    assert.equal(noteCount(), 3);
  } finally {
    await app._onClose();
    host.remove();
  }
});

test("private link-tool pin paths are one undo step on the private desk", async () => {
  const { app, host, workspace } = await mountPrivate();
  const canvas = workspace.canvas;
  try {
    const page = workspace.page;
    const baseline = new Set(Object.keys(privateStore.read(page).notes));
    const noteCount = () => Object.keys(privateStore.read(page).notes).length - baseline.size;
    host.querySelector(".journalinator-private-new").click();
    clickBoard(canvas, 200, 200);
    assert.equal(await waitFor(() => noteCount() === 1 && workspace.editor.isEditing), true);
    await workspace.editor.close();
    clickBoard(canvas, 420, 220);
    assert.equal(await waitFor(() => noteCount() === 2 && workspace.editor.isEditing), true);
    await workspace.editor.close();
    const ids = Object.keys(workspace.workspace.notes).filter(id => !baseline.has(id));
    const [a, b] = ids;
    const style = { material: "linen", thickness: 3, slack: 0.1,
      pattern: "continuous", ends: "standard", color: "", secondaryColor: "" };
    const ok = await workspace.boardPinAction({
      type: "path", sourceRef: `n:${a}:main`, targetRef: `n:${b}:main`,
      pins: [{ x: 500, y: 500 }], style
    });
    assert.equal(ok, true);
    const pins = Object.values(workspace.workspace.layout.pins);
    assert.equal(pins.length, 1, "one free pin was created");
    assert.equal(pins[0].x, 500);
    assert.equal(pins[0].y, 500);
    assert.equal(Object.keys(workspace.workspace.layout.pinLinks).length, 2,
      "the path links note A -> pin -> note B");
    assert.equal(await workspace.undo(), true);
    assert.equal(Object.keys(workspace.workspace.layout.pins).length, 0,
      "one undo removes the pin created by the thread");
    assert.equal(Object.keys(workspace.workspace.layout.pinLinks).length, 0,
      "one undo removes the whole thread");
    assert.equal(await workspace.redo(), true);
    assert.equal(Object.keys(workspace.workspace.layout.pins).length, 1);
    assert.equal(Object.keys(workspace.workspace.layout.pinLinks).length, 2);
    assert.equal(t("JN.Link.PickStart").length > 0, true);
  } finally {
    await app._onClose();
    host.remove();
  }
});

test("shared Note tool stays armed and disarms on typing", async () => {
  const { app, host, canvas } = await mountShared();
  try {
    const count = () => notesStore.getAllNotes().length;
    host.querySelector(".journalinator-new").click();
    assert.equal(canvas.notePlacement, true);
    clickBoard(canvas, 200, 200);
    assert.equal(await waitFor(() => count() === 1 && app._sharedEditor().isEditing()), true);
    assert.equal(canvas.notePlacement, true, "shared placement stays armed after creating a note");
    assert.equal(app._sharedEditor().isEditing(), true, "the new shared note opens for editing");
    const textarea = app._sharedEditor().root.querySelector("textarea.jn-source-input");
    assert.ok(textarea);
    textarea.value = "Shared text";
    textarea.dispatchEvent(new InputEvent("input", {
      bubbles: true, inputType: "insertText", data: "Shared text"
    }));
    assert.equal(canvas.notePlacement, false, "typing disarms shared placement");
    assert.equal(app._sharedEditor().isEditing(), true, "typing leaves the shared editor open");
    await app._sharedEditor().close();
  } finally {
    await app._onClose();
    host.remove();
  }
});
