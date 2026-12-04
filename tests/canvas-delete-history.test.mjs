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
foundry.applications = { api: { DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null } } };
const { requestWrite } = await import("../scripts/socket.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { default: PrivateWorkspace } = await import("../scripts/app/private-workspace.mjs");
const { createUndoController } = await import("../scripts/app/journal-app/undo.mjs");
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
      note = privateStore.makeNote({ body: `# Batch ${i}`, cards: {}, notes: {}, x: 0, y: 0 }).note;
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
  controller.bindGlobalKeydown();
  const before = structuredClone(read());
  try {
    canvas.selection.setSelection(deletedIds, ids[0], ["stamp", "looseLabel"], ["p:freeA", "p:freeB", "p:attached"],
      [...Object.keys(pinLinks), outgoing.id, incoming.id]);
    canvas.root.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }));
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
    controller.disposeKeydown(); Hooks.off("journalinatorWriteApplied", hook);
    if (workspace) workspace.destroy();
    canvas.disconnectGeometry(); root.remove();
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
