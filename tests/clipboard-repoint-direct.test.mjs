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
const { createTransferController } = await import("../scripts/app/journal-app/transfers.mjs");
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

test("reload during a partial paste marks uncertainty before any reply", async () => {
  const point = { x: 660, y: 540 };
  const canvas = canvasAt(point);
  const host = { _currentView: () => "shared", _sharedCanvas: () => canvas,
    _sharedWritable: () => true, render: async () => {} };
  const originalBoards = structuredClone(layout.system.subBoards);
  const originalUpdate = layout.update.bind(layout);
  const inspected = privateStore.inspectWorkspace(privatePage);
  const made = privateStore.makeNote({ body: "in-flight Cut source",
    noteId: `InFlight${foundry.utils.randomID()}`, x: 220, y: 180,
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
  let release;
  let reached;
  const stopped = new Promise(resolve => { reached = resolve; });
  const barrier = new Promise(resolve => { release = resolve; });
  layout.update = async changes => {
    if (Object.keys(changes).some(key => key.startsWith("system.cards."))) {
      reached();
      await barrier;
      throw new Error("lost layout reply after page persisted");
    }
    return originalUpdate(changes);
  };
  const firstController = createClipboardController(host, { document });
  let restoredController;
  try {
    const firstAttempt = firstController.pasteState(state, host, canvas);
    await stopped;
    const pending = clipboardService.current.pendingPaste;
    assert.equal(pending.inFlight, true);
    assert.equal(pending.uncertain, undefined);
    assert.equal(containers.shared.pages.filter(page =>
      page.flags?.[MODULE_ID]?.clipboardOperation?.operationId === pending.operationId).length, 1);
    // The reloaded client has no live writer from the old tab; model its abandoned layout claim
    // expiring so the recovered session can validate and repair the persisted partial paste.
    const abandonedClaims = Object.keys(
      layout.flags?.[MODULE_ID]?.boardGeometryReservations ?? {}
    );
    if (abandonedClaims.length) {
      await originalUpdate(Object.fromEntries(abandonedClaims.map(claimKey => [
        `flags.${MODULE_ID}.boardGeometryReservations.-=${claimKey}`, null
      ])));
    }
    const restoredModule = await import(`../scripts/clipboard-service.mjs?inflight-${Date.now()}`);
    const restoredService = restoredModule.clipboardService;
    assert.equal(restoredService.current.pendingPaste.operationId, pending.operationId);
    assert.equal(restoredService.current.pendingPaste.uncertain, true);
    point.x = 800; point.y = 650;
    layout.update = originalUpdate;
    layout.system.subBoards = {};
    restoredController = createClipboardController(host, { document, service: restoredService });
    const refusal = await restoredController.pasteState(restoredService.current, host, canvas);
    assert.equal(refusal.ok, false);
    assert.equal(restoredService.current.pendingPaste.operationId, pending.operationId);
    assert.ok(privateStore.inspectWorkspace(privatePage).workspace.notes[made.note.id]);
    layout.system.subBoards = originalBoards;
    const repaired = await restoredController.pasteState(restoredService.current, host, canvas);
    assert.equal(repaired.ok, true);
    assert.equal(repaired.noteIds.length, 1);
    assert.equal(layout.system.cards[repaired.noteIds[0]].x, 660);
    assert.equal(containers.shared.pages.filter(page =>
      page.flags?.[MODULE_ID]?.clipboardOperation?.operationId === pending.operationId).length, 1);
    assert.equal(privateStore.inspectWorkspace(privatePage).workspace.notes[made.note.id], undefined);
    release();
    await firstAttempt;
    restoredService.clear();
  } finally {
    release();
    layout.update = originalUpdate;
    layout.system.subBoards = originalBoards;
    restoredController?.dispose();
    firstController.dispose();
    clipboardService.clear();
  }
});

test("GM-less Send callback copies a shared note to the player's private board once", async () => {
  const root = document.createElement("div");
  root.innerHTML = `<button class="journalinator-shared-send">Send</button>
    <div class="jn-transfer-popover journalinator-transfer-send" hidden></div>`;
  document.body.append(root);
  const sharedCanvas = { getSelectedNoteIds: () => [sourceId] };
  const host = { element: root, _currentView: () => "shared", _sharedCanvas: () => sharedCanvas,
    _privateWorkspace: () => ({ page: privatePage }), _noteLocked: () => false };
  const controller = createTransferController(host);
  const beforeIds = new Set(Object.keys(privateStore.read(privatePage).notes));
  const before = beforeIds.size;
  try {
    controller.openSendPanel(root, root.querySelector(".journalinator-shared-send"), null, "shared");
    const panel = root.querySelector(".journalinator-transfer-send");
    assert.equal(panel.hidden, false);
    assert.equal(panel.querySelector(".jn-transfer-recipient").value, "__self__");
    assert.equal(panel.querySelector(".jn-transfer-confirm").disabled, false);
    panel.querySelector(".jn-transfer-confirm").click();
    for (let attempt = 0; attempt < 20 && Object.keys(privateStore.read(privatePage).notes).length === before; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const after = privateStore.read(privatePage);
    assert.equal(Object.keys(after.notes).length, before + 1);
    const copied = Object.values(after.notes).find(note =>
      !beforeIds.has(note.id) && note.body === "repoint source");
    assert.ok(copied);
    assert.ok(after.layout.cards[copied.id].boardId);
    assert.equal(containers.shared.pages.get(sourceId).system.body, "repoint source");
    const operationId = Object.entries(after.clipboardReceipts ?? {})
      .find(([, receipt]) => receipt.kind === "import" && receipt.noteIds.includes(copied.id))?.[0];
    assert.ok(operationId);
    const repeated = await socket.requestEditReply({ type: "sendSharedToPrivate",
      operationId, toUserId: player.id, noteIds: [sourceId] });
    assert.equal(repeated.type, "privateTransferApplied");
    assert.equal(Object.keys(privateStore.read(privatePage).notes).length, before + 1);
    const changed = privateStore.inspectWorkspace(privatePage);
    changed.workspace.notes[copied.id].body = "edited destination";
    await privateStore.save(privatePage, changed.workspace, changed.rev);
    const refused = await socket.requestEditReply({ type: "sendSharedToPrivate",
      operationId, toUserId: player.id, noteIds: [sourceId] });
    assert.equal(refused.type, "timeout");
    assert.equal(Object.keys(privateStore.read(privatePage).notes).length, before + 1);
  } finally {
    controller.closePanels(root);
    root.remove();
  }
});

test("shared-to-own-private Send retries a reversed selection without a second import", async () => {
  const peer = await socket.requestEditReply({ type: "createNote", body: "send order peer",
    layout: "plain", skin: { paper: "amber", font: "default", torn: false,
      backgroundImage: null, tiltSeed: 0 }, x: 360, y: 180 });
  assert.equal(peer.type, "noteCreated");
  const root = document.createElement("div");
  root.innerHTML = `<button class="journalinator-shared-send">Send</button>
    <div class="jn-transfer-popover journalinator-transfer-send" hidden></div>`;
  document.body.append(root);
  let selected = [sourceId, peer.noteId];
  const host = { element: root, _currentView: () => "shared",
    _sharedCanvas: () => ({ getSelectedNoteIds: () => selected }),
    _privateWorkspace: () => ({ page: privatePage }), _noteLocked: () => false };
  const controller = createTransferController(host);
  const before = Object.keys(privateStore.read(privatePage).notes).length;
  const send = async () => {
    controller.openSendPanel(root, root.querySelector(".journalinator-shared-send"), null, "shared");
    root.querySelector(".jn-transfer-confirm").click();
    await new Promise(resolve => setTimeout(resolve, 30));
  };
  try {
    // The first import lands; the callback's acknowledgement can be lost before the UI sees it.
    await send();
    assert.equal(Object.keys(privateStore.read(privatePage).notes).length, before + 2);
    const first = privateStore.read(privatePage);
    const operationId = Object.entries(first.clipboardReceipts ?? {})
      .find(([, receipt]) => receipt.kind === "import" && receipt.noteIds.length === 2
        && receipt.noteIds.some(id => first.notes[id]?.body === "send order peer"))?.[0];
    assert.ok(operationId);
    const intentKey = `journalinator.offer.v1:${game.world.id}:${player.id}:shared:${player.id}:`
      + [sourceId, peer.noteId].sort().join(",");
    sessionStorage.setItem(intentKey, JSON.stringify({ operationId }));
    selected = [peer.noteId, sourceId];
    await send();
    assert.equal(Object.keys(privateStore.read(privatePage).notes).length, before + 2);
    const changed = await socket.requestEditReply({ type: "sendSharedToPrivate", operationId,
      toUserId: player.id, noteIds: [sourceId] });
    assert.equal(changed.type, "timeout", "a different selection cannot reuse the same receipt");
    assert.equal(Object.keys(privateStore.read(privatePage).notes).length, before + 2);
  } finally { controller.closePanels(root); root.remove(); }
});

test("GM-less Send explains a missing private destination even when another user exists", () => {
  const root = document.createElement("div");
  root.innerHTML = `<div class="jn-note-controls"><button data-action="send"></button></div>
    <button class="journalinator-shared-send">Send</button>
    <div class="jn-transfer-popover journalinator-transfer-send" hidden></div>`;
  document.body.append(root);
  const originalFind = privateStore.findActive;
  privateStore.findActive = () => null;
  let selected = [sourceId];
  const host = { element: root, _currentView: () => "shared",
    _sharedCanvas: () => ({ getSelectedNoteIds: () => selected }),
    _privateWorkspace: () => null, _noteLocked: () => false };
  const controller = createTransferController(host);
  try {
    controller.syncSelectionControls();
    const send = root.querySelector('[data-action="send"]');
    assert.equal(send.disabled, false, "single-note chat stays available");
    controller.openSendPanel(root, root.querySelector(".journalinator-shared-send"), null, "shared");
    const panel = root.querySelector(".journalinator-transfer-send");
    assert.equal(panel.hidden, false);
    assert.equal(panel.querySelector(".jn-transfer-confirm").disabled, true);
    assert.equal(panel.querySelector(".jn-transfer-recipient").disabled, true);
    assert.ok(panel.querySelector(".jn-transfer-destination-hint").textContent.includes("private"));
    assert.ok(panel.querySelector(".jn-transfer-chat"));
    controller.closePanels(root);
    selected = [sourceId, Object.keys(layout.system.cards).find(id => id !== sourceId)];
    controller.syncSelectionControls();
    assert.equal(send.disabled, true);
    assert.ok(send.getAttribute("aria-label").includes("private"));
    controller.openSendPanel(root, root.querySelector(".journalinator-shared-send"), null, "shared");
    assert.equal(panel.querySelector(".jn-transfer-confirm").disabled, true);
    assert.equal(panel.querySelector(".jn-transfer-chat"), null);
  } finally {
    privateStore.findActive = originalFind;
    controller.closePanels(root);
    root.remove();
  }
});

test("GM-less Send callback publishes a private note to a shared board", async () => {
  const inspected = privateStore.inspectWorkspace(privatePage);
  const made = privateStore.makeNote({ body: "private callback publication",
    noteId: `Publish${foundry.utils.randomID()}`, x: 220, y: 180,
    cards: inspected.workspace.layout.cards,
    subBoards: inspected.workspace.layout.subBoards });
  inspected.workspace.notes[made.note.id] = made.note;
  inspected.workspace.layout.cards[made.note.id] = made.card;
  await privateStore.save(privatePage, inspected.workspace, inspected.rev);
  const root = document.createElement("div");
  root.innerHTML = `<button class="journalinator-private-send">Send</button>
    <div class="jn-transfer-popover journalinator-transfer-send" hidden></div>`;
  document.body.append(root);
  const privateCanvas = { getSelectedNoteIds: () => [made.note.id] };
  const workspace = { page: privatePage, workspace: privateStore.read(privatePage),
    canvas: privateCanvas, getSelectedNoteIds: () => [made.note.id] };
  const host = { element: root, _currentView: () => "private",
    _privateWorkspace: () => workspace, _sharedWritable: () => true };
  const controller = createTransferController(host);
  const before = containers.shared.pages.filter(page =>
    page.system?.body === "private callback publication").length;
  try {
    controller.openSendPanel(root, root.querySelector(".journalinator-private-send"), null, "private");
    const panel = root.querySelector(".journalinator-transfer-send");
    assert.equal(panel.hidden, false);
    assert.equal(panel.querySelector(".jn-transfer-recipient").value, "__main__");
    panel.querySelector(".jn-transfer-confirm").click();
    for (let attempt = 0; attempt < 30 && containers.shared.pages.filter(page =>
      page.system?.body === "private callback publication").length === before; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const published = containers.shared.pages.filter(page =>
      page.system?.body === "private callback publication");
    assert.equal(published.length, before + 1);
    assert.ok(layout.system.cards[published.at(-1).id]?.boardId);
    assert.ok(privateStore.read(privatePage).notes[made.note.id]);
  } finally {
    controller.closePanels(root);
    root.remove();
  }
});

test("private Send disables publication when the shared destination is unavailable", () => {
  const root = document.createElement("div");
  root.innerHTML = `<div class="jn-note-controls"><button data-action="send"></button></div>
    <button class="journalinator-private-send">Send</button>
    <div class="jn-transfer-popover journalinator-transfer-send" hidden></div>`;
  document.body.append(root);
  const workspace = { page: privatePage, workspace: privateStore.read(privatePage),
    canvas: {}, getSelectedNoteIds: () => [Object.keys(privateStore.read(privatePage).notes)[0]] };
  const host = { element: root, _currentView: () => "private",
    _privateWorkspace: () => workspace, _sharedCanvas: () => null,
    _sharedWritable: () => false };
  const controller = createTransferController(host);
  try {
    controller.syncSelectionControls();
    assert.equal(root.querySelector('[data-action="send"]').disabled, true);
    controller.openSendPanel(root, root.querySelector(".journalinator-private-send"), null, "private");
    const panel = root.querySelector(".journalinator-transfer-send");
    assert.equal(panel.querySelector(".jn-transfer-confirm").disabled, true);
    assert.ok(panel.querySelector(".jn-transfer-destination-hint"));
  } finally { controller.closePanels(root); root.remove(); }
});

test("GM-less paste callback persists a mixed group with relative positions and remapped links", async () => {
  const secondReply = await socket.requestEditReply({ type: "createNote", body: "group peer",
    layout: "plain", skin: { paper: "amber", font: "default", torn: false,
      backgroundImage: null, tiltSeed: 0 }, x: 340, y: 120 });
  assert.equal(secondReply.type, "noteCreated");
  const secondId = secondReply.noteId;
  const sourceCard = layout.system.cards[sourceId];
  const peerCard = layout.system.cards[secondId];
  const pinId = `GroupPin${foundry.utils.randomID()}`;
  const attachedId = `GroupAttached${foundry.utils.randomID()}`;
  const labelId = `GroupLabel${foundry.utils.randomID()}`;
  const linkId = `GroupLink${foundry.utils.randomID()}`;
  await layout.update({
    [`system.pins.${pinId}`]: { noteId: "", x: 210, y: 270, boardId: "default", isDefault: false },
    [`system.pins.${attachedId}`]: { noteId: sourceId, x: 0.25, y: 0.5, isDefault: false },
    [`system.labels.${labelId}`]: { noteId: sourceId, text: "Group label", x: 0, y: 0,
      size: 12, color: "", stamp: "", corner: "bottom-right" },
    [`system.pinLinks.${linkId}`]: { source: `n:${sourceId}:main`, target: `p:${pinId}`,
      color: "#123456" }
  });
  const sourceLink = { id: `GroupNoteLink${foundry.utils.randomID()}`,
    targetId: secondId, sourceAnchorId: "main", targetAnchorId: "main" };
  await containers.shared.pages.get(sourceId).update({ "system.links": [sourceLink] });
  const transfer = buildClipboardTransfer({ kind: "shared", pages: containers.shared.pages,
    layout: layout.system }, { noteIds: [sourceId, secondId], freePinIds: [pinId],
    fromUserId: player.id });
  const state = clipboardService.setCopy({ transfer, origin: "shared", source: {
    kind: "shared", worldId: game.world.id, userId: player.id,
    noteIds: [sourceId, secondId], freePinIds: [pinId]
  } });
  const canvas = canvasAt({ x: 580, y: 390 });
  const host = { _currentView: () => "shared", _sharedCanvas: () => canvas,
    _sharedWritable: () => true, render: async () => {} };
  const controller = createClipboardController(host, { document });
  try {
    const result = await controller.pasteState(state, host, canvas);
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.noteIds.length, 2);
    assert.equal(result.freePinRefs.length, 1);
    const copiedSource = result.noteIds.find(id => containers.shared.pages.get(id).system.body === "repoint source");
    const copiedPeer = result.noteIds.find(id => containers.shared.pages.get(id).system.body === "group peer");
    assert.ok(copiedSource && copiedPeer);
    assert.equal(layout.system.cards[copiedSource].boardId, "default");
    assert.equal(layout.system.cards[copiedPeer].boardId, "default");
    assert.equal(layout.system.cards[copiedPeer].x - layout.system.cards[copiedSource].x,
      peerCard.x - sourceCard.x);
    assert.equal(layout.system.cards[copiedPeer].y - layout.system.cards[copiedSource].y,
      peerCard.y - sourceCard.y);
    const copiedPinId = result.freePinRefs[0].slice(2);
    assert.equal(layout.system.pins[copiedPinId].boardId, "default");
    assert.equal(layout.system.pins[copiedPinId].x - layout.system.cards[copiedSource].x,
      210 - sourceCard.x);
    assert.ok(Object.values(layout.system.labels).some(label =>
      label.noteId === copiedSource && label.text === "Group label"));
    assert.ok(Object.values(layout.system.pins).some(pin => pin.noteId === copiedSource));
    assert.ok(layout.system.pinLinks[linkId], "the source link remains");
    assert.ok(Object.values(layout.system.pinLinks).some(link =>
      link.source === `n:${copiedSource}:main` && link.target === `p:${copiedPinId}`));
    assert.equal(containers.shared.pages.get(copiedSource).system.links[0].targetId, copiedPeer);
    assert.equal(layout.system.pins[pinId].x, 210);
  } finally { controller.dispose(); clipboardService.clear(); }
});

test("private copy and repeated paste callbacks retain the grouped graph and stacking offsets", async () => {
  const inspected = privateStore.inspectWorkspace(privatePage);
  inspected.workspace.layout.subBoards.default = { ...inspected.workspace.layout.subBoards.default,
    width: 2400, height: 1800 };
  const left = privateStore.makeNote({ body: "private group left",
    noteId: `PrivateLeft${foundry.utils.randomID()}`, x: 180, y: 170,
    cards: inspected.workspace.layout.cards, subBoards: inspected.workspace.layout.subBoards });
  const right = privateStore.makeNote({ body: "private group right",
    noteId: `PrivateRight${foundry.utils.randomID()}`, x: 400, y: 170,
    cards: inspected.workspace.layout.cards, subBoards: inspected.workspace.layout.subBoards });
  inspected.workspace.notes[left.note.id] = left.note;
  inspected.workspace.notes[right.note.id] = right.note;
  inspected.workspace.layout.cards[left.note.id] = left.card;
  inspected.workspace.layout.cards[right.note.id] = right.card;
  const freeId = `Free${foundry.utils.randomID()}`;
  const minorId = `Minor${foundry.utils.randomID()}`;
  const labelId = `Label${foundry.utils.randomID()}`;
  const pinLinkId = `PinLink${foundry.utils.randomID()}`;
  inspected.workspace.layout.pins[freeId] = { noteId: "", x: 300, y: 300,
    boardId: left.card.boardId, isDefault: false };
  inspected.workspace.layout.pins[minorId] = { noteId: left.note.id,
    x: 0.3, y: 0.5, isDefault: false };
  inspected.workspace.layout.labels[labelId] = { noteId: left.note.id,
    text: "attached group label", x: 0, y: 0, size: 12, color: "", stamp: "",
    corner: "bottom-right" };
  inspected.workspace.layout.pinLinks[pinLinkId] = {
    source: `n:${left.note.id}:main`, target: `p:${freeId}`, color: "#123456" };
  left.note.links = [{ id: `NoteLink${foundry.utils.randomID()}`,
    targetId: right.note.id, sourceAnchorId: "main", targetAnchorId: "main" }];
  await privateStore.save(privatePage, inspected.workspace, inspected.rev);

  const point = { x: 1200, y: 700 };
  const canvas = canvasAt(point);
  canvas.getSelectedNoteIds = () => [left.note.id, right.note.id];
  canvas.getSelectedPinRefs = () => [`p:${freeId}`];
  canvas.getSelectedLabelIds = () => [];
  canvas.visualBoards = { selectedId: null };
  const workspace = { page: privatePage, canvas, workspace: privateStore.read(privatePage),
    onChange() {}, onSelectionChange() {}, getSelectedNoteIds: canvas.getSelectedNoteIds,
    async persistWorkspace(mutator) {
      const current = privateStore.inspectWorkspace(privatePage);
      const data = structuredClone(current.workspace);
      if (mutator(data) === false) return { ok: false, reason: "rejected" };
      const saved = await privateStore.save(privatePage, data, current.rev);
      this.workspace = saved.workspace;
      return { ok: true, workspace: saved.workspace, rev: saved.rev };
    },
    importClipboardTransfer(...args) { return privateNotes.importClipboardTransfer(this, ...args); }
  };
  const host = { element: canvas.root, _currentView: () => "private",
    _privateWorkspace: () => workspace };
  const controller = createClipboardController(host, { document });
  const data = new Map();
  const clipboardData = { setData: (key, value) => data.set(key, value),
    getData: key => data.get(key) ?? "" };
  const event = { target: canvas.root, clipboardData,
    preventDefault() {}, stopImmediatePropagation() {} };
  const originalCount = Object.keys(workspace.workspace.notes).length;
  try {
    controller.onCopy({ ...event, type: "copy" });
    assert.ok(data.get("application/x-journalinator-clipboard"));
    point.x = 4000; point.y = 4000;
    await controller.onPaste(event);
    assert.equal(Object.keys(privateStore.read(privatePage).notes).length, originalCount);
    assert.equal(clipboardService.current.pendingPaste, null, "zero-write refusal can repoint");
    point.x = 1200; point.y = 700;
    await controller.onPaste(event);
    const first = privateStore.read(privatePage);
    // The workspace mirror updates during the save; use the receipt to identify each import.
    const firstReceipt = Object.values(first.clipboardReceipts ?? {}).find(receipt =>
      receipt.noteIds?.length === 2 && receipt.noteIds.every(id => first.notes[id])
      && receipt.noteIds.some(id => first.notes[id].body === "private group left"));
    assert.ok(firstReceipt);
    assert.equal(firstReceipt.freePinIds.length, 1);
    const firstLeft = firstReceipt.noteIds.find(id => first.notes[id].body === "private group left");
    const firstRight = firstReceipt.noteIds.find(id => first.notes[id].body === "private group right");
    assert.notEqual(firstLeft, left.note.id);
    assert.ok(Math.abs((first.layout.cards[firstRight].x - first.layout.cards[firstLeft].x)
      - (right.card.x - left.card.x)) < 1e-8);
    assert.ok(Math.abs((first.layout.cards[firstRight].y - first.layout.cards[firstLeft].y)
      - (right.card.y - left.card.y)) < 1e-8);
    assert.equal(first.layout.cards[firstLeft].boardId, left.card.boardId);
    assert.equal(first.layout.pins[firstReceipt.freePinIds[0]].boardId, left.card.boardId);
    assert.ok(Object.values(first.layout.labels).some(label =>
      label.noteId === firstLeft && label.text === "attached group label"));
    assert.ok(Object.values(first.layout.pins).some(pin => pin.noteId === firstLeft));
    assert.equal(first.notes[firstLeft].links[0].targetId, firstRight);
    assert.ok(Object.values(first.layout.pinLinks).some(link =>
      link.source === `n:${firstLeft}:main`
      && link.target === `p:${firstReceipt.freePinIds[0]}`));
    await controller.onPaste(event);
    const second = privateStore.read(privatePage);
    const receipts = Object.values(second.clipboardReceipts ?? {}).filter(receipt =>
      receipt.noteIds?.length === 2 && receipt.noteIds.some(id =>
        second.notes[id]?.body === "private group left"));
    assert.equal(receipts.length, 2);
    const secondReceipt = receipts.find(receipt => receipt !== firstReceipt
      && receipt.noteIds.some(id => !first.notes[id]));
    assert.ok(secondReceipt);
    const secondLeft = secondReceipt.noteIds.find(id => second.notes[id].body === "private group left");
    assert.equal(second.layout.cards[secondLeft].x - first.layout.cards[firstLeft].x, 24);
    assert.equal(second.layout.cards[secondLeft].y - first.layout.cards[firstLeft].y, 24);
    assert.ok(second.notes[left.note.id] && second.layout.pins[freeId], "the source remains");
    const countAfterTwo = Object.keys(second.notes).length;
    point.x = 4000; point.y = 4000;
    await controller.onPaste(event);
    assert.equal(Object.keys(privateStore.read(privatePage).notes).length, countAfterTwo);
    assert.equal(clipboardService.current.pendingPaste, null);
    assert.ok(clipboardService.current.transfer.notes.length === 2);
    point.x = 1500; point.y = 950;
    await controller.onPaste(event);
    const repointed = privateStore.read(privatePage);
    assert.equal(Object.keys(repointed.notes).length, countAfterTwo + 2);
    assert.ok(repointed.notes[left.note.id] && repointed.layout.pins[freeId]);
  } finally { controller.dispose(); clipboardService.clear(); }
});

test("shared copy and repeated paste callbacks create fresh IDs, stack, and repoint after cork refusal", async () => {
  const point = { x: 4000, y: 4000 };
  const canvas = canvasAt(point);
  canvas.getSelectedNoteIds = () => [sourceId];
  canvas.getSelectedPinRefs = () => [];
  canvas.getSelectedLabelIds = () => [];
  canvas.visualBoards = { selectedId: null };
  const host = { element: canvas.root, _currentView: () => "shared",
    _sharedCanvas: () => canvas, _privateWorkspace: () => null,
    _sharedWritable: () => true, render: async () => {}, _noteLocked: () => false };
  const controller = createClipboardController(host, { document });
  const data = new Map();
  const clipboardData = { setData: (key, value) => data.set(key, value),
    getData: key => data.get(key) ?? "" };
  const event = { target: canvas.root, clipboardData,
    preventDefault() {}, stopImmediatePropagation() {} };
  const before = new Set(Object.keys(layout.system.cards));
  try {
    controller.onCopy({ ...event, type: "copy" });
    assert.ok(data.get("application/x-journalinator-clipboard"));
    await controller.onPaste(event);
    assert.equal(Object.keys(layout.system.cards).length, before.size);
    assert.equal(clipboardService.current.pendingPaste, null);
    point.x = 550; point.y = 420;
    await controller.onPaste(event);
    const firstId = Object.keys(layout.system.cards).find(id => !before.has(id));
    assert.ok(firstId && firstId !== sourceId);
    assert.equal(layout.system.cards[firstId].boardId, "default");
    assert.equal(layout.system.cards[firstId].x, 550);
    await controller.onPaste(event);
    const secondId = Object.keys(layout.system.cards).find(id => !before.has(id) && id !== firstId);
    assert.ok(secondId && secondId !== firstId);
    assert.equal(layout.system.cards[secondId].boardId, "default");
    assert.equal(layout.system.cards[secondId].x, 574);
    assert.equal(layout.system.cards[secondId].y, 444);
    assert.equal(containers.shared.pages.get(firstId).system.body, "repoint source");
    assert.equal(containers.shared.pages.get(secondId).system.body, "repoint source");
  } finally { controller.dispose(); clipboardService.clear(); }
});
