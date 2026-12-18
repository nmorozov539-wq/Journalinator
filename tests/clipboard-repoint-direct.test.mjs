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
