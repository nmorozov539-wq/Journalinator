import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT, ownershipLevel } from "../scripts/store/write-mode.mjs";
import { buildClipboardTransfer, importPrivateTransfer } from "../scripts/private-transfer.mjs";
import { readLinks } from "../scripts/board/link-store.mjs";
import { sharedSourceExpectation, stableHash } from "../scripts/clipboard-model.mjs";
import { privateStore, emptyWorkspace } from "../scripts/store/private-store.mjs";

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
