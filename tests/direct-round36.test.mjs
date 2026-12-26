/**
 * Round 36 direct-mode audit.
 *
 * These tests verify the Round 35 hypotheses through the production direct dispatcher,
 * app bridge, canvas UI and workspace store. Features that are intentionally limited are
 * labelled as such; current-behaviour gaps are explicitly marked for replacement when the
 * matching production fix lands. No test here edits source files.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";
import { TEST_SUB_BOARDS, makeNoteOnTestBoard } from "./board-fixtures.mjs";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const dom = new JSDOM("<!doctype html><body></body>", {
  pretendToBeVisual: true,
  url: "http://localhost/"
});
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter", "getSelection"
]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;

// Production modules are imported after a bootstrap Foundry surface exists. This mirrors
// the real load order: some app modules read DialogV2 at module evaluation.
const bootstrap = makeUser("R36Bootstrap0001", { isGM: true, name: "Bootstrap" });
installFoundry({ user: bootstrap, users: [bootstrap], worldId: "r36-bootstrap" });
globalThis.foundry.applications = {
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
globalThis.foundry.utils.cleanHTML = html => html;

const { reconcileDirectPermissions } = await import("../scripts/store/direct-permissions.mjs");
const {
  MODULE_ID } = await import("../scripts/store/write-mode.mjs");
const {
  clearDirectHistory, directHistoryState, replayDirectHistory
} = await import("../scripts/direct-history.mjs");
const { withCanvasHistoryGroup } = await import("../scripts/canvas-history.mjs");
const {
  clearEditorState, getNoteEditor, initializeAuthority
} = await import("../scripts/edit-session.mjs");
const {
  directEditBlocked, receiveDirectEditSession, resetDirectEditorForTests
} = await import("../scripts/socket/direct-editor.mjs");
const { readLinks } = await import("../scripts/board/link-store.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const {
  buildClipboardTransfer, importPrivateTransfer
} = await import("../scripts/private-transfer.mjs");
const { sharedSourceExpectation, stableHash } = await import("../scripts/clipboard-model.mjs");
const { createSharedAdapter } = await import("../scripts/appearance/adapters/shared.mjs");
const { createAppearanceApi } = await import("../scripts/appearance/api.mjs");
const { createAppearanceBridge } = await import("../scripts/app/journal-app/appearance-bridge.mjs");
const { createUndoController } = await import("../scripts/app/journal-app/undo.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const socket = await import("../scripts/socket.mjs");

const SKIN = {
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
};

let worldSequence = 0;

async function freshWorld({ peer = false } = {}) {
  worldSequence += 1;
  const tag = String(worldSequence).padStart(2, "0");
  const gm = makeUser(`R36GM${String(worldSequence).padStart(11, "0")}`, {
    isGM: true, name: "GM"
  });
  const alice = makeUser(`R36Alice${String(worldSequence).padStart(8, "0")}`, {
    name: "Alice"
  });
  const bob = makeUser(`R36Bob${String(worldSequence).padStart(10, "0")}`, {
    name: "Bob"
  });
  const peerGm = peer
    ? makeUser(`R36PeerGM${String(worldSequence).padStart(7, "0")}`, {
      isGM: true, name: "Peer GM"
    })
    : null;
  const users = [gm, alice, bob, ...(peerGm ? [peerGm] : [])];
  const env = installFoundry({
    user: gm, users, worldId: `r36-world-${worldSequence}-${tag}`
  });
  globalThis.foundry.applications = {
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
  globalThis.foundry.utils.cleanHTML = html => html;
  const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
  containers.private.ownership = { default: 0 };
  await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", true);
  const reconciled = await reconcileDirectPermissions();
  assert.equal(reconciled.ok, true, JSON.stringify(reconciled));
  initializeAuthority();
  clearEditorState();
  resetDirectEditorForTests();
  return {
    env, containers, gm, alice, bob, peerGm,
    layout: containers.shared.pages.get(containers.ids.layoutPage)
  };
}

async function createNote(world, body = "# Note", x = 40, y = 60, user = world.alice) {
  globalThis.game.user = user;
  const reply = await socket.requestEditReply({
    type: "createNote", body, layout: "plain", skin: SKIN, x, y
  });
  assert.equal(reply.type, "noteCreated", JSON.stringify(reply));
  return world.containers.shared.pages.get(reply.noteId);
}

function resetHistory(world, user = world.alice) {
  clearDirectHistory({ userId: user.id, shared: world.containers.shared });
}

function historyState(world, user = world.alice) {
  return directHistoryState({ userId: user.id, shared: world.containers.shared });
}

function replayHistory(world, direction, user = world.alice) {
  return replayDirectHistory(direction, {
    userId: user.id, shared: world.containers.shared, notify: () => {}
  });
}

test("positive: a direct single pin delete and its pin-link undo/redo without a GM", async () => {
  const world = await freshWorld();
  world.gm.active = false;
  assert.equal(game.users.activeGM, null);
  game.user = world.alice;
  const pinA = await socket.requestEditReply({
    type: "boardPinAction", action: { type: "add", x: 420, y: 440 }
  });
  const pinB = await socket.requestEditReply({
    type: "boardPinAction", action: { type: "add", x: 520, y: 440 }
  });
  assert.equal(pinA.ok, true, JSON.stringify(pinA));
  assert.equal(pinB.ok, true, JSON.stringify(pinB));
  const link = await socket.requestEditReply({
    type: "boardPinAction",
    action: { type: "connect", source: `p:${pinA.pinId}`, target: `p:${pinB.pinId}` }
  });
  assert.equal(link.ok, true, JSON.stringify(link));
  resetHistory(world);

  const beforeSockets = world.env.socketLog.length;
  const removed = await socket.requestEditReply({
    type: "boardPinAction", action: { type: "delete", ref: `p:${pinA.pinId}` }
  });
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(world.layout.system.pins[pinA.pinId], undefined);
  assert.equal(world.layout.system.pinLinks[link.linkId], undefined);
  assert.equal(historyState(world).canUndo, true);
  assert.equal(await replayHistory(world, "undo"), true);
  assert.ok(world.layout.system.pins[pinA.pinId]);
  assert.ok(world.layout.system.pinLinks[link.linkId]);
  assert.equal(await replayHistory(world, "redo"), true);
  assert.equal(world.layout.system.pins[pinA.pinId], undefined);
  assert.equal(world.layout.system.pinLinks[link.linkId], undefined);
  assert.equal(world.env.socketLog.length, beforeSockets, "the direct pin steps stay local");
});

test("positive: direct batch deletePins records one Undo/Redo step for pins, links and anchors", async () => {
  const world = await freshWorld();
  world.gm.active = false;
  game.user = world.alice;
  const note = await createNote(world, "# Batch pin delete target", 300, 320);
  const pinA = await socket.requestEditReply({
    type: "boardPinAction", action: { type: "add", x: 420, y: 460 }
  });
  const pinB = await socket.requestEditReply({
    type: "boardPinAction", action: { type: "add", x: 520, y: 460 }
  });
  const link = await socket.requestEditReply({
    type: "boardPinAction",
    action: { type: "connect", source: `p:${pinA.pinId}`, target: `p:${pinB.pinId}` }
  });
  const anchor = await socket.requestEditReply({
    type: "addCardAnchor", noteId: note.id, kind: "minor", x: 0.4, y: 0.5
  });
  assert.equal(anchor.ok, true, JSON.stringify(anchor));
  const beforePins = structuredClone({
    a: world.layout.system.pins[pinA.pinId],
    b: world.layout.system.pins[pinB.pinId],
    link: world.layout.system.pinLinks[link.linkId],
    anchor: world.layout.system.cards[note.id].anchors[anchor.anchorId]
  });
  resetHistory(world);

  const deleted = await socket.requestEditReply({
    type: "deletePins",
    refs: [`p:${pinA.pinId}`, `p:${pinB.pinId}`, `n:${note.id}:${anchor.anchorId}`]
  });
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.equal(world.layout.system.pins[pinA.pinId], undefined);
  assert.equal(world.layout.system.pins[pinB.pinId], undefined);
  assert.equal(world.layout.system.pinLinks[link.linkId], undefined);
  assert.equal(world.layout.system.cards[note.id].anchors[anchor.anchorId], undefined);

  assert.equal(historyState(world).canUndo, true);
  assert.equal(await replayHistory(world, "undo"), true);
  assert.deepEqual(world.layout.system.pins[pinA.pinId], beforePins.a);
  assert.deepEqual(world.layout.system.pins[pinB.pinId], beforePins.b);
  assert.deepEqual(world.layout.system.pinLinks[link.linkId], beforePins.link);
  assert.deepEqual(world.layout.system.cards[note.id].anchors[anchor.anchorId], beforePins.anchor);

  assert.equal(historyState(world).canRedo, true);
  assert.equal(await replayHistory(world, "redo"), true);
  assert.equal(world.layout.system.pins[pinA.pinId], undefined);
  assert.equal(world.layout.system.pins[pinB.pinId], undefined);
  assert.equal(world.layout.system.pinLinks[link.linkId], undefined);
  assert.equal(world.layout.system.cards[note.id].anchors[anchor.anchorId], undefined);
});

test("positive: grouped mixed delete records one Undo/Redo step covering notes and batched pins", async () => {
  const world = await freshWorld();
  world.gm.active = false;
  game.user = world.alice;
  const note = await createNote(world, "# Grouped delete target", 320, 340);
  const pin = await socket.requestEditReply({
    type: "boardPinAction", action: { type: "add", x: 600, y: 500 }
  });
  assert.equal(pin.ok, true, JSON.stringify(pin));
  const beforeCard = structuredClone(world.layout.system.cards[note.id]);
  const beforePin = structuredClone(world.layout.system.pins[pin.pinId]);
  resetHistory(world);

  let pinTask;
  let noteTask;
  // Mirrors JournalApp's Delete selection group: notes and pin batches start in one group.
  withCanvasHistoryGroup(() => {
    pinTask = socket.requestEditReply({
      type: "deletePins", refs: [`p:${pin.pinId}`]
    });
    noteTask = socket.requestEditReply({
      type: "deleteNotes", noteIds: [note.id], undoId: foundry.utils.randomID()
    });
  });
  const [pinResult, noteResult] = await Promise.all([pinTask, noteTask]);
  assert.equal(pinResult.ok, true, JSON.stringify(pinResult));
  assert.equal(noteResult.type, "noteDeleteApplied", JSON.stringify(noteResult));
  assert.equal(world.layout.system.pins[pin.pinId], undefined);
  assert.ok(note.system.deleted);
  assert.equal(Object.hasOwn(world.layout.system.cards, note.id), false);
  assert.equal(historyState(world).canUndo, true);

  assert.equal(await replayHistory(world, "undo"), true);
  assert.equal(note.system.deleted, null);
  assert.deepEqual(world.layout.system.cards[note.id], beforeCard);
  assert.deepEqual(world.layout.system.pins[pin.pinId], beforePin);
  assert.equal(historyState(world).canUndo, false, "the whole mixed selection is one step");
  assert.equal(historyState(world).canRedo, true);

  assert.equal(await replayHistory(world, "redo"), true);
  assert.ok(note.system.deleted);
  assert.equal(Object.hasOwn(world.layout.system.cards, note.id), false);
  assert.equal(world.layout.system.pins[pin.pinId], undefined);
});

test("positive: cross-desk shared Cut source undo/redo preserves destination, receipts, identity and current text", async () => {
  const world = await freshWorld();
  world.gm.active = false;
  game.user = world.alice;
  const source = await createNote(world, "# Cross-desk cut source", 180, 220);
  const beforeCard = structuredClone(world.layout.system.cards[source.id]);
  const expectation = sharedSourceExpectation(
    world.containers.shared.pages, world.layout.system, [source.id], []
  );
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: world.containers.shared.pages, layout: world.layout.system
  }, { noteIds: [source.id], freePinIds: [], fromUserId: world.alice.id });
  const privatePage = await privateStore.createFor(world.alice);
  const imported = importPrivateTransfer(privateStore.read(privatePage), transfer, world.alice.id);
  await privateStore.save(privatePage, imported.workspace, 0, { origin: "client" });
  const destinationOperationId = "R36PrivPaste0001";
  await privatePage.update({
    [`flags.${MODULE_ID}.clipboardReceipts.${destinationOperationId}`]: {
      userId: world.alice.id, sourceHash: stableHash(expectation),
      noteIds: imported.imported, freePinRefs: [], at: Date.now()
    }
  });
  const destinationNoteId = imported.imported[0];
  resetHistory(world);

  const removal = {
    type: "clipboardRemoveShared", operationId: "R36CutRemove0001",
    destinationOperationId, destinationPrivatePageId: privatePage.id,
    noteIds: [source.id], freePinIds: [], expectation
  };
  const removed = await socket.requestEditReply(removal);
  assert.equal(removed.type, "clipboardSourceRemoved", JSON.stringify(removed));
  assert.ok(source.system.deleted);
  assert.equal(world.layout.system.cards[source.id], undefined);
  const destinationBefore = privateStore.inspectWorkspace(privatePage).workspace.notes[destinationNoteId].body;
  assert.equal(destinationBefore, "# Cross-desk cut source");

  // Text edited after the Cut is current text: history touches only canvas keys, never the body.
  await source.update({ "system.body": "# Cross-desk cut source (current)", "system.revision": 1 });
  const receiptKey = `${world.alice.id}_R36CutRemove0001`;
  const receiptBefore = structuredClone(
    world.layout.flags[MODULE_ID]?.clipboardReceipts?.[receiptKey]
  );
  assert.equal(receiptBefore?.type, "clipboardSourceRemoved");

  assert.equal(historyState(world).canUndo, true);
  assert.equal(await replayHistory(world, "undo"), true);
  assert.equal(source.system.deleted, null);
  assert.deepEqual(world.layout.system.cards[source.id], beforeCard);
  assert.equal(source.system.body, "# Cross-desk cut source (current)");
  assert.equal(
    privateStore.inspectWorkspace(privatePage).workspace.notes[destinationNoteId].body,
    destinationBefore,
    "the Cut destination is never touched by source Undo"
  );
  assert.deepEqual(
    world.layout.flags[MODULE_ID]?.clipboardReceipts?.[receiptKey],
    receiptBefore,
    "the durable source receipt is preserved"
  );

  assert.equal(await replayHistory(world, "redo"), true);
  assert.ok(source.system.deleted);
  assert.equal(world.layout.system.cards[source.id], undefined);
  assert.equal(source.system.body, "# Cross-desk cut source (current)");
  assert.equal(
    privateStore.inspectWorkspace(privatePage).workspace.notes[destinationNoteId].body,
    destinationBefore
  );
  assert.deepEqual(
    world.layout.flags[MODULE_ID]?.clipboardReceipts?.[receiptKey],
    receiptBefore
  );
});

test("positive: direct route route/detach writes undo and redo locally without a GM", async () => {
  const world = await freshWorld();
  world.gm.active = false;
  game.user = world.alice;
  const source = await createNote(world, "# Route source", 80, 80);
  const target = await createNote(world, "# Route target", 600, 80);
  const via = await createNote(world, "# Routed note", 320, 320);
  const created = await socket.requestEditReply({
    type: "createLink", sourceId: source.id, targetId: target.id,
    sourceAnchorId: "main", targetAnchorId: "main"
  });
  assert.equal(created.type, "writeApplied", JSON.stringify(created));
  const sourcePage = world.containers.shared.pages.get(source.id);
  const linkId = readLinks(sourcePage)[0].id;
  resetHistory(world);

  const beforeSockets = world.env.socketLog.length;
  await socket.requestWrite({
    type: "routeNoteOnLink", sourceId: source.id, linkId, noteId: via.id,
    mode: "route", index: 0
  });
  assert.deepEqual(readLinks(sourcePage)[0].routeAnchors.map(entry => entry.noteId), [via.id]);
  assert.equal(historyState(world).canUndo, true);
  assert.equal(await replayHistory(world, "undo"), true);
  assert.deepEqual(readLinks(sourcePage)[0].routeAnchors, []);
  assert.equal(await replayHistory(world, "redo"), true);
  assert.deepEqual(readLinks(sourcePage)[0].routeAnchors.map(entry => entry.noteId), [via.id]);

  await socket.requestWrite({
    type: "detachRouteNote", sourceId: source.id, linkId, noteId: via.id,
    undoId: foundry.utils.randomID()
  });
  assert.deepEqual(readLinks(sourcePage)[0].routeAnchors, []);
  assert.equal(historyState(world).canUndo, true);
  assert.equal(await replayHistory(world, "undo"), true);
  assert.deepEqual(readLinks(sourcePage)[0].routeAnchors.map(entry => entry.noteId), [via.id]);
  assert.equal(await replayHistory(world, "redo"), true);
  assert.deepEqual(readLinks(sourcePage)[0].routeAnchors, []);
  assert.equal(world.env.socketLog.length, beforeSockets, "route writes stay local");
});

test("positive: direct route split and explicit split undo have conflict-safe history", async () => {
  const world = await freshWorld();
  world.gm.active = false;
  game.user = world.alice;
  const source = await createNote(world, "# Split source", 80, 80);
  const target = await createNote(world, "# Split target", 600, 80);
  const via = await createNote(world, "# Split via", 320, 320);
  const anchor = await socket.requestEditReply({
    type: "addCardAnchor", noteId: source.id, kind: "minor", x: 0.3, y: 0.5
  });
  assert.equal(anchor.ok, true, JSON.stringify(anchor));
  const created = await socket.requestEditReply({
    type: "createLink", sourceId: source.id, targetId: target.id,
    sourceAnchorId: "main", targetAnchorId: "main"
  });
  assert.equal(created.type, "writeApplied", JSON.stringify(created));
  const sourcePage = world.containers.shared.pages.get(source.id);
  const viaPage = world.containers.shared.pages.get(via.id);
  const originalLink = structuredClone(readLinks(sourcePage)[0]);
  resetHistory(world);

  await socket.requestWrite({
    type: "routeNoteOnLink", sourceId: source.id, linkId: originalLink.id,
    noteId: via.id, mode: "split", undoId: "R36RouteSplit01"
  });
  assert.equal(readLinks(sourcePage).some(link => link.id === originalLink.id), false);
  assert.deepEqual(readLinks(sourcePage).map(link => link.targetId), [via.id]);
  assert.deepEqual(readLinks(viaPage).map(link => link.targetId), [target.id]);
  assert.equal(world.layout.system.cards[source.id].anchors[anchor.anchorId], undefined);
  assert.equal(historyState(world).canUndo, true);

  assert.equal(await replayHistory(world, "undo"), true);
  assert.deepEqual(readLinks(sourcePage).map(link => link.id), [originalLink.id]);
  assert.equal(readLinks(viaPage).length, 0);
  assert.ok(world.layout.system.cards[source.id].anchors[anchor.anchorId]);
  assert.equal(await replayHistory(world, "redo"), true);
  assert.equal(readLinks(sourcePage).some(link => link.id === originalLink.id), false);
  assert.equal(world.layout.system.cards[source.id].anchors[anchor.anchorId], undefined);

  // The explicit split undo restores the original relationship and is itself reversible.
  resetHistory(world);
  await socket.requestWrite({
    type: "undoRouteSplit", undoId: "R36RouteSplit01", direction: "undo"
  });
  assert.deepEqual(readLinks(sourcePage).map(link => link.id), [originalLink.id]);
  assert.equal(readLinks(viaPage).length, 0);
  assert.equal(historyState(world).canUndo, true);
  assert.equal(await replayHistory(world, "undo"), true);
  assert.equal(readLinks(sourcePage).some(link => link.id === originalLink.id), false);
  assert.equal(await replayHistory(world, "redo"), true);
  assert.deepEqual(readLinks(sourcePage).map(link => link.id), [originalLink.id]);
  assert.equal(readLinks(viaPage).length, 0);
});

test("positive: setNoteAttachment undo/redo preserves peer fields and rejects same-key conflicts", async () => {
  const world = await freshWorld();
  world.gm.active = false;
  game.user = world.alice;
  const note = await createNote(world, "# Attachment target", 140, 160);
  const before = structuredClone(note.system.attachment);
  resetHistory(world);

  const reply = await socket.requestEditReply({
    type: "setNoteAttachment", noteIds: [note.id],
    fields: { pinStyle: "brass", minorSnapRadius: 9 }
  });
  assert.equal(reply.type, "noteAttachmentApplied", JSON.stringify(reply));
  assert.equal(note.system.attachment.pinStyle, "brass");
  assert.equal(note.system.attachment.minorSnapRadius, 9);
  assert.equal(historyState(world).canUndo, true);

  // An unrelated peer attachment field survives both directions of replay.
  await note.update({ "system.attachment.mainSnapRadius": 33 });
  assert.equal(await replayHistory(world, "undo"), true);
  assert.equal(note.system.attachment.pinStyle, before.pinStyle);
  assert.equal(note.system.attachment.minorSnapRadius, before.minorSnapRadius);
  assert.equal(note.system.attachment.mainSnapRadius, 33);
  assert.equal(await replayHistory(world, "redo"), true);
  assert.equal(note.system.attachment.pinStyle, "brass");
  assert.equal(note.system.attachment.minorSnapRadius, 9);
  assert.equal(note.system.attachment.mainSnapRadius, 33);

  // A same-key peer edit refuses the whole undo and keeps the peer value.
  await note.update({ "system.attachment.pinStyle": "copper" });
  assert.equal(await replayHistory(world, "undo"), false);
  assert.equal(note.system.attachment.pinStyle, "copper");
  assert.equal(note.system.attachment.minorSnapRadius, 9, "refused step changes nothing");
  assert.equal(historyState(world).canUndo, true, "refused step stays available");

  // A partial attachment batch records no phantom undo step.
  resetHistory(world);
  const original = note.update.bind(note);
  let writes = 0;
  note.update = async changes => {
    if (Object.keys(changes).some(key => key.startsWith("system.attachment."))) {
      writes += 1;
      if (writes === 2) throw new Error("injected attachment failure");
    }
    return original(changes);
  };
  let partial;
  try {
    partial = await socket.requestEditReply({
      type: "setNoteAttachment", noteIds: [note.id],
      fields: { pinStyle: "brass", minorSnapRadius: 11 }
    });
  } finally {
    note.update = original;
  }
  assert.equal(partial.type, "noteAttachmentPartial", JSON.stringify(partial));
  assert.equal(partial.partial, true);
  assert.equal(historyState(world).canUndo, false);
  assert.equal(await replayHistory(world, "undo"), false);
});

test("deletePins history preserves unrelated peer edits and refuses same-key stale replay", async () => {
  const world = await freshWorld();
  world.gm.active = false;
  game.user = world.alice;
  const note = await createNote(world, "# Conflict pin target", 300, 320);
  const pinA = await socket.requestEditReply({
    type: "boardPinAction", action: { type: "add", x: 420, y: 460 }
  });
  const pinB = await socket.requestEditReply({
    type: "boardPinAction", action: { type: "add", x: 520, y: 460 }
  });
  const link = await socket.requestEditReply({
    type: "boardPinAction",
    action: { type: "connect", source: `p:${pinA.pinId}`, target: `p:${pinB.pinId}` }
  });
  const anchor = await socket.requestEditReply({
    type: "addCardAnchor", noteId: note.id, kind: "minor", x: 0.4, y: 0.5
  });
  const beforeAnchor = structuredClone(world.layout.system.cards[note.id].anchors[anchor.anchorId]);
  const beforePinA = structuredClone(world.layout.system.pins[pinA.pinId]);
  resetHistory(world);
  assert.equal((await socket.requestEditReply({
    type: "deletePins",
    refs: [`p:${pinA.pinId}`, `p:${pinB.pinId}`, `n:${note.id}:${anchor.anchorId}`]
  })).ok, true);

  // Unrelated peer edits on the same layout survive undo and redo.
  const peerPin = {
    boardId: "test", createdBy: world.bob.id, noteId: "", x: 900, y: 900,
    isDefault: false, appearance: null
  };
  await world.layout.update({
    "system.pins.PeerExtra000001": peerPin,
    [`system.cards.${note.id}.rotation`]: 0.5
  });
  assert.equal(await replayHistory(world, "undo"), true);
  assert.deepEqual(world.layout.system.pins[pinA.pinId], beforePinA);
  assert.deepEqual(world.layout.system.pinLinks[link.linkId].source, `p:${pinA.pinId}`);
  assert.deepEqual(world.layout.system.cards[note.id].anchors[anchor.anchorId], beforeAnchor);
  assert.deepEqual(world.layout.system.pins.PeerExtra000001, peerPin);
  assert.equal(world.layout.system.cards[note.id].rotation, 0.5);
  assert.equal(await replayHistory(world, "redo"), true);

  // A different same-key peer write refuses the whole undo until the conflict is cleared.
  const peerAnchor = { ...beforeAnchor, x: 0.9 };
  await world.layout.update({
    [`system.cards.${note.id}.anchors.${anchor.anchorId}`]: peerAnchor
  });
  assert.equal(await replayHistory(world, "undo"), false);
  assert.deepEqual(world.layout.system.cards[note.id].anchors[anchor.anchorId], peerAnchor);
  assert.equal(world.layout.system.pins[pinA.pinId], undefined);
  assert.equal(historyState(world).canUndo, true);
  await world.layout.update({
    [`system.cards.${note.id}.anchors.-=${anchor.anchorId}`]: null
  });
  assert.equal(await replayHistory(world, "undo"), true);
  assert.deepEqual(world.layout.system.pins[pinA.pinId], beforePinA);
  assert.deepEqual(world.layout.system.pins.PeerExtra000001, peerPin);
  assert.equal(world.layout.system.cards[note.id].rotation, 0.5);
});

test("failed batch deletePins and route writes record no phantom history", async () => {
  const world = await freshWorld();
  world.gm.active = false;
  game.user = world.alice;
  const pin = await socket.requestEditReply({
    type: "boardPinAction", action: { type: "add", x: 420, y: 460 }
  });
  assert.equal(pin.ok, true, JSON.stringify(pin));
  resetHistory(world);
  const originalLayoutUpdate = world.layout.update.bind(world.layout);
  world.layout.update = async changes => {
    if (Object.keys(changes).some(key => key.startsWith("system.pins."))) {
      throw new Error("injected pin delete failure");
    }
    return originalLayoutUpdate(changes);
  };
  let refusedPin;
  try {
    refusedPin = await socket.requestEditReply({
      type: "deletePins", refs: [`p:${pin.pinId}`]
    });
  } finally {
    world.layout.update = originalLayoutUpdate;
  }
  assert.equal(refusedPin.type, "pinRejected", JSON.stringify(refusedPin));
  assert.notEqual(refusedPin.ok, true);
  assert.ok(world.layout.system.pins[pin.pinId], "failed delete leaves the pin in place");
  assert.equal(historyState(world).canUndo, false);
  assert.equal(await replayHistory(world, "undo"), false);

  const source = await createNote(world, "# Failed route source", 80, 80);
  const target = await createNote(world, "# Failed route target", 600, 80);
  const via = await createNote(world, "# Failed route via", 320, 320);
  const created = await socket.requestEditReply({
    type: "createLink", sourceId: source.id, targetId: target.id,
    sourceAnchorId: "main", targetAnchorId: "main"
  });
  assert.equal(created.type, "writeApplied", JSON.stringify(created));
  const sourcePage = world.containers.shared.pages.get(source.id);
  const linkId = readLinks(sourcePage)[0].id;
  resetHistory(world);
  const originalPageUpdate = sourcePage.update.bind(sourcePage);
  sourcePage.update = async changes => {
    if (Object.keys(changes).some(key => key.includes("linkMap"))) {
      throw new Error("injected route failure");
    }
    return originalPageUpdate(changes);
  };
  try {
    await socket.requestWrite({
      type: "routeNoteOnLink", sourceId: source.id, linkId, noteId: via.id,
      mode: "route", index: 0
    });
  } finally {
    sourcePage.update = originalPageUpdate;
  }
  assert.deepEqual(readLinks(sourcePage)[0].routeAnchors, []);
  assert.equal(historyState(world).canUndo, false);
  assert.equal(await replayHistory(world, "undo"), false);
});

test("clearThreadPins history preserves unrelated link fields and refuses stale replay", async () => {
  const world = await freshWorld();
  world.gm.active = false;
  game.user = world.alice;
  const source = await createNote(world, "# Pins source", 80, 80);
  const target = await createNote(world, "# Pins target", 600, 80);
  const created = await socket.requestEditReply({
    type: "createLink", sourceId: source.id, targetId: target.id,
    sourceAnchorId: "main", targetAnchorId: "main"
  });
  assert.equal(created.type, "writeApplied", JSON.stringify(created));
  const sourcePage = world.containers.shared.pages.get(source.id);
  const linkId = readLinks(sourcePage)[0].id;
  await sourcePage.update({
    [`system.linkMap.${linkId}.pins`]: [{ x: 10, y: 20 }]
  });
  const pinsBefore = structuredClone(readLinks(sourcePage)[0].pins);
  assert.deepEqual(pinsBefore, [{ x: 10, y: 20 }]);
  resetHistory(world);

  const beforeSockets = world.env.socketLog.length;
  await socket.requestWrite({ type: "clearThreadPins", noteId: source.id, linkId });
  assert.deepEqual(readLinks(sourcePage)[0].pins, []);
  assert.equal(historyState(world).canUndo, true);

  await sourcePage.update({ [`system.linkMap.${linkId}.label`]: "Peer label" });
  assert.equal(await replayHistory(world, "undo"), true);
  assert.deepEqual(readLinks(sourcePage)[0].pins, pinsBefore);
  assert.equal(readLinks(sourcePage)[0].label, "Peer label");
  assert.equal(await replayHistory(world, "redo"), true);
  assert.deepEqual(readLinks(sourcePage)[0].pins, []);
  assert.equal(readLinks(sourcePage)[0].label, "Peer label");

  await sourcePage.update({ [`system.linkMap.${linkId}.pins`]: [{ x: 99, y: 88 }] });
  assert.equal(await replayHistory(world, "undo"), false);
  assert.deepEqual(readLinks(sourcePage)[0].pins, [{ x: 99, y: 88 }]);
  assert.equal(historyState(world).canUndo, true);
  assert.equal(world.env.socketLog.length, beforeSockets);
});

test("cut source history restores a route waypoint removed from a surviving link", async () => {
  const world = await freshWorld();
  world.gm.active = false;
  game.user = world.alice;
  const owner = await createNote(world, "# Route owner", 80, 80);
  const target = await createNote(world, "# Route target", 600, 80);
  const cutSource = await createNote(world, "# Cut waypoint", 320, 320);
  const created = await socket.requestEditReply({
    type: "createLink", sourceId: owner.id, targetId: target.id,
    sourceAnchorId: "main", targetAnchorId: "main"
  });
  assert.equal(created.type, "writeApplied", JSON.stringify(created));
  const ownerPage = world.containers.shared.pages.get(owner.id);
  const linkId = readLinks(ownerPage)[0].id;
  await socket.requestWrite({
    type: "routeNoteOnLink", sourceId: owner.id, linkId, noteId: cutSource.id,
    mode: "route", index: 0
  });
  assert.deepEqual(readLinks(ownerPage)[0].routeAnchors.map(entry => entry.noteId), [cutSource.id]);
  const expectation = sharedSourceExpectation(
    world.containers.shared.pages, world.layout.system, [cutSource.id], []
  );
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: world.containers.shared.pages, layout: world.layout.system
  }, { noteIds: [cutSource.id], freePinIds: [], fromUserId: world.alice.id });
  const privatePage = await privateStore.createFor(world.alice);
  const imported = importPrivateTransfer(privateStore.read(privatePage), transfer, world.alice.id);
  await privateStore.save(privatePage, imported.workspace, 0, { origin: "client" });
  const destinationOperationId = "R36RouteCutDest1";
  await privatePage.update({
    [`flags.${MODULE_ID}.clipboardReceipts.${destinationOperationId}`]: {
      userId: world.alice.id, sourceHash: stableHash(expectation),
      noteIds: imported.imported, freePinRefs: [], at: Date.now()
    }
  });
  const beforeCard = structuredClone(world.layout.system.cards[cutSource.id]);
  const beforeRoute = structuredClone(readLinks(ownerPage)[0].routeAnchors);
  resetHistory(world);

  const removed = await socket.requestEditReply({
    type: "clipboardRemoveShared", operationId: "R36RouteCut00001",
    destinationOperationId, destinationPrivatePageId: privatePage.id,
    noteIds: [cutSource.id], freePinIds: [], expectation
  });
  assert.equal(removed.type, "clipboardSourceRemoved", JSON.stringify(removed));
  assert.deepEqual(readLinks(ownerPage)[0].routeAnchors, []);
  assert.equal(world.layout.system.cards[cutSource.id], undefined);
  assert.equal(historyState(world).canUndo, true);

  assert.equal(await replayHistory(world, "undo"), true);
  assert.deepEqual(readLinks(ownerPage)[0].routeAnchors, beforeRoute);
  assert.deepEqual(world.layout.system.cards[cutSource.id], beforeCard);
  assert.equal(cutSource.system.deleted, null);
  assert.equal(await replayHistory(world, "redo"), true);
  assert.deepEqual(readLinks(ownerPage)[0].routeAnchors, []);
  assert.equal(world.layout.system.cards[cutSource.id], undefined);
  assert.ok(cutSource.system.deleted);
});

test("cut source undo refuses a stale same-key peer change and preserves it", async () => {
  const world = await freshWorld();
  world.gm.active = false;
  game.user = world.alice;
  const source = await createNote(world, "# Stale cut source", 180, 220);
  const bystander = await createNote(world, "# Cut bystander", 420, 220);
  const expectation = sharedSourceExpectation(
    world.containers.shared.pages, world.layout.system, [source.id], []
  );
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: world.containers.shared.pages, layout: world.layout.system
  }, { noteIds: [source.id], freePinIds: [], fromUserId: world.alice.id });
  const privatePage = await privateStore.createFor(world.alice);
  const imported = importPrivateTransfer(privateStore.read(privatePage), transfer, world.alice.id);
  await privateStore.save(privatePage, imported.workspace, 0, { origin: "client" });
  const destinationOperationId = "R36StaleCutDest1";
  await privatePage.update({
    [`flags.${MODULE_ID}.clipboardReceipts.${destinationOperationId}`]: {
      userId: world.alice.id, sourceHash: stableHash(expectation),
      noteIds: imported.imported, freePinRefs: [], at: Date.now()
    }
  });
  resetHistory(world);
  const removed = await socket.requestEditReply({
    type: "clipboardRemoveShared", operationId: "R36StaleCut00001",
    destinationOperationId, destinationPrivatePageId: privatePage.id,
    noteIds: [source.id], freePinIds: [], expectation
  });
  assert.equal(removed.type, "clipboardSourceRemoved", JSON.stringify(removed));
  const marker = structuredClone(source.system.deleted);

  // Unrelated peer edit survives, then the same deleted key changes and blocks the whole undo.
  await world.layout.update({ [`system.cards.${bystander.id}.rotation`]: 0.25 });
  const peerMarker = { ...marker, at: marker.at + 1000, by: world.bob.id };
  await source.update({ "system.deleted": peerMarker });
  assert.equal(await replayHistory(world, "undo"), false);
  assert.deepEqual(source.system.deleted, peerMarker, "peer value is preserved");
  assert.equal(world.layout.system.cards[source.id], undefined);
  assert.equal(world.layout.system.cards[bystander.id].rotation, 0.25);
  assert.equal(historyState(world).canUndo, true);
  await source.update({ "system.deleted": marker });
  assert.equal(await replayHistory(world, "undo"), true);
  assert.equal(source.system.deleted, null);
  assert.ok(world.layout.system.cards[source.id]);
  assert.equal(world.layout.system.cards[bystander.id].rotation, 0.25);
});

test("failed direct Cut source write leaves no history and no source mutation", async () => {
  const world = await freshWorld();
  world.gm.active = false;
  game.user = world.alice;
  const source = await createNote(world, "# Failed cut source", 180, 220);
  const expectation = sharedSourceExpectation(
    world.containers.shared.pages, world.layout.system, [source.id], []
  );
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: world.containers.shared.pages, layout: world.layout.system
  }, { noteIds: [source.id], freePinIds: [], fromUserId: world.alice.id });
  const privatePage = await privateStore.createFor(world.alice);
  const imported = importPrivateTransfer(privateStore.read(privatePage), transfer, world.alice.id);
  await privateStore.save(privatePage, imported.workspace, 0, { origin: "client" });
  const destinationOperationId = "R36FailedCutDest";
  await privatePage.update({
    [`flags.${MODULE_ID}.clipboardReceipts.${destinationOperationId}`]: {
      userId: world.alice.id, sourceHash: stableHash(expectation),
      noteIds: imported.imported, freePinRefs: [], at: Date.now()
    }
  });
  resetHistory(world);
  const page = world.containers.shared.pages.get(source.id);
  const original = page.update.bind(page);
  page.update = async changes => {
    if (Object.hasOwn(changes, "system.deleted")) throw new Error("injected cut failure");
    return original(changes);
  };
  let rejected;
  try {
    rejected = await socket.requestEditReply({
      type: "clipboardRemoveShared", operationId: "R36FailedCut00001",
      destinationOperationId, destinationPrivatePageId: privatePage.id,
      noteIds: [source.id], freePinIds: [], expectation
    });
  } finally {
    page.update = original;
  }
  assert.equal(rejected.type, "clipboardRejected", JSON.stringify(rejected));
  assert.equal(source.system.deleted, null);
  assert.ok(world.layout.system.cards[source.id]);
  assert.equal(historyState(world).canUndo, false);
  assert.equal(await replayHistory(world, "undo"), false);
});

test("direct mode hides GM unlock on locked cards, keeps lock info and guards forced unlock", async () => {
  const world = await freshWorld();
  world.gm.active = false;
  const note = await createNote(world, "# Locked direct note", 180, 180);
  const dialogCalls = [];
  globalThis.foundry.applications = {
    api: {
      ApplicationV2: class {
        constructor() { this.element = null; }
        render() { return this; }
        close() { this.closed = true; return this; }
      },
      DialogV2: {
        confirm: async () => true,
        prompt: async () => null,
        wait: async options => { dialogCalls.push(options); return "unlock"; }
      }
    }
  };
  game.user = world.gm;
  const token = "c".repeat(32);
  const peerSession = {
    action: "active", noteId: note.id, userId: world.alice.id,
    clientSessionId: "r36-peer-session", token
  };
  receiveDirectEditSession(peerSession, world.alice.id);
  assert.equal(directEditBlocked([note.id]), true);

  const gmCanvas = new JournalCanvas({ onSelectNote() {} });
  const playerCanvas = new JournalCanvas({ onSelectNote() {} });
  document.body.append(gmCanvas.root);
  document.body.append(playerCanvas.root);
  try {
    gmCanvas.update([note], world.layout.system);
    const gmCard = gmCanvas.cardEls.get(note.id);
    assert.ok(gmCard, "the locked card is rendered");
    const unlock = gmCard.querySelector(".jn-lock-unlock");
    assert.ok(unlock);
    assert.equal(gmCard.querySelector(".jn-lock-badge").hidden, false,
      "lock information stays visible");
    assert.equal(gmCard.querySelector(".jn-lock-text").textContent.includes("Alice"), true);
    assert.equal(unlock.hidden, true,
      "the nonfunctional GM unlock control is hidden in direct mode");

    const warningsBefore = world.env.notifications.filter(([level]) => level === "warn").length;
    unlock.click();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(dialogCalls.length, 0,
      "a hidden unlock control never opens the GM revocation dialog");
    assert.equal(await gmCanvas._confirmUnlock(note.id), false,
      "direct invocation of force unlock is guarded without a dialog");
    assert.equal(dialogCalls.length, 0);
    assert.equal(world.env.notifications.filter(([level]) => level === "warn").length,
      warningsBefore, "guarded direct invocation emits no bogus refusal warning");
    assert.equal(directEditBlocked([note.id]), true, "the peer lock remains");
    assert.ok(getNoteEditor(note.id), "the mirrored peer lease is retained");

    const reply = await socket.requestEditReply({
      type: "forceUnlockNote", noteId: note.id
    });
    assert.equal(reply.type, "noteEditDenied");
    assert.equal(reply.reason, "unsupportedDirect");
    assert.equal(getNoteEditor(note.id)?.userId, world.alice.id);
    assert.equal(directEditBlocked([note.id]), true);
    assert.equal(gmCard.querySelector(".jn-lock-badge").hidden, false);

    game.user = world.bob;
    playerCanvas.update([note], world.layout.system);
    const playerCard = playerCanvas.cardEls.get(note.id);
    assert.equal(playerCard.querySelector(".jn-lock-badge").hidden, false,
      "players still see the lock information");
    assert.equal(playerCard.querySelector(".jn-lock-unlock").hidden, true,
      "ordinary players do not see the GM-only unlock control");
  } finally {
    receiveDirectEditSession({ ...peerSession, action: "release" }, world.alice.id);
    gmCanvas.disconnectGeometry?.();
    playerCanvas.disconnectGeometry?.();
    gmCanvas.root.remove();
    playerCanvas.root.remove();
  }
});

test("CURRENT BEHAVIOR (replace if policy changes): direct outboxes exclude peer GM recipients", async () => {
  const world = await freshWorld({ peer: true });
  assert.equal(game.user.id, world.gm.id);
  const peerDesk = await privateStore.provisionFor(world.peerGm);
  assert.ok(peerDesk?.workspace, "peer GM still receives a private desk");
  // Current policy: GMs are isPrivateDeskUser but not isParticipatingPlayer, so provisionFor
  // creates their workspace and no direct outbox. The existing direct-transfer-ui suite also
  // asserts that the normal Send selector never offers a GM option.
  assert.equal(peerDesk.outbox, null);
  assert.equal(privateStore.provisioningRegistry()[world.peerGm.id]?.outboxPageId, undefined);
  assert.ok((await privateStore.provisionFor(world.alice)).outbox);
  assert.ok((await privateStore.provisionFor(world.bob)).outbox);

  world.gm.active = false;
  world.peerGm.active = false;
  assert.equal(game.users.activeGM, null);
  game.user = world.alice;
  const alicePage = privateStore.activeFor(world.alice.id);
  const status = privateStore.inspectWorkspace(alicePage);
  assert.equal(status.ok, true);
  status.workspace.layout.subBoards = structuredClone(TEST_SUB_BOARDS);
  const made = makeNoteOnTestBoard(privateStore, {
    body: "# To peer GM\n\nPrivate", x: 300, y: 200,
    cards: status.workspace.layout.cards, notes: status.workspace.notes
  });
  status.workspace.notes[made.note.id] = made.note;
  status.workspace.layout.cards[made.note.id] = made.card;
  await privateStore.save(alicePage, status.workspace, status.rev, { local: true });

  const recipients = privateStore.eligibleOutboxRecipients().map(entry => entry.userId);
  assert.ok(recipients.includes(world.bob.id));
  assert.equal(recipients.includes(world.peerGm.id), false);
  assert.ok(privateStore.activeFor(world.peerGm.id), "the peer GM private desk remains active");
  const beforeSockets = world.env.socketLog.length;
  const reply = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: world.peerGm.id,
    noteIds: [made.note.id], operationId: "R36GmPeerSend001"
  });
  assert.equal(reply.type, "privateTransferRejected", JSON.stringify(reply));
  assert.equal(reply.reason, "noDestination");
  assert.equal(world.env.socketLog.length, beforeSockets);
});

test("public appearance API writes direct shared targets without a GM while preserving errors", async () => {
  const world = await freshWorld();
  world.gm.active = false;
  game.user = world.alice;
  const note = await createNote(world, "# Appearance target", 120, 140);
  const target = { kind: "note", board: "shared", noteId: note.id };
  const adapter = createSharedAdapter({
    getLayoutPage: () => world.layout,
    getNotePage: id => world.containers.shared.pages.get(id) ?? null,
    getTheme: () => null,
    legacyThemeId: () => "classic",
    requestEditReply: (message, options) => socket.requestEditReply(message, options),
    currentUserId: () => world.alice.id,
    isGM: () => globalThis.game.user?.isGM === true,
    hasActiveGM: () => !!globalThis.game.users.activeGM,
    randomID: () => "r36-appearance-read",
    directModeWritable: () => true,
    isSharedSchemaCurrent: () => true,
    isBoundLayoutPage: () => true
  });
  const api = createAppearanceApi({
    adapters: { shared: adapter },
    currentUserId: () => world.alice.id,
    events: { emit() {}, subscribe() {} },
    randomID: () => "r36-appearance-write"
  });
  const grant = await socket.requestEditReply({
    type: "beginNoteEdit", noteId: note.id, clientSessionId: "R36AppearanceLease1"
  });
  assert.equal(grant.type, "noteEditGranted");
  const patch = { set: { note: { rendererId: "journalinator:plain" } }, unset: [] };
  try {
    const beforeSockets = world.env.socketLog.length;
    const noLease = await api.settings.apply({
      target, expectedRevision: 0, patch
    });
    assert.equal(noLease.ok, false);
    assert.equal(noLease.error?.code, "leaseLost");
    assert.equal(note.system.appearance, undefined);

    const offline = await api.settings.apply({
      target, expectedRevision: 0, lease: grant.lease, patch
    });
    assert.equal(offline.ok, true, JSON.stringify(offline.error));
    assert.equal(offline.changed, true);
    assert.equal(offline.revision, 1);
    assert.equal(note.system.appearance?.version, 1);
    assert.equal(note.system.appearance.values.note.rendererId, "journalinator:plain");
    assert.equal(world.env.socketLog.slice(beforeSockets)
      .some(entry => entry.message?.type === "applyAppearance"), false,
    "the direct public write never emits a relay message");

    const stale = await api.settings.apply({
      target,
      expectedRevision: 0,
      lease: grant.lease,
      patch: { set: { note: { rendererId: "journalinator:document" } }, unset: [] }
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.error?.code, "staleRevision");
    assert.equal(note.system.appearance.values.note.rendererId, "journalinator:plain");

    world.gm.active = true;
    const withGm = await api.settings.apply({
      target,
      expectedRevision: 1,
      lease: grant.lease,
      patch: { set: { note: { rendererId: "journalinator:document" } }, unset: [] }
    });
    assert.equal(withGm.ok, true, "direct writes stay local even when a GM is online");
    assert.equal(withGm.revision, 2);
    assert.equal(note.system.appearance.values.note.rendererId, "journalinator:document");
    assert.equal(note.system.body, "# Appearance target");
    assert.equal(note.system.revision, 0, "appearance writes never bump the body revision");
    assert.equal(world.env.socketLog.slice(beforeSockets)
      .some(entry => entry.message?.type === "applyAppearance"), false,
    "the refused direct appearance command never leaves the client");
  } finally {
    await socket.requestEditReply({
      type: "endNoteEdit", noteId: note.id, lease: grant.lease
    });
  }
  world.gm.active = false;
  const released = await api.settings.apply({
    target,
    expectedRevision: 2,
    lease: grant.lease,
    patch: { set: { note: { rendererId: "journalinator:auto" } }, unset: [] }
  });
  assert.equal(released.ok, false);
  assert.equal(released.error?.code, "leaseLost",
    "a released direct lease no longer authorizes public appearance writes");
  assert.equal(note.system.appearance.revision, 2);

  // Internal note controls use the direct bridge instead of the public applyAppearance relay.
  world.gm.active = false;
  game.user = world.alice;
  globalThis.game.journalinator = {
    appearance: {
      apiVersion: 1,
      settings: {
        read(rawTarget) {
          const page = rawTarget?.noteId
            ? world.containers.shared.pages.get(rawTarget.noteId) : null;
          const raw = page?.system?.appearance ?? null;
          return {
            stored: raw?.values?.note ?? null,
            effectiveInput: {},
            revision: Number.isInteger(raw?.revision) ? raw.revision : 0,
            diagnostics: []
          };
        }
      }
    }
  };
  try {
    const host = {
      _currentView: () => "shared",
      _sharedCanvas: () => ({ rightInspector: { update() {}, ensureVisible() {} } }),
      _privateWorkspace: () => null,
      _sharedEditor: () => null,
      _noteRecord: id => world.containers.shared.pages.get(id) ?? null,
      _noteFor: id => world.containers.shared.pages.get(id) ?? null,
      async _withShortLease(noteId, action) { return action({ noteId }); }
    };
    const bridge = createAppearanceBridge(host);
    const beforeSockets = world.env.socketLog.length;
    const internal = await bridge.applyNoteCanonical(note.id, {
      note: { rendererId: "journalinator:plain" }
    });
    assert.equal(internal, true, "the internal direct note path succeeds without an active GM");
    assert.equal(note.system.appearance?.version, 1);
    assert.equal(note.system.appearance.values.note.rendererId, "journalinator:plain");
    assert.equal(note.system.appearance.revision, 3);
    assert.equal(world.env.socketLog.length, beforeSockets,
      "the internal direct appearance write emits no relay");
  } finally {
    delete globalThis.game.journalinator;
  }
});

test("intentional restriction: direct-mode GM trash dialog has no Empty Trash action and emptyTrash is refused", async () => {
  const world = await freshWorld();
  game.user = world.alice;
  const note = await createNote(world, "# Trash keep", 160, 160);
  const deleted = await socket.requestEditReply({
    type: "deleteNotes", noteIds: [note.id], undoId: foundry.utils.randomID()
  });
  assert.equal(deleted.type, "noteDeleteApplied", JSON.stringify(deleted));
  world.gm.active = false;
  game.user = world.gm;
  assert.equal(notesStore.getTrashedNotes().some(page => page.id === note.id), true);

  const dialogs = [];
  globalThis.foundry.applications = {
    api: {
      DialogV2: {
        wait: async options => { dialogs.push(options); return null; },
        confirm: async () => true
      }
    }
  };
  const controller = createUndoController({
    _currentView: () => "shared",
    _sharedCanvas: () => null,
    _privateWorkspace: () => null,
    element: null
  });
  try {
    await controller.openTrash();
    const dialog = dialogs.at(-1);
    assert.ok(dialog, "the direct trash dialog opens for the GM");
    assert.equal(dialog.content.includes("jn-trash-empty"), false,
      "permanent Empty Trash is hidden in direct mode");
    assert.equal(dialog.content.includes("jn-trash-search"), true);
    assert.match(dialog.content, /jn-trash-destination|jn-trash-results/);

    const refused = await socket.requestEditReply({ type: "emptyTrash" });
    assert.equal(refused.type, "writeRejected");
    assert.equal(refused.reason, "unsupportedDirect");
    assert.ok(world.containers.shared.pages.get(note.id)?.system.deleted,
      "the trashed note survives the refused permanent deletion");

    const restored = await socket.requestEditReply({
      type: "restoreNote", noteId: note.id
    });
    assert.equal(restored.type, "noteRestoreApplied", JSON.stringify(restored));
    assert.equal(note.system.deleted, null);
    assert.ok(world.layout.system.cards[note.id]);
  } finally {
    controller.dispose?.();
  }
});
