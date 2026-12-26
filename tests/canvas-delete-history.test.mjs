import { makeNoteOnTestBoard } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { Hooks, installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of ["document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent", "MouseEvent", "InputEvent", "Range", "NodeFilter"]) {
  globalThis[key] = dom.window[key];
}
globalThis.CSS = { escape: value => String(value).replace(/[^a-zA-Z0-9_-]/g, char => `\\${char}`) };
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
const gm = makeUser("DeleteHistoryGM1", { isGM: true });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
foundry.applications = { api: { DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null } } };
const { requestWrite } = await import("../scripts/socket.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { default: PrivateWorkspace } = await import("../scripts/app/private-workspace.mjs");
const { createUndoController } = await import("../scripts/app/journal-app/undo.mjs");
const { createActionRegistry } = await import("../scripts/app/actions/registry.mjs");
const { createActionDispatcher } = await import("../scripts/app/actions/dispatcher.mjs");
const { DEFAULT_BINDING_ACTIONS } = await import("../scripts/app/actions/keybindings.mjs");
const { normalizePinLink } = await import("../scripts/board-pins.mjs");
const { canvasWriteGroup, withCanvasHistoryGroup } = await import("../scripts/canvas-history.mjs");

const waitFor = async check => {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("canvas writes did not settle");
};

for (const board of ["shared", "private"]) test(`${board}: bulk Delete restores the complete selected graph with one Undo and one Redo`, async () => {
  const notes = {}, cards = {}, ids = [];
  for (let i = 0; i < 17; i++) {
    let note;
    if (board === "shared") {
      note = await JournalEntryPage.create({ name: `batch-${i}`, type: "fvtt-journalinator.note",
        system: { body: `# Batch ${i}`, authorId: gm.id } }, { parent: containers.shared });
      notes[note.id] = note.system;
    } else {
      note = makeNoteOnTestBoard(privateStore, { body: `# Batch ${i}`, cards: {}, notes: {}, x: 0, y: 0 }).note;
      notes[note.id] = note;
    }
    ids.push(note.id);
    cards[note.id] = { x: 20 + i % 4 * 240, y: 20 + Math.floor(i / 4) * 150, rotation: 0,
      sizing: { mode: "manual", width: 200, minHeight: 100 },
      anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } } };
  }
  const deletedIds = ids.slice(0, 16), outside = ids.at(-1);
  const pins = {
    freeA: { noteId: "", x: 1100, y: 600, isDefault: false },
    freeB: { noteId: "", x: 1200, y: 600, isDefault: false },
    attached: { noteId: ids[0], x: 0.5, y: 0.5, isDefault: false }
  };
  const pinLinks = {};
  for (let a = 0; a < 16; a++) for (let b = a + 1; b < 16; b++) {
    pinLinks[`wire${a}x${b}`] = normalizePinLink({ source: `n:${ids[a]}:main`, target: `n:${ids[b]}:main`, color: "#123456" });
  }
  const incidentIds = Object.keys(pinLinks);
  assert.equal(incidentIds.length, 120, "more threads than the history's 100-step capacity");
  pinLinks.independent = normalizePinLink({ source: "p:freeA", target: "p:freeB" });
  pinLinks.attachedWire = normalizePinLink({ source: "p:attached", target: `n:${ids[1]}:main` });
  const labels = {
    stamp: { noteId: ids[0], stamp: "compass", corner: "bottom-right", text: "", x: 0, y: 0, size: 12, color: "" },
    looseLabel: { text: "selected label", noteId: "", stamp: "", x: 100, y: 100, size: 12, color: "" }
  };
  const outgoing = { id: "outgoingWire", targetId: ids[1], sourceAnchorId: "main", targetAnchorId: "main" };
  const incoming = { id: "incomingWire", targetId: ids[2], sourceAnchorId: "main", targetAnchorId: "main" };
  let workspace = null, page = null, canvas;
  if (board === "shared") {
    await containers.shared.pages.get(ids[0]).update({ "system.links": [outgoing] });
    await containers.shared.pages.get(outside).update({ "system.links": [incoming] });
    await containers.shared.pages.get(containers.ids.layoutPage).update({ "system.cards": cards, "system.pins": pins,
      "system.pinLinks": pinLinks, "system.labels": labels });
    canvas = new JournalCanvas({ onSelectNote() {},
      onDeleteLink: (noteId, linkId) => requestWrite({ type: "deleteLink", noteId, linkId }),
      onBoardPinAction: action => requestWrite({ type: "boardPinAction", action }),
      onRemoveLabel: labelId => requestWrite({ type: "removeLabel", labelId }),
      onDeletePinsBatch: refs => requestWrite({ type: "deletePins", refs }) });
  } else {
    page = await privateStore.createFor(gm);
    const status = privateStore.inspectWorkspace(page);
    notes[ids[0]].links = [outgoing]; notes[outside].links = [incoming];
    await privateStore.save(page, { ...status.workspace, notes, layout: { cards, pins, pinLinks, labels, viewport: null } }, status.rev);
    workspace = new PrivateWorkspace({ onChange: () => workspace.refreshCanvas() });
    workspace.setPage(page); canvas = workspace.canvas;
  }
  const read = () => board === "shared"
    ? { notes: Object.fromEntries(ids.map(id => [id, notesStore.getSharedPage(id).system])), layout: notesStore.getLayout() }
    : privateStore.read(page);
  const root = document.createElement("div"); document.body.append(root); root.append(canvas.root);
  canvas.pinsEnabled = true;
  canvas.update(board === "shared" ? notesStore.getAllNotes() : workspace.notes(), read().layout);
  const controller = createUndoController({ element: root, _currentView: () => board,
    _sharedCanvas: () => canvas, _privateWorkspace: () => workspace, _noteLocked: () => false,
    _warnReadOnly: () => assert.fail("unexpected read-only canvas"),
    _warnIncompatible: () => assert.fail("unexpected incompatible canvas"),
    _warnLocked: () => assert.fail("unexpected note lock") });
  const hook = Hooks.on("journalinatorWriteApplied", message => {
    if (message.kind === "canvasHistory") controller.onHistoryState(message);
  });
  const registry = createActionRegistry([{
    id: "canvas.delete",
    defaultBindings: DEFAULT_BINDING_ACTIONS["canvas.delete"],
    run: () => controller.deleteActiveSelection()
  }]);
  const dispatcher = createActionDispatcher({
    registry, host: { element: root }, document, platform: globalThis.navigator
  });
  dispatcher.bind();
  const before = structuredClone(read());
  try {
    canvas.selection.setSelection(deletedIds, ids[0], ["stamp", "looseLabel"], ["p:freeA", "p:freeB", "p:attached"],
      [...Object.keys(pinLinks), outgoing.id, incoming.id]);
    const deleteEvent = new KeyboardEvent("keydown", {
      key: "Delete", code: "Delete", bubbles: true, cancelable: true
    });
    canvas.root.dispatchEvent(deleteEvent);
    assert.equal(deleteEvent.defaultPrevented, true, "Delete is consumed by the action dispatcher");
    await waitFor(() => board === "shared" ? deletedIds.every(id => read().notes[id].deleted) : deletedIds.every(id => !read().notes[id]));
    const deleted = read();
    for (const id of incidentIds) assert.ok(deleted.layout.pinLinks[id], "incident threads stay with the trashed notes");
    assert.ok(deleted.layout.labels.stamp, "an attached stamp stays with its note");
    assert.ok(deleted.layout.pins.attached, "an attached pin stays with its note");
    assert.equal(deleted.layout.pins.freeA, undefined); assert.equal(deleted.layout.pins.freeB, undefined);
    assert.equal(deleted.layout.pinLinks.independent, undefined);
    assert.equal(deleted.layout.labels.looseLabel, undefined);
    assert.equal(await controller.undoLatest(), true);
    const restored = read();
    for (const id of ids) {
      assert.ok(restored.notes[id], "all selected and unselected notes exist");
      assert.equal(restored.notes[id].deleted ?? null, null);
      assert.deepEqual(restored.notes[id].links, before.notes[id].links, "incoming and outgoing links restore exactly");
      assert.equal(restored.notes[id].body, before.notes[id].body, "Undo preserves text");
    }
    assert.deepEqual(restored.layout.pinLinks, before.layout.pinLinks, "one Undo restores every thread, including free-pin threads");
    assert.deepEqual(restored.layout.pins, before.layout.pins);
    assert.deepEqual(restored.layout.labels, before.layout.labels);
    assert.deepEqual(restored.layout.cards, before.layout.cards);
    assert.equal(await controller.redoLatest(), true);
    assert.equal(read().layout.pins.freeA, undefined);
    assert.equal(read().layout.pinLinks.independent, undefined);
    assert.equal(read().layout.labels.looseLabel, undefined);
    assert.equal(await controller.undoLatest(), true, "Undo/Redo round trips remain stable");
    assert.deepEqual(read().layout.pinLinks, before.layout.pinLinks);
    assert.equal(canvasWriteGroup(), null, "later actions cannot inherit the Delete gesture's group");
  } finally {
    dispatcher.dispose();
    controller.dispose();
    Hooks.off("journalinatorWriteApplied", hook);
    if (workspace) workspace.destroy();
    canvas.disconnectGeometry(); root.remove();
  }
});

test("mixed board and note Delete is one Undo step and removes only the selected frame", async () => {
  const { clearDirectHistory } = await import("../scripts/direct-history.mjs");
  clearDirectHistory({ userId: gm.id, shared: containers.shared });
  const note = await JournalEntryPage.create({
    name: "board-mixed", type: "fvtt-journalinator.note",
    system: { body: "# Mixed board", authorId: gm.id }
  }, { parent: containers.shared });
  const board = { x: 20, y: 20, width: 1200, height: 900, createdBy: gm.id };
  const card = { x: 120, y: 120, rotation: 0,
    sizing: { mode: "manual", width: 200, minHeight: 100 },
    anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } } };
  await containers.shared.pages.get(containers.ids.layoutPage).update({
    "system.subBoards.-=default": null,
    "system.subBoards.boardA": board,
    "system.cards": { [note.id]: card },
    "system.pins": { inside: { noteId: "", x: 300, y: 300, isDefault: false } },
    "system.labels": { attached: { noteId: note.id, stamp: "compass", text: "", x: 0, y: 0, size: 12, color: "" } },
    "system.pinLinks": {}
  });
  const canvas = new JournalCanvas({
    onSelectNote: () => {},
    onVisualBoard: action => requestWrite({ type: "visualBoard", ...action })
  });
  const root = document.createElement("div");
  document.body.append(root);
  root.append(canvas.root);
  canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
  const controller = createUndoController({
    element: root, _currentView: () => "shared", _sharedCanvas: () => canvas,
    _privateWorkspace: () => null, _noteLocked: () => false,
    _warnReadOnly: () => assert.fail("unexpected read-only"),
    _warnIncompatible: () => assert.fail("unexpected incompatible"),
    _warnLocked: () => assert.fail("unexpected lock")
  });
  const hook = Hooks.on("journalinatorWriteApplied", message => {
    if (message.kind === "canvasHistory") controller.onHistoryState(message);
  });
  try {
    canvas.selection.setSelection([note.id], note.id);
    canvas.visualBoards.selectedId = "boardA";
    assert.equal(await controller.deleteActiveSelection(), true);
    await waitFor(() => notesStore.getSharedPage(note.id).system.deleted
      && !notesStore.getLayout().subBoards?.boardA);
    const deleted = notesStore.getLayout();
    assert.ok(deleted.cards[note.id] === undefined, "selected note card is removed");
    assert.ok(deleted.labels.attached, "attached stamps stay stored with the soft-deleted note");
    assert.ok(deleted.pins.inside, "unselected pin inside the board frame is preserved");
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const { directHistoryState } = await import("../scripts/direct-history.mjs");
      if (directHistoryState({ userId: gm.id, shared: containers.shared }).canUndo) break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(await controller.undoLatest(), true,
      JSON.stringify(env.notifications.slice(-5)));
    const restored = notesStore.getLayout();
    assert.deepEqual(restored.subBoards.boardA, board, "Undo restores exact board geometry");
    assert.equal(notesStore.getSharedPage(note.id).system.deleted ?? null, null);
    assert.deepEqual(restored.cards[note.id].x, card.x);
    assert.ok(restored.labels.attached, "attached stamp returns with the note");
  } finally {
    Hooks.off("journalinatorWriteApplied", hook);
    canvas.disconnectGeometry();
    root.remove();
  }
});

test("history grouping is synchronous and restores its context after failure", () => {
  assert.equal(canvasWriteGroup(), null);
  let outer;
  assert.throws(() => withCanvasHistoryGroup(() => {
    outer = canvasWriteGroup(); assert.equal(typeof outer, "string");
    withCanvasHistoryGroup(() => assert.equal(canvasWriteGroup(), outer));
    throw new Error("gesture failed");
  }), /gesture failed/);
  assert.equal(canvasWriteGroup(), null);
  withCanvasHistoryGroup(() => assert.notEqual(canvasWriteGroup(), outer));
  assert.equal(canvasWriteGroup(), null);
});
