/**
 * Round 40 clipboard consolidation.
 *
 * The native clipboard controller/service is the only object clipboard implementation. The old
 * per-view in-memory arrays, inert copy callbacks, legacy global keydown handler and unused
 * helper re-exports are retired; real shortcuts still dispatch through the action dispatcher.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { makeNoteOnTestBoard, TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = path => readFileSync(join(ROOT, path), "utf8");

function scriptsIn(directory) {
  const absolute = join(ROOT, directory);
  if (!existsSync(absolute)) return [];
  const out = [];
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    const relative = `${directory}/${entry.name}`;
    if (entry.isDirectory()) out.push(...scriptsIn(relative));
    else if (entry.name.endsWith(".mjs")) out.push(relative);
  }
  return out;
}

test("Round 40 removes in-memory clipboard paths, inert copy callbacks and legacy keydown", () => {
  const files = scriptsIn("scripts/app");
  for (const file of files) {
    const source = read(file);
    for (const pattern of [
      /\bbindGlobalKeydown\b/, /\bdisposeKeydown\b/, /\bonGlobalKeydown\b/,
      /\bactiveClipboardEntries\b/, /\bclipboardEntryForNote\b/, /\bclipboardPasteMessage\b/,
      /\bcollectCopyableNotes\b/, /\bisTextEntryTarget\b/,
      /\bcopyNotes\b/, /\bpasteClipboard\b/, /\bpasteNotes\b/,
      /\bonCopyNotes\b/, /\bexpectDeleteAcks\b/, /\bonDeleteApplied\b/,
      /\bthis\.onCopy\b/, /\bws\.onCopy\b/
    ]) {
      assert.doesNotMatch(source, pattern, `${file} still contains ${pattern}`);
    }
  }

  const app = read("scripts/app/journal-app.mjs");
  assert.match(app, /createClipboardController\(this\)/);
  assert.match(app, /this\._clipboard\.bind\(\)/);
  assert.match(app, /this\._clipboard\.dispose\(\)/);
  assert.doesNotMatch(app, /clipboardEntryForNote|clipboardPasteMessage|activeClipboardEntries|isTextEntryTarget/);

  const workspace = read("scripts/app/private-workspace.mjs");
  assert.match(workspace, /importClipboardTransfer\(/);
  assert.match(workspace, /moveClipboardSelection\(/);
  assert.match(workspace, /removeClipboardSelection\(/);
  assert.match(read("scripts/app/private-workspace/notes.mjs"),
    /export async function importClipboardTransfer\b/);
  assert.match(read("scripts/app/journal-app/clipboard.mjs"),
    /export function createClipboardController\b/);
});

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.document = dom.window.document;
globalThis.window = dom.window;
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.CSS = { escape: value => String(value).replace(/[^a-zA-Z0-9_-]/g, char => `\\${char}`) };
for (const key of ["Event", "KeyboardEvent", "MouseEvent", "Node", "HTMLElement", "NodeFilter"]) {
  globalThis[key] = dom.window[key];
}

const gm = makeUser("Round40GM0000001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
foundry.applications = { api: { DialogV2: {
  confirm: async () => true, prompt: async () => null, wait: async () => null
} } };
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { clipboardService } = await import("../scripts/clipboard-service.mjs");
const { clipboardMarker } = await import("../scripts/clipboard-model.mjs");
const { createClipboardController } = await import("../scripts/app/journal-app/clipboard.mjs");

const APPEARANCE = {
  version: 1,
  revision: 0,
  values: {
    note: {
      rendererId: "journalinator:auto",
      material: {
        definitionId: "round40:paper",
        color: { type: "swatch", id: "round40:swatch", fallback: "#eeddcc" },
        ink: { type: "literal", value: "#123456" },
        font: "serif"
      },
      effects: { tilt: { enabled: false } }
    }
  },
  lastWrite: null
};

function fakeCanvas(overrides = {}) {
  const root = document.createElement("div");
  document.body.append(root);
  return {
    root,
    viewport: { toWorld: (x, y) => ({ x, y }) },
    newCardPosition: () => ({ x: 500, y: 400 }),
    getSelectedNoteIds: () => [],
    getSelectedPinRefs: () => [],
    getSelectedLabelIds: () => [],
    visualBoards: { selectedId: null },
    selection: { setSelection() {} },
    ...overrides
  };
}

test("native clipboard carries a private graph to the shared canvas with templates, appearance and provenance", async () => {
  const page = await privateStore.createFor(gm);
  clipboardService.clear();
  const status = privateStore.inspectWorkspace(page);
  const workspace = status.workspace;
  workspace.layout.subBoards = structuredClone(TEST_SUB_BOARDS);
  const { note, card } = makeNoteOnTestBoard(privateStore, {
    body: "# Round 40\n\nNative graph",
    layout: "profile",
    template: { id: "profile", slots: { title: true, image: true, annotation: false } },
    creationTypeId: "profile",
    appearance: structuredClone(APPEARANCE),
    x: 120,
    y: 140,
    cards: workspace.layout.cards,
    notes: workspace.notes,
    subBoards: workspace.layout.subBoards
  });
  workspace.notes[note.id] = note;
  workspace.layout.cards[note.id] = card;
  workspace.layout.labels = {
    stamp: { noteId: note.id, stamp: "compass", color: "#53936b", corner: "top-left" }
  };
  workspace.layout.pins = {
    pinned: { noteId: note.id, x: 0.25, y: 0.5, isDefault: false }
  };
  await privateStore.save(page, workspace, status.rev);
  const stored = privateStore.read(privateStore.findById(page.id));

  const privateCanvas = fakeCanvas({ getSelectedNoteIds: () => [note.id] });
  const sharedCanvas = fakeCanvas({ selection: { setSelection() {} } });
  let view = "private";
  const host = {
    element: document.createElement("div"),
    _currentView: () => view,
    _privateWorkspace: () => ({
      page, workspace: stored, canvas: privateCanvas,
      // Controller seam used only when viewing the private canvas.
      layout: () => stored.layout
    }),
    _privateEditor: () => ({ isEditing: false }),
    _sharedCanvas: () => sharedCanvas,
    _sharedEditor: () => ({ isEditing: () => false }),
    _sharedWritable: () => true,
    _noteLocked: () => false
  };
  const controller = createClipboardController(host, { document });
  try {
    const copied = controller.prepareSelection();
    assert.equal(copied.ok, true);
    const state = clipboardService.current;
    assert.equal(state.origin, "private");
    assert.equal(state.mode, "copy");
    const packed = state.transfer.notes[0].note;
    assert.equal(packed.body, "# Round 40\n\nNative graph");
    assert.equal(packed.layout, "profile");
    assert.deepEqual(packed.template, {
      id: "profile", slots: { title: true, image: true, annotation: false }
    });
    assert.equal(packed.creationTypeId, "profile");
    assert.deepEqual(packed.appearance, APPEARANCE);

    const written = new Map();
    assert.equal(controller.writeClipboardData({
      setData: (type, value) => written.set(type, String(value))
    }, copied), true);
    assert.equal(written.get("application/x-journalinator-clipboard"),
      clipboardMarker(state.nonce, "private"));
    assert.match(written.get("text/plain"), /^Journalinator clipboard /);

    view = "shared";
    const pasted = await controller.pasteState(state, host, sharedCanvas);
    assert.equal(pasted.ok, true, pasted.reason);
    assert.equal(pasted.noteIds.length, 1);
    const destinationId = pasted.noteIds[0];
    assert.notEqual(destinationId, note.id);
    const destination = notesStore.getSharedPage(destinationId);
    assert.ok(destination, "the shared destination note exists");
    assert.equal(destination.system.body, "# Round 40\n\nNative graph");
    assert.equal(destination.system.layout, "profile");
    assert.deepEqual(destination.system.template, packed.template);
    assert.equal(destination.system.creationTypeId, "profile");
    assert.deepEqual(destination.system.appearance, APPEARANCE);
    const layout = notesStore.getLayout();
    assert.ok(layout.cards[destinationId]);
    assert.ok(Object.values(layout.labels).some(label =>
      label.noteId === destinationId && label.stamp === "compass"));
    assert.ok(Object.values(layout.pins).some(pin =>
      pin.noteId === destinationId && !pin.isDefault));
    assert.ok(privateStore.read(privateStore.findById(page.id)).notes[note.id],
      "Copy leaves the private source intact");
  } finally {
    controller.dispose();
    clipboardService.clear();
    privateCanvas.root.remove();
    sharedCanvas.root.remove();
    await privateStore.remove(page).catch(() => {});
  }
});
