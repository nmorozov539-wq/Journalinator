import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost/" });
globalThis.document = dom.window.document;
globalThis.window = dom.window;
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.Node = dom.window.Node;
globalThis.HTMLElement = dom.window.HTMLElement;
const gm = makeUser("RepointGM000001", { isGM: true });
const player = makeUser("RepointPlayer01", { name: "Player" });
const env = installFoundry({ user: gm, users: [gm, player] });
const containers = await makeContainers(env);
foundry.applications = { api: { DialogV2: {} } };
const { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT } =
  await import("../scripts/store/write-mode.mjs");
const { reconcileDirectPermissions } = await import("../scripts/store/direct-permissions.mjs");
await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
assert.equal((await reconcileDirectPermissions()).ok, true);
const { privateStore } = await import("../scripts/store/private-store.mjs");
const privatePage = await privateStore.createFor(player);
game.user = player;
gm.active = false;
const socket = await import("../scripts/socket.mjs");
const { buildClipboardTransfer } = await import("../scripts/private-transfer.mjs");
const { privateSourceExpectation, sharedSourceExpectation } =
  await import("../scripts/clipboard-model.mjs");
const { clipboardService } = await import("../scripts/clipboard-service.mjs");
const { createClipboardController } = await import("../scripts/app/journal-app/clipboard.mjs");
const privateNotes = await import("../scripts/app/private-workspace/notes.mjs");
const layout = containers.shared.pages.get(containers.ids.layoutPage);
layout.system.subBoards = { default: { x: 0, y: 0, width: 1200, height: 900,
  name: "Test board" } };
const sourceReply = await socket.requestEditReply({ type: "createNote", body: "repoint source",
  layout: "plain", skin: { paper: "amber", font: "default", torn: false,
    backgroundImage: null, tiltSeed: 0 }, x: 100, y: 100 });
assert.equal(sourceReply.type, "noteCreated", sourceReply.reason);
const sourceId = sourceReply.noteId;

function copyState() {
  const transfer = buildClipboardTransfer({ kind: "shared", pages: containers.shared.pages,
    layout: layout.system }, { noteIds: [sourceId], freePinIds: [], fromUserId: player.id });
  return clipboardService.setCopy({ transfer, origin: "shared", source: {
    kind: "shared", worldId: game.world.id, userId: player.id,
    noteIds: [sourceId], freePinIds: []
  } });
}

function canvasAt(position) {
  const root = document.createElement("main");
  document.body.append(root);
  return { root, viewport: { toWorld: (x, y) => ({ x, y }) },
    newCardPosition: () => ({ ...position }),
    selection: { setSelection() {} } };
}

test("GM-less shared paste releases a confirmed pre-write refusal for a new point", async () => {
  const point = { x: 4000, y: 4000 };
  const canvas = canvasAt(point);
  const host = { _currentView: () => "shared", _sharedCanvas: () => canvas,
    _sharedWritable: () => true, render: async () => {} };
  const controller = createClipboardController(host, { document });
  try {
    const state = copyState();
    const first = await controller.pasteState(state, host, canvas);
    assert.equal(first.ok, false);
    assert.equal(clipboardService.current.pendingPaste, null);
    point.x = 480; point.y = 420;
    const second = await controller.pasteState(clipboardService.current, host, canvas);
    assert.equal(second.ok, true);
    assert.equal(layout.system.cards[second.noteIds[0]].x, 480);
    assert.equal(clipboardService.current.pendingPaste, null);
  } finally { controller.dispose(); clipboardService.clear(); }
});

test("private paste releases a confirmed pre-write refusal for a new point", async () => {
  const point = { x: 4000, y: 4000 };
  const canvas = canvasAt(point);
  const workspace = {
    page: privatePage, canvas, onChange() {}, onSelectionChange() {},
    getSelectedNoteIds() { return []; },
    async persistWorkspace(mutator) {
      const inspected = privateStore.inspectWorkspace(privatePage);
      const data = structuredClone(inspected.workspace);
      if (mutator(data) === false) return { ok: false, reason: "rejected" };
      const saved = await privateStore.save(privatePage, data, inspected.rev);
      return { ok: true, workspace: saved.workspace, rev: saved.rev };
    },
    importClipboardTransfer(...args) {
      return privateNotes.importClipboardTransfer(this, ...args);
    }
  };
  const host = { _currentView: () => "private", _privateWorkspace: () => workspace };
  const controller = createClipboardController(host, { document });
  try {
    const state = copyState();
    const first = await controller.pasteState(state, host, canvas);
    assert.equal(first.ok, false);
    assert.equal(clipboardService.current.pendingPaste, null);
    point.x = 500; point.y = 440;
    const second = await controller.pasteState(clipboardService.current, host, canvas);
    assert.equal(second.ok, true);
    const saved = privateStore.inspectWorkspace(privatePage).workspace;
    assert.equal(saved.notes[second.noteIds[0]].body, "repoint source");
    assert.equal(saved.layout.cards[second.noteIds[0]].x, 500);
  } finally { controller.dispose(); clipboardService.clear(); }
});

test("an uncertain shared write keeps its operation and original point", async () => {
  const point = { x: 620, y: 520 };
  const canvas = canvasAt(point);
  const host = { _currentView: () => "shared", _sharedCanvas: () => canvas,
    _sharedWritable: () => true, render: async () => {} };
  const controller = createClipboardController(host, { document });
  const originalUpdate = layout.update.bind(layout);
  let interrupted = false;
  layout.update = async changes => {
    if (!interrupted && Object.keys(changes).some(key => key.startsWith("system.cards."))) {
      interrupted = true;
      throw new Error("interrupted layout insert");
    }
    return originalUpdate(changes);
  };
  try {
    const state = copyState();
    const first = await controller.pasteState(state, host, canvas);
    assert.equal(first.ok, false);
    const pending = clipboardService.current.pendingPaste;
    assert.ok(pending?.operationId);
    assert.deepEqual(pending.placement, { x: 620, y: 520 });
    point.x = 760; point.y = 640;
    layout.update = originalUpdate;
    const repaired = await controller.pasteState(clipboardService.current, host, canvas);
    assert.equal(repaired.ok, true);
    assert.equal(layout.system.cards[repaired.noteIds[0]].x, 620);
    assert.equal(clipboardService.current.pendingPaste, null);
  } finally {
    layout.update = originalUpdate;
    controller.dispose(); clipboardService.clear();
  }
});

test("an uncertain private result retains retry identity and placement", async () => {
  const point = { x: 540, y: 510 };
  const canvas = canvasAt(point);
  let attempts = 0;
  const seen = [];
  const workspace = { page: privatePage, canvas,
    async importClipboardTransfer(_transfer, placement, offset, operationId) {
      seen.push({ placement: { ...placement }, offset: { ...offset }, operationId });
      if (++attempts === 1) return { ok: false, reason: "staleRevision" };
      if (attempts === 2) return { ok: false, reason: "invalid-destination", noWrite: true };
      return { ok: true, noteIds: [], freePinRefs: [] };
    } };
  const host = { _currentView: () => "private", _privateWorkspace: () => workspace };
  const controller = createClipboardController(host, { document });
  try {
    const state = copyState();
    const first = await controller.pasteState(state, host, canvas);
    assert.equal(first.ok, false);
    assert.ok(clipboardService.current.pendingPaste);
    point.x = 710; point.y = 650;
    const second = await controller.pasteState(clipboardService.current, host, canvas);
    assert.equal(second.ok, false);
    assert.equal(clipboardService.current.pendingPaste.uncertain, true);
    const third = await controller.pasteState(clipboardService.current, host, canvas);
    assert.equal(third.ok, true);
    assert.deepEqual(seen[1], seen[0]);
    assert.deepEqual(seen[2], seen[0]);
  } finally { controller.dispose(); clipboardService.clear(); }
});

test("a partial Cut keeps its retry identity across board refusal and reload", async () => {
  const point = { x: 680, y: 560 };
  const canvas = canvasAt(point);
  const host = { _currentView: () => "shared", _sharedCanvas: () => canvas,
    _sharedWritable: () => true, render: async () => {} };
  const originalBoards = structuredClone(layout.system.subBoards);
  const originalUpdate = layout.update.bind(layout);
  const inspected = privateStore.inspectWorkspace(privatePage);
  const made = privateStore.makeNote({ body: "private Cut retry source",
    noteId: "PrivateCutRetry01", x: 220, y: 180,
    cards: inspected.workspace.layout.cards,
    subBoards: inspected.workspace.layout.subBoards });
  inspected.workspace.notes[made.note.id] = made.note;
  inspected.workspace.layout.cards[made.note.id] = made.card;
  await privateStore.save(privatePage, inspected.workspace, inspected.rev);
  const privateData = privateStore.read(privatePage);
  const transfer = buildClipboardTransfer({ kind: "private", workspace: privateData },
    { noteIds: [made.note.id], freePinIds: [], fromUserId: player.id });
  const expectation = privateSourceExpectation(privateData, [made.note.id], []);
  const state = clipboardService.setCut({ transfer, expectation, origin: "private", source: {
    kind: "private", pageId: privatePage.id, worldId: game.world.id,
    userId: player.id, noteIds: [made.note.id], freePinIds: []
  } });
  const firstController = createClipboardController(host, { document });
  let interrupted = false;
  layout.update = async changes => {
    if (!interrupted && Object.keys(changes).some(key => key.startsWith("system.cards."))) {
      interrupted = true;
      throw new Error("interrupted Cut destination");
    }
    return originalUpdate(changes);
  };
  let restoredController = null;
  try {
    const first = await firstController.pasteState(state, host, canvas);
    assert.equal(first.ok, false);
    const pending = clipboardService.current.pendingPaste;
    assert.ok(pending?.uncertain);
    const operationId = pending.operationId;
    point.x = 760; point.y = 620;
    layout.update = originalUpdate;
    layout.system.subBoards = {};
    const restoredModule = await import(`../scripts/clipboard-service.mjs?cut-reload-${Date.now()}`);
    const restoredService = restoredModule.clipboardService;
    restoredController = createClipboardController(host, { document, service: restoredService });
    assert.equal(restoredService.current.pendingPaste.operationId, operationId);
    const refused = await restoredController.pasteState(restoredService.current, host, canvas);
    assert.equal(refused.ok, false);
    assert.equal(restoredService.current.pendingPaste.operationId, operationId);
    assert.equal(restoredService.current.pendingPaste.uncertain, true);
    assert.ok(privateStore.inspectWorkspace(privatePage).workspace.notes[made.note.id]);
    layout.system.subBoards = originalBoards;
    const repaired = await restoredController.pasteState(restoredService.current, host, canvas);
    assert.equal(repaired.ok, true);
    assert.equal(repaired.noteIds.length, 1);
    assert.equal(containers.shared.pages.filter(page =>
      page.flags?.[MODULE_ID]?.clipboardOperation?.operationId === operationId).length, 1);
    assert.equal(layout.system.cards[repaired.noteIds[0]].x, 680);
    assert.equal(layout.flags[MODULE_ID].clipboardReceipts[`${player.id}_${operationId}`].verified, true);
    assert.equal(privateStore.inspectWorkspace(privatePage).workspace.notes[made.note.id], undefined,
      "Cut cleanup runs only after the repaired destination is verified");
    restoredService.clear();
  } finally {
    layout.update = originalUpdate;
    layout.system.subBoards = originalBoards;
    restoredController?.dispose();
    firstController.dispose();
    clipboardService.clear();
  }
});
