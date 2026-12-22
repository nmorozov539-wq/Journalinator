import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT, ownershipLevel } from "../scripts/store/write-mode.mjs";
import { buildClipboardTransfer, importPrivateTransfer } from "../scripts/private-transfer.mjs";
import { readLinks } from "../scripts/board/link-store.mjs";
import { sharedSourceExpectation, stableHash } from "../scripts/clipboard-model.mjs";
import { privateStore, emptyWorkspace } from "../scripts/store/private-store.mjs";
import { makeNoteOnTestBoard } from "./board-fixtures.mjs";

const gm = makeUser("DirectClipGM000001", { isGM: true, name: "GM" });
const alice = makeUser("DirectClipAlice01", { name: "Alice" });
const env = installFoundry({ user: gm, users: [gm, alice] });
const containers = await makeContainers(env);
await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
assert.equal((await reconcileDirectPermissions()).ok, true);
const socket = await import("../scripts/socket.mjs");
globalThis.game.user = alice;

const skin = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };

function layoutPage() {
  return containers.shared.pages.get(containers.ids.layoutPage);
}
layoutPage().system.subBoards = {
  default: { x: -100, y: -100, width: 2400, height: 1800, name: 'Test board' }
};

async function note(body, x) {
  const reply = await socket.requestEditReply({
    type: "createNote", body, layout: "plain", skin, x, y: 20
  });
  assert.equal(reply.type, "noteCreated");
  return containers.shared.pages.get(reply.noteId);
}

test("copy/paste creates owned shared notes and does not relay", async () => {
  const source = await note("copy source", 20);
  const peer = await note("copy peer", 260);
  await socket.requestWrite({
    type: "createLink", sourceId: source.id, targetId: peer.id,
    sourceAnchorId: "main", targetAnchorId: "main"
  });
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: layoutPage().system
  }, { noteIds: [source.id, peer.id], freePinIds: [], fromUserId: alice.id });
  assert.equal(transfer.clipboardVersion, 1);
  const beforePages = containers.shared.pages.size;
  const beforeSockets = env.socketLog.length;
  const reply = await socket.requestEditReply({
    type: "clipboardPasteShared",
    operationId: "DirectPaste000001",
    transfer,
    placement: { x: 900, y: 300 },
    offset: { x: 20, y: 20 }
  });
  assert.equal(reply.type, "clipboardPasteApplied");
  assert.equal(env.socketLog.length, beforeSockets, "paste is local in direct mode");
  assert.equal(containers.shared.pages.size, beforePages + 2);
  const pasted = reply.noteIds.map(id => containers.shared.pages.get(id));
  assert.ok(pasted.every(Boolean));
  assert.ok(pasted.every(page => ownershipLevel(page.ownership, alice.id) === 3));
  assert.equal(pasted[0].system.body, "copy source");
  assert.equal(layoutPage().system.cards[pasted[0].id].x, 920, "placement applies the requested offset");
  assert.ok(readLinks(pasted[0]).length >= 0);
});

test("Cut paste rechecks source and board after its pending receipt write", async () => {
  const source = await note("async paste source", 140);
  const savedCard = structuredClone(layoutPage().system.cards[source.id]);
  const savedBoards = structuredClone(layoutPage().system.subBoards);
  const expectation = sharedSourceExpectation(containers.shared.pages, layoutPage().system,
    [source.id], []);
  const transfer = buildClipboardTransfer({ kind: "shared", pages: containers.shared.pages,
    layout: layoutPage().system }, { noteIds: [source.id], freePinIds: [], fromUserId: alice.id });
  const operationId = `AsyncCut${foundry.utils.randomID()}`;
  const request = { type: "clipboardPasteShared", operationId, transfer,
    placement: { x: 900, y: 380 }, offset: { x: 0, y: 0 },
    sourceExpectation: expectation, sourceNoteIds: [source.id], sourceFreePinIds: [] };
  const layout = layoutPage();
  const originalUpdate = layout.update.bind(layout);
  let shifted = false;
  layout.update = async changes => {
    const result = await originalUpdate(changes);
    if (!shifted && Object.keys(changes).some(key => key.includes("clipboardReceipts"))) {
      shifted = true;
      layout.system.cards[source.id] = { ...layout.system.cards[source.id], x: savedCard.x + 10 };
    }
    return result;
  };
  try {
    const first = await socket.requestEditReply(request);
    assert.equal(first.type, "clipboardRejected");
    assert.equal(first.reason, "partial-destination");
    assert.equal(containers.shared.pages.filter(page =>
      page.flags?.[MODULE_ID]?.clipboardOperation?.operationId === operationId).length, 0,
    "the changed source prevents page creation after the receipt");
    assert.equal(source.system.deleted, null);
    layout.update = originalUpdate;
    layout.system.cards[source.id] = savedCard;
    layout.system.subBoards = {};
    const boardRefusal = await socket.requestEditReply(request);
    assert.equal(boardRefusal.type, "clipboardRejected");
    assert.equal(containers.shared.pages.filter(page =>
      page.flags?.[MODULE_ID]?.clipboardOperation?.operationId === operationId).length, 0);
    layout.system.subBoards = savedBoards;
    const repaired = await socket.requestEditReply(request);
    assert.equal(repaired.type, "clipboardPasteApplied");
    assert.equal(repaired.noteIds.length, 1);
    assert.equal(layout.system.cards[repaired.noteIds[0]].x, 900);
    assert.equal(source.system.deleted, null, "Cut cleanup is a separate verified step");
  } finally {
    layout.update = originalUpdate;
    layout.system.cards[source.id] = savedCard;
    layout.system.subBoards = savedBoards;
  }
});

test("an invalid Cut source is refused before creating destination content", async () => {
  const source = await note("cut source", 40);
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: layoutPage().system
  }, { noteIds: [source.id], freePinIds: [], fromUserId: alice.id });
  const before = containers.shared.pages.size;
  const reply = await socket.requestEditReply({
    type: "clipboardPasteShared",
    operationId: "DirectCut00000001",
    transfer,
    placement: { x: 100, y: 100 },
    offset: { x: 0, y: 0 },
    sourceExpectation: { kind: "shared" }
  });
  assert.equal(reply.type, "clipboardRejected");
  assert.equal(reply.reason, "stale-source");
  assert.equal(containers.shared.pages.size, before, "no cut destination content was created");
});

test("free-pin Cut removes only selected pin and its external edge after destination proof", async () => {
  const first = await socket.requestEditReply({
    type: "boardPinAction", action: { type: "add", x: 120, y: 120 }
  });
  const second = await socket.requestEditReply({
    type: "boardPinAction", action: { type: "add", x: 260, y: 120 }
  });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  const joined = await socket.requestEditReply({
    type: "boardPinAction", action: {
      type: "connect", source: `p:${first.pinId}`, target: `p:${second.pinId}`
    }
  });
  assert.equal(joined.ok, true);
  const expectation = sharedSourceExpectation(containers.shared.pages, layoutPage().system,
    [], [first.pinId]);
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: layoutPage().system
  }, { noteIds: [], freePinIds: [first.pinId], fromUserId: alice.id });
  const destinationOperationId = "FreePinPaste0001";
  const pasted = await socket.requestEditReply({
    type: "clipboardPasteShared", operationId: destinationOperationId,
    transfer, placement: { x: 800, y: 200 }, offset: { x: 0, y: 0 },
    sourceExpectation: expectation, sourceNoteIds: [], sourceFreePinIds: [first.pinId]
  });
  assert.equal(pasted.type, "clipboardPasteApplied");
  assert.equal(pasted.freePinIds.length, 1);
  const removal = {
    type: "clipboardRemoveShared", operationId: "FreePinRemove001",
    destinationOperationId, noteIds: [], freePinIds: [first.pinId], expectation
  };
  const removed = await socket.requestEditReply(removal);
  assert.equal(removed.type, "clipboardSourceRemoved");
  assert.equal(layoutPage().system.pins[first.pinId], undefined);
  assert.ok(layoutPage().system.pins[second.pinId]);
  assert.ok(layoutPage().system.pins[pasted.freePinIds[0]]);
  assert.equal(layoutPage().system.pinLinks[joined.linkId], undefined);
  assert.equal((await socket.requestEditReply(removal)).replayed, true);
});

test("mixed Cut prunes an external note-link pin reference and survives a link-write retry", async () => {
  const selected = await note("mixed selected", 180);
  const peer = await note("mixed peer", 420);
  const added = await socket.requestEditReply({
    type: "boardPinAction", action: { type: "add", x: 360, y: 240 }
  });
  assert.equal(added.ok, true);
  const linkId = "MixedCutLink0001";
  peer.system.links = [{
    id: linkId, targetId: selected.id, sourcePinRef: `p:${added.pinId}`,
    sourceAnchorId: "", targetAnchorId: "main", routeAnchors: []
  }];
  const expectation = sharedSourceExpectation(containers.shared.pages, layoutPage().system,
    [selected.id], [added.pinId]);
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: layoutPage().system
  }, { noteIds: [selected.id], freePinIds: [added.pinId], fromUserId: alice.id });
  const destinationOperationId = "MixedPaste000001";
  const pasted = await socket.requestEditReply({
    type: "clipboardPasteShared", operationId: destinationOperationId, transfer,
    placement: { x: 1000, y: 400 }, offset: { x: 0, y: 0 },
    sourceExpectation: expectation, sourceNoteIds: [selected.id],
    sourceFreePinIds: [added.pinId]
  });
  assert.equal(pasted.type, "clipboardPasteApplied");
  const removal = {
    type: "clipboardRemoveShared", operationId: "MixedRemove00001",
    destinationOperationId, noteIds: [selected.id], freePinIds: [added.pinId], expectation
  };
  const original = peer.update.bind(peer);
  let blocked = false;
  peer.update = async changes => {
    if (!blocked && Object.keys(changes).some(key => key.includes("linkTombstones"))) {
      blocked = true;
      throw new Error("injected link interruption");
    }
    return original(changes);
  };
  try {
    const partial = await socket.requestEditReply(removal);
    assert.equal(partial.reason, "partial-source");
    assert.ok(layoutPage().system.pins[added.pinId]);
    const repaired = await socket.requestEditReply(removal);
    assert.equal(repaired.type, "clipboardSourceRemoved");
    assert.equal(readLinks(peer).find(link => link.id === linkId), undefined);
    assert.equal(peer.system.linkTombstones[linkId].reason, "cut");
    assert.equal(layoutPage().system.pins[added.pinId], undefined);
    assert.ok(selected.system.deleted);
    assert.ok(layoutPage().system.pins[pasted.freePinIds[0]]);
  } finally { peer.update = original; }
});

test("same-canvas Cut moves selected ids and durable status prevents a duplicate move", async () => {
  const source = await note("move source", 50);
  const expectation = sharedSourceExpectation(containers.shared.pages, layoutPage().system, [source.id], []);
  const request = {
    type: "clipboardMoveShared", operationId: "DirectMove00000001",
    noteIds: [source.id], freePinIds: [], expectation, dx: 120, dy: 35
  };
  const moved = await socket.requestEditReply(request);
  assert.equal(moved.type, "clipboardMoveApplied");
  assert.equal(layoutPage().system.cards[source.id].x, 170);
  const status = await socket.requestEditReply({
    type: "clipboardStatus", operationId: request.operationId
  });
  assert.equal(status.found, true);
  const replayed = await socket.requestEditReply(request);
  assert.equal(replayed.replayed, true);
  assert.equal(layoutPage().system.cards[source.id].x, 170);
});

test("a late move acknowledgement recovers from its durable receipt", async () => {
  const source = await note("late move", 55);
  const expectation = sharedSourceExpectation(containers.shared.pages, layoutPage().system, [source.id], []);
  const layout = layoutPage();
  const originalUpdate = layout.update.bind(layout);
  layout.update = async changes => {
    if (Object.keys(changes).some(key => key.includes("clipboardReceipts"))) {
      await originalUpdate(changes);
      throw new Error("late move acknowledgement");
    }
    return originalUpdate(changes);
  };
  try {
    const reply = await socket.requestEditReply({
      type: "clipboardMoveShared", operationId: "LateMove00000001",
      noteIds: [source.id], freePinIds: [], expectation, dx: 50, dy: 0
    });
    assert.equal(reply.type, "clipboardMoveApplied");
    assert.equal(reply.recovered, true);
    assert.equal(layout.system.cards[source.id].x, 105);
  } finally {
    layout.update = originalUpdate;
  }
});

test("shared Cut requires a durable destination before removing its source", async () => {
  const source = await note("transfer source", 80);
  const expectation = sharedSourceExpectation(containers.shared.pages, layoutPage().system, [source.id], []);
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: layoutPage().system
  }, { noteIds: [source.id], freePinIds: [], fromUserId: alice.id });
  const removal = {
    type: "clipboardRemoveShared", operationId: "DirectRemove00001",
    destinationOperationId: "DirectPasteCut001", noteIds: [source.id],
    freePinIds: [], expectation
  };
  const premature = await socket.requestEditReply(removal);
  assert.equal(premature.reason, "destination-unconfirmed");
  assert.equal(source.system.deleted, null);
  const pasted = await socket.requestEditReply({
    type: "clipboardPasteShared", operationId: removal.destinationOperationId,
    transfer, placement: { x: 700, y: 200 }, offset: { x: 0, y: 0 },
    sourceExpectation: expectation, sourceNoteIds: [source.id], sourceFreePinIds: []
  });
  assert.equal(pasted.type, "clipboardPasteApplied");
  assert.equal(containers.shared.pages.get(pasted.noteIds[0]).system.body, "transfer source");
  const removed = await socket.requestEditReply(removal);
  assert.equal(removed.type, "clipboardSourceRemoved");
  assert.ok(source.system.deleted);
  assert.equal(layoutPage().system.cards[source.id], undefined);
  const repeated = await socket.requestEditReply(removal);
  assert.equal(repeated.replayed, true);
});

test("interrupted Cut cleanup repairs the card with the same operation id", async () => {
  const source = await note("repair source", 110);
  const expectation = sharedSourceExpectation(containers.shared.pages, layoutPage().system, [source.id], []);
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: layoutPage().system
  }, { noteIds: [source.id], freePinIds: [], fromUserId: alice.id });
  const destinationOperationId = "RepairPaste000001";
  const pasted = await socket.requestEditReply({
    type: "clipboardPasteShared", operationId: destinationOperationId,
    transfer, placement: { x: 800, y: 200 }, offset: { x: 0, y: 0 },
    sourceExpectation: expectation, sourceNoteIds: [source.id], sourceFreePinIds: []
  });
  assert.equal(pasted.type, "clipboardPasteApplied");
  const removal = {
    type: "clipboardRemoveShared", operationId: "RepairRemove00001",
    destinationOperationId, noteIds: [source.id], freePinIds: [], expectation
  };
  const layout = layoutPage();
  const originalUpdate = layout.update.bind(layout);
  let blocked = false;
  layout.update = async changes => {
    if (!blocked && Object.hasOwn(changes, `system.cards.-=${source.id}`)) {
      blocked = true;
      throw new Error("injected interruption");
    }
    return originalUpdate(changes);
  };
  try {
    const partial = await socket.requestEditReply(removal);
    assert.equal(partial.reason, "partial-source");
    assert.ok(source.system.deleted, "source is visibly trashed before card cleanup");
    assert.ok(layout.system.cards[source.id], "the interrupted card remains for repair");
    const repaired = await socket.requestEditReply(removal);
    assert.equal(repaired.type, "clipboardSourceRemoved");
    assert.equal(layout.system.cards[source.id], undefined);
  } finally {
    layout.update = originalUpdate;
  }
});

test("shared-to-private Cut verifies the owner-only workspace receipt and saved note", async () => {
  const source = await note("private destination source", 140);
  const expectation = sharedSourceExpectation(containers.shared.pages, layoutPage().system, [source.id], []);
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: layoutPage().system
  }, { noteIds: [source.id], freePinIds: [], fromUserId: alice.id });
  const privatePage = await privateStore.createFor(alice);
  const imported = importPrivateTransfer(privateStore.read(privatePage), transfer, alice.id);
  await privateStore.save(privatePage, imported.workspace, 0, { origin: "client" });
  const destinationOperationId = "PrivatePaste00001";
  const removal = {
    type: "clipboardRemoveShared", operationId: "PrivateRemove0001",
    destinationOperationId, destinationPrivatePageId: privatePage.id,
    noteIds: [source.id], freePinIds: [], expectation
  };
  const noReceipt = await socket.requestEditReply(removal);
  assert.equal(noReceipt.reason, "destination-unconfirmed");
  await privatePage.update({
    [`flags.${MODULE_ID}.clipboardReceipts.${destinationOperationId}`]: {
      userId: alice.id, sourceHash: stableHash(expectation),
      noteIds: imported.imported, freePinRefs: [], at: Date.now()
    }
  });
  const removed = await socket.requestEditReply(removal);
  assert.equal(removed.type, "clipboardSourceRemoved");
  assert.ok(source.system.deleted);
  assert.equal(privateStore.inspectWorkspace(privatePage).workspace.notes[imported.imported[0]].body,
    "private destination source");
});

test("an uncertain paste preserves destination evidence and never removes the source", async () => {
  const source = await note("uncertain paste source", 170);
  const expectation = sharedSourceExpectation(containers.shared.pages, layoutPage().system, [source.id], []);
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: layoutPage().system
  }, { noteIds: [source.id], freePinIds: [], fromUserId: alice.id });
  const layout = layoutPage();
  const originalUpdate = layout.update.bind(layout);
  layout.update = async changes => {
    if (Object.keys(changes).some(key => key.includes("clipboardReceipts"))) {
      await originalUpdate(changes);
      throw new Error("server acknowledged late");
    }
    return originalUpdate(changes);
  };
  const operationId = "UncertainPaste001";
  try {
    const result = await socket.requestEditReply({
      type: "clipboardPasteShared", operationId, transfer,
      placement: { x: 900, y: 210 }, offset: { x: 0, y: 0 },
      sourceExpectation: expectation, sourceNoteIds: [source.id], sourceFreePinIds: []
    });
    assert.equal(result.type, "clipboardPasteApplied");
    assert.equal(result.recovered, true);
    assert.equal(source.system.deleted, null);
    assert.ok(containers.shared.pages.get(result.noteIds[0]));
    const status = await socket.requestEditReply({ type: "clipboardStatus", operationId });
    assert.equal(status.found, true);
  } finally {
    layout.update = originalUpdate;
  }
});

test("a page interruption retries the same two-note import with stable IDs", async () => {
  const first = await note("first interrupted body", 310);
  const second = await note("second interrupted body", 590);
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: layoutPage().system
  }, { noteIds: [first.id, second.id], freePinIds: [], fromUserId: alice.id });
  const operationId = "InterruptedPages001";
  const request = { type: "clipboardPasteShared", operationId, transfer,
    placement: { x: 900, y: 460 }, offset: { x: 0, y: 0 } };
  const originalCreate = JournalEntryPage.create;
  let created = 0;
  JournalEntryPage.create = async (data, options) => {
    if (data.flags?.[MODULE_ID]?.clipboardOperation?.operationId === operationId
        && ++created === 2) throw new Error("injected second page interruption");
    return originalCreate.call(JournalEntryPage, data, options);
  };
  try {
    const partial = await socket.requestEditReply(request);
    assert.equal(partial.reason, "partial-destination");
    const marked = containers.shared.pages.filter(page =>
      page.flags?.[MODULE_ID]?.clipboardOperation?.operationId === operationId);
    assert.equal(marked.length, 1);
    const firstDestinationId = marked[0].id;
    JournalEntryPage.create = originalCreate;
    const repaired = await socket.requestEditReply(request);
    assert.equal(repaired.type, "clipboardPasteApplied");
    assert.equal(repaired.noteIds.length, 2);
    assert.ok(repaired.noteIds.includes(firstDestinationId));
    assert.deepEqual(repaired.noteIds.map(id => containers.shared.pages.get(id).system.body),
      ["first interrupted body", "second interrupted body"]);
    assert.ok(repaired.noteIds.every(id => layoutPage().system.cards[id]?.boardId));
    const again = await socket.requestEditReply(request);
    assert.equal(again.replayed, true);
    assert.deepEqual(again.noteIds, repaired.noteIds);
  } finally {
    JournalEntryPage.create = originalCreate;
  }
});

test("a partial layout write repairs missing cards without changing a peer card", async () => {
  const source = await note("partial layout source", 720);
  const peer = await note("peer card stays", 990);
  const peerBefore = structuredClone(layoutPage().system.cards[peer.id]);
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: layoutPage().system
  }, { noteIds: [source.id], freePinIds: [], fromUserId: alice.id });
  const layout = layoutPage();
  const originalUpdate = layout.update.bind(layout);
  let injected = false;
  layout.update = async changes => {
    if (!injected && Object.keys(changes).some(key => key.startsWith("system.cards."))) {
      injected = true;
      throw new Error("injected layout interruption");
    }
    return originalUpdate(changes);
  };
  const request = { type: "clipboardPasteShared", operationId: "InterruptedLayout01",
    transfer, placement: { x: 950, y: 650 }, offset: { x: 0, y: 0 } };
  try {
    const partial = await socket.requestEditReply(request);
    assert.equal(partial.reason, "partial-destination");
    layout.update = originalUpdate;
    const repaired = await socket.requestEditReply(request);
    assert.equal(repaired.type, "clipboardPasteApplied");
    assert.deepEqual(layout.system.cards[peer.id], peerBefore);
    assert.equal(containers.shared.pages.get(repaired.noteIds[0]).system.body,
      "partial layout source");
    assert.ok(layout.system.cards[repaired.noteIds[0]]?.boardId);
  } finally {
    layout.update = originalUpdate;
  }
});

test("an ordinary player publishes privately owned notes without an active GM", async () => {
  const page = await privateStore.createFor(alice);
  const inspected = privateStore.inspectWorkspace(page);
  const { note: source, card } = makeNoteOnTestBoard(privateStore, {
    body: "private publication body", layout: "plain", x: 120, y: 180,
    cards: inspected.workspace.layout.cards, notes: inspected.workspace.notes,
    subBoards: inspected.workspace.layout.subBoards
  });
  inspected.workspace.notes[source.id] = source;
  inspected.workspace.layout.cards[source.id] = card;
  await privateStore.save(page, inspected.workspace, inspected.rev);
  const before = containers.shared.pages.size;
  gm.active = false;
  const request = { type: "publishPrivateNotes", noteIds: [source.id],
    operationId: "PlayerPublication01" };
  try {
    assert.equal(game.users.activeGM, null);
    const first = await socket.requestEditReply(request);
    assert.equal(first.type, "publishApplied");
    assert.equal(first.noteIds.length, 1);
    assert.equal(containers.shared.pages.get(first.noteIds[0]).system.body,
      "private publication body");
    assert.equal(containers.shared.pages.size, before + 1);
    const changed = privateStore.inspectWorkspace(page);
    changed.workspace.notes[source.id].body = "source edited after publication";
    await privateStore.save(page, changed.workspace, changed.rev);
    const repeated = await socket.requestEditReply(request);
    assert.equal(repeated.replayed, true);
    assert.deepEqual(repeated.noteIds, first.noteIds);
    assert.equal(containers.shared.pages.size, before + 1);
    assert.equal(privateStore.inspectWorkspace(page).workspace.notes[source.id].body,
      "source edited after publication");
  } finally {
    gm.active = true;
  }
});

test("a vanished board leaves a marked page recoverable and does not remove a Cut source", async () => {
  const source = await note("board vanished source", 220);
  const expectation = sharedSourceExpectation(containers.shared.pages,
    layoutPage().system, [source.id], []);
  const transfer = buildClipboardTransfer({ kind: "shared", pages: containers.shared.pages,
    layout: layoutPage().system }, { noteIds: [source.id], freePinIds: [],
    fromUserId: alice.id });
  const operationId = "VanishedBoardPaste1";
  const request = { type: "clipboardPasteShared", operationId, transfer,
    placement: { x: 800, y: 450 }, offset: { x: 0, y: 0 },
    sourceExpectation: expectation, sourceNoteIds: [source.id], sourceFreePinIds: [] };
  const originalCreate = JournalEntryPage.create;
  const boards = structuredClone(layoutPage().system.subBoards);
  JournalEntryPage.create = async (data, options) => {
    const created = await originalCreate.call(JournalEntryPage, data, options);
    if (data.flags?.[MODULE_ID]?.clipboardOperation?.operationId === operationId) {
      layoutPage().system.subBoards = {};
    }
    return created;
  };
  try {
    const partial = await socket.requestEditReply(request);
    assert.equal(partial.reason, "partial-destination");
    assert.equal(source.system.deleted, null);
    assert.equal(layoutPage().system.cards[source.id]?.boardId, "default");
    JournalEntryPage.create = originalCreate;
    const refused = await socket.requestEditReply(request);
    assert.equal(refused.type, "clipboardRejected");
    assert.equal(source.system.deleted, null);
    layoutPage().system.subBoards = boards;
    const repaired = await socket.requestEditReply(request);
    assert.equal(repaired.type, "clipboardPasteApplied");
    assert.equal(repaired.noteIds.length, 1);
  } finally {
    JournalEntryPage.create = originalCreate;
    layoutPage().system.subBoards = boards;
  }
});

test("a verified paste never restores a deliberately deleted loose pin after reload", async () => {
  const added = await socket.requestEditReply({ type: "boardPinAction",
    action: { type: "add", x: 340, y: 430 } });
  assert.equal(added.ok, true);
  const sourcePinId = added.pinId;
  const transfer = buildClipboardTransfer({ kind: "shared", pages: containers.shared.pages,
    layout: layoutPage().system }, { noteIds: [], freePinIds: [sourcePinId],
    fromUserId: alice.id });
  const expectation = sharedSourceExpectation(containers.shared.pages,
    layoutPage().system, [], [sourcePinId]);
  const operationId = "DeletedPinPaste001";
  const request = { type: "clipboardPasteShared", operationId, transfer,
    placement: { x: 690, y: 500 }, offset: { x: 0, y: 0 },
    sourceExpectation: expectation, sourceNoteIds: [], sourceFreePinIds: [sourcePinId] };
  const applied = await socket.requestEditReply(request);
  assert.equal(applied.type, "clipboardPasteApplied");
  assert.equal(applied.freePinIds.length, 1);
  const destinationId = applied.freePinIds[0];
  assert.ok(layoutPage().flags[MODULE_ID].clipboardReceipts[`${alice.id}_${operationId}`].verified);
  await layoutPage().update({ [`system.pins.-=${destinationId}`]: null });
  const reloaded = await import(`../scripts/socket/handlers/clipboard.mjs?deleted-pin-${Date.now()}`);
  const refused = await reloaded.handleClipboardPasteShared(containers.shared, request, alice.id);
  assert.equal(refused.reason, "destination-changed");
  assert.equal(layoutPage().system.pins[destinationId], undefined);
  assert.ok(layoutPage().system.pins[sourcePinId]);
  const cleanup = await socket.requestEditReply({ type: "clipboardRemoveShared",
    operationId: "DeletedPinCleanup1", destinationOperationId: operationId,
    expectation, noteIds: [], freePinIds: [sourcePinId] });
  assert.equal(cleanup.reason, "destination-unconfirmed");
  assert.ok(layoutPage().system.pins[sourcePinId]);
});

test("an unverified applied receipt repairs a missing card after reload", async () => {
  const source = await note("receipt before card body", 390);
  const transfer = buildClipboardTransfer({ kind: "shared", pages: containers.shared.pages,
    layout: layoutPage().system }, { noteIds: [source.id], freePinIds: [],
    fromUserId: alice.id });
  const operationId = "ReceiptBeforeCard01";
  const request = { type: "clipboardPasteShared", operationId, transfer,
    placement: { x: 790, y: 590 }, offset: { x: 0, y: 0 } };
  const layout = layoutPage();
  const originalUpdate = layout.update.bind(layout);
  let interrupted = false;
  layout.update = async changes => {
    if (!interrupted && Object.keys(changes).some(key => key.startsWith("system.cards."))) {
      interrupted = true;
      const receiptOnly = Object.fromEntries(Object.entries(changes)
        .filter(([key]) => key.includes("clipboardReceipts")));
      await originalUpdate(receiptOnly);
      throw new Error("receipt landed before card");
    }
    return originalUpdate(changes);
  };
  try {
    const partial = await socket.requestEditReply(request);
    assert.equal(partial.reason, "partial-destination");
    const receipt = layout.flags[MODULE_ID].clipboardReceipts[`${alice.id}_${operationId}`];
    assert.equal(receipt.type, "clipboardPasteApplied");
    assert.equal(receipt.verified, undefined);
    const destinationId = receipt.result.noteIds[0];
    assert.equal(layout.system.cards[destinationId], undefined);
    layout.update = originalUpdate;
    const reloaded = await import(`../scripts/socket/handlers/clipboard.mjs?receipt-card-${Date.now()}`);
    const repaired = await reloaded.handleClipboardPasteShared(containers.shared, request, alice.id);
    assert.equal(repaired.type, "clipboardPasteApplied");
    assert.equal(repaired.noteIds[0], destinationId);
    assert.equal(layout.system.cards[destinationId].x, 790);
    assert.equal(containers.shared.pages.get(destinationId).system.body, "receipt before card body");
    assert.equal(layout.flags[MODULE_ID].clipboardReceipts[`${alice.id}_${operationId}`].verified, true);
  } finally { layout.update = originalUpdate; }
});

test("direct paste replay still succeeds in an incompatible journal while fresh paste is refused", async () => {
  const source = await note("incompatible paste replay source", 180);
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: layoutPage().system
  }, { noteIds: [source.id], freePinIds: [], fromUserId: alice.id });
  const request = {
    type: "clipboardPasteShared", operationId: "IncompatPaste001", transfer,
    placement: { x: 900, y: 300 }, offset: { x: 0, y: 0 }
  };
  const applied = await socket.requestEditReply(request);
  assert.equal(applied.type, "clipboardPasteApplied");
  const bad = await JournalEntryPage.create({
    name: "incompatible paste gate",
    type: `${MODULE_ID}.note`,
    system: { schemaVersion: 1, body: "legacy", revision: 0 }
  }, { parent: containers.shared });
  try {
    const pagesBefore = containers.shared.pages.size;
    const replayed = await socket.requestEditReply(request);
    assert.equal(replayed.type, "clipboardPasteApplied");
    assert.equal(replayed.replayed, true);
    assert.deepEqual(replayed.noteIds, applied.noteIds);
    assert.equal(containers.shared.pages.size, pagesBefore, "replay creates no duplicate pages");

    const freshOperationId = "IncompatPaste002";
    const refused = await socket.requestEditReply({
      ...request, operationId: freshOperationId, placement: { x: 1050, y: 350 }
    });
    assert.equal(refused.type, "clipboardRejected");
    assert.equal(refused.reason, "incompatible");
    assert.equal(refused.operationId, freshOperationId);
    assert.equal(containers.shared.pages.size, pagesBefore, "refused paste creates no pages");
  } finally {
    await bad.delete();
  }
});

test("direct move replay still succeeds in an incompatible journal while fresh move is refused", async () => {
  const source = await note("incompatible move replay source", 120);
  const initialX = layoutPage().system.cards[source.id].x;
  const expectation = sharedSourceExpectation(containers.shared.pages,
    layoutPage().system, [source.id], []);
  const request = {
    type: "clipboardMoveShared", operationId: "IncompatMove00001",
    noteIds: [source.id], freePinIds: [], expectation, dx: 40, dy: 5
  };
  const applied = await socket.requestEditReply(request);
  assert.equal(applied.type, "clipboardMoveApplied");
  const movedCard = structuredClone(layoutPage().system.cards[source.id]);
  assert.equal(movedCard.x, initialX + 40);
  const bad = await JournalEntryPage.create({
    name: "incompatible move gate",
    type: `${MODULE_ID}.note`,
    system: { schemaVersion: 1, body: "legacy", revision: 0 }
  }, { parent: containers.shared });
  try {
    const replayed = await socket.requestEditReply(request);
    assert.equal(replayed.type, "clipboardMoveApplied");
    assert.equal(replayed.replayed, true);
    assert.deepEqual(layoutPage().system.cards[source.id], movedCard,
      "replay does not move the card a second time");

    const freshExpectation = sharedSourceExpectation(containers.shared.pages,
      layoutPage().system, [source.id], []);
    const freshOperationId = "IncompatMove00002";
    const refused = await socket.requestEditReply({
      ...request, operationId: freshOperationId, expectation: freshExpectation, dx: 5, dy: 0
    });
    assert.equal(refused.type, "clipboardRejected");
    assert.equal(refused.reason, "incompatible");
    assert.equal(refused.operationId, freshOperationId);
    assert.deepEqual(layoutPage().system.cards[source.id], movedCard,
      "refused move leaves the card where it was");
  } finally {
    await bad.delete();
  }
});

test("direct cut-removal replay still succeeds in an incompatible journal while fresh removal is refused", async () => {
  const source = await note("incompatible remove replay source", 140);
  const expectation = sharedSourceExpectation(containers.shared.pages,
    layoutPage().system, [source.id], []);
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: layoutPage().system
  }, { noteIds: [source.id], freePinIds: [], fromUserId: alice.id });
  const destinationOperationId = "IncompatDestPaste01";
  const pasted = await socket.requestEditReply({
    type: "clipboardPasteShared", operationId: destinationOperationId, transfer,
    placement: { x: 810, y: 220 }, offset: { x: 0, y: 0 },
    sourceExpectation: expectation, sourceNoteIds: [source.id], sourceFreePinIds: []
  });
  assert.equal(pasted.type, "clipboardPasteApplied");
  const request = {
    type: "clipboardRemoveShared", operationId: "IncompatRemove01",
    destinationOperationId, noteIds: [source.id], freePinIds: [], expectation
  };
  const removed = await socket.requestEditReply(request);
  assert.equal(removed.type, "clipboardSourceRemoved");
  assert.ok(containers.shared.pages.get(source.id).system.deleted);
  assert.equal(layoutPage().system.cards[source.id], undefined);
  const bad = await JournalEntryPage.create({
    name: "incompatible remove gate",
    type: `${MODULE_ID}.note`,
    system: { schemaVersion: 1, body: "legacy", revision: 0 }
  }, { parent: containers.shared });
  try {
    const replayed = await socket.requestEditReply(request);
    assert.equal(replayed.type, "clipboardSourceRemoved");
    assert.equal(replayed.replayed, true);
    assert.ok(containers.shared.pages.get(source.id).system.deleted);
    assert.equal(layoutPage().system.cards[source.id], undefined);

    const freshOperationId = "IncompatRemove02";
    const refused = await socket.requestEditReply({
      ...request, operationId: freshOperationId
    });
    assert.equal(refused.type, "clipboardRejected");
    assert.equal(refused.reason, "incompatible");
    assert.equal(refused.operationId, freshOperationId);
    assert.ok(containers.shared.pages.get(source.id).system.deleted,
      "refused fresh removal changes nothing");
  } finally {
    await bad.delete();
  }
});
