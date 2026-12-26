import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const gm = makeUser("ClipboardServer1", { isGM: true });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
const { buildClipboardTransfer } = await import("../scripts/private-transfer.mjs");
const { sharedSourceExpectation, expectationIds } = await import("../scripts/clipboard-model.mjs");
const {
  handleClipboardPasteShared, handleClipboardMoveShared, handleClipboardRemoveShared,
  handleClipboardStatus, handleClipboardValidateSource
} = await import("../scripts/socket/handlers/clipboard.mjs");
const { readLinks } = await import("../scripts/board/link-store.mjs");
const { layoutPage } = await import("../scripts/socket/core.mjs");

async function note(body) {
  return JournalEntryPage.create({
    name: `server-${foundry.utils.randomID()}`,
    type: "fvtt-journalinator.note",
    system: { body, authorId: gm.id }
  }, { parent: containers.shared });
}

async function primeCutDestination(shared, noteIds, freePinIds = []) {
  const layoutSystem = layoutPage(shared).system;
  const expectation = sharedSourceExpectation(shared.pages, layoutSystem, noteIds, freePinIds);
  const transfer = buildClipboardTransfer({ kind: "shared", pages: shared.pages, layout: layoutSystem },
    { noteIds, freePinIds, fromUserId: gm.id });
  const destinationOperationId = `CutDest${foundry.utils.randomID()}`;
  const pasted = await handleClipboardPasteShared(shared, {
    requestId: "prime-cut-destination", operationId: destinationOperationId, transfer,
    placement: { x: 3000, y: 2000 }, offset: { x: 0, y: 0 },
    sourceExpectation: expectation, sourceNoteIds: noteIds, sourceFreePinIds: freePinIds
  }, gm.id);
  assert.equal(pasted.type, "clipboardPasteApplied");
  return { expectation, destinationOperationId };
}

test("confirmed shared clipboard paste is idempotent, movable and removable as one graph", async () => {
  const source = await note("# Source\n\nMove me");
  const other = await note("# Other\n\nStay");
  const cards = {
    [source.id]: { x: 100, y: 100, rotation: 0, sizing: { mode: "manual", width: 200, minHeight: 120 },
      anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } } },
    [other.id]: { x: 400, y: 100, rotation: 0, sizing: { mode: "manual", width: 200, minHeight: 120 },
      anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } } }
  };
  const pins = {
    attached: { noteId: source.id, x: 0.25, y: 0.5, isDefault: false },
    freeOne: { noteId: "", x: 900, y: 500, isDefault: false }
  };
  const pinLinks = {
    edge: { source: `n:${source.id}:main`, target: "p:freeOne", color: "#123456" }
  };
  await containers.shared.pages.get(containers.ids.layoutPage).update({
    "system.cards": cards, "system.pins": pins, "system.pinLinks": pinLinks, "system.labels": {}
  });

  const layout = layoutPage(containers.shared).system;
  const transfer = buildClipboardTransfer({ kind: "shared", pages: containers.shared.pages, layout },
    { noteIds: [source.id], freePinIds: ["freeOne"], fromUserId: gm.id });
  const operationId = "pasteOperation001";
  const pasted = await handleClipboardPasteShared(containers.shared, {
    requestId: "req-1", operationId, transfer,
    placement: { x: 2000, y: 1500 }, offset: { x: 0, y: 0 }
  }, gm.id);
  assert.equal(pasted.type, "clipboardPasteApplied");
  assert.equal(pasted.noteIds.length, 1);
  assert.equal(pasted.freePinIds.length, 1);
  const pastedId = pasted.noteIds[0];
  assert.notEqual(pastedId, source.id);
  assert.equal(containers.shared.pages.get(pastedId).system.body, "# Source\n\nMove me");
  assert.ok(layoutPage(containers.shared).system.cards[pastedId]);
  assert.ok(layoutPage(containers.shared).system.pins[pasted.freePinIds[0]]);

  const pagesBeforeReplay = containers.shared.pages.size;
  const replayed = await handleClipboardPasteShared(containers.shared, {
    requestId: "req-2", operationId, transfer,
    placement: { x: 2000, y: 1500 }, offset: { x: 0, y: 0 }
  }, gm.id);
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.noteIds[0], pastedId);
  assert.equal(containers.shared.pages.size, pagesBeforeReplay, "replay never allocates a second bundle");
  const status = await handleClipboardStatus(containers.shared, {
    requestId: "req-3", operationId
  }, gm.id);
  assert.equal(status.found, true);
  assert.equal(status.result.type, "clipboardPasteApplied");

  const expectSource = () => sharedSourceExpectation(
    containers.shared.pages, layoutPage(containers.shared).system,
    [source.id], ["freeOne"]
  );
  const beforeMove = expectSource();
  const validation = await handleClipboardValidateSource(containers.shared, {
    requestId: "req-4", expectation: beforeMove, noteIds: [source.id], freePinIds: ["freeOne"]
  }, gm.id);
  assert.equal(validation.valid, true);

  const moved = await handleClipboardMoveShared(containers.shared, {
    requestId: "req-5", operationId: "moveOperation0001",
    expectation: beforeMove, noteIds: [source.id], freePinIds: ["freeOne"], dx: 50, dy: 30
  }, gm.id);
  assert.equal(moved.type, "clipboardMoveApplied");
  assert.equal(layoutPage(containers.shared).system.cards[source.id].x, 150);
  assert.equal(layoutPage(containers.shared).system.cards[source.id].y, 130);
  assert.equal(layoutPage(containers.shared).system.pins.freeOne.x, 950);
  assert.equal(layoutPage(containers.shared).system.pins.freeOne.y, 530);
  assert.equal(layoutPage(containers.shared).system.cards[other.id].x, 400, "external objects do not move");

  const beforeRemove = expectSource();
  const cutTransfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: layoutPage(containers.shared).system
  }, { noteIds: [source.id], freePinIds: ["freeOne"], fromUserId: gm.id });
  const cutDestinationOperationId = "cutPasteOperation1";
  const cutPasted = await handleClipboardPasteShared(containers.shared, {
    requestId: "req-5b", operationId: cutDestinationOperationId,
    transfer: cutTransfer, placement: { x: 2500, y: 1800 }, offset: { x: 0, y: 0 },
    sourceExpectation: beforeRemove, sourceNoteIds: [source.id], sourceFreePinIds: ["freeOne"]
  }, gm.id);
  assert.equal(cutPasted.type, "clipboardPasteApplied");
  const removal = {
    requestId: "req-6", operationId: "removeOperation01",
    destinationOperationId: cutDestinationOperationId,
    expectation: beforeRemove, noteIds: [source.id], freePinIds: ["freeOne"]
  };
  const removed = await handleClipboardRemoveShared(containers.shared, removal, gm.id);
  assert.equal(removed.type, "clipboardSourceRemoved");
  assert.ok(containers.shared.pages.get(source.id).system.deleted);
  assert.equal(layoutPage(containers.shared).system.cards[source.id], undefined);
  assert.equal(layoutPage(containers.shared).system.pins.freeOne, undefined);
  assert.equal(layoutPage(containers.shared).system.pinLinks.edge, undefined);
  assert.ok(containers.shared.pages.get(other.id), "unselected notes stay");
  assert.ok(containers.shared.pages.get(pastedId), "destination copy stays");

  const replayRemove = await handleClipboardRemoveShared(containers.shared, {
    ...removal, requestId: "req-7"
  }, gm.id);
  assert.equal(replayRemove.replayed, true, "source cleanup can only run once");
});

test("stale and locked Cut sources are rejected before any destination write", async () => {
  const source = await note("# Stale");
  const layout = layoutPage(containers.shared).system;
  await containers.shared.pages.get(containers.ids.layoutPage).update({
    "system.cards": {
      ...(layout.cards ?? {}),
      [source.id]: { x: 10, y: 10, anchors: { main: { kind: "main", x: 0.5, y: 0 } } }
    }
  });
  const currentLayout = layoutPage(containers.shared).system;
  const expectation = sharedSourceExpectation(containers.shared.pages, currentLayout, [source.id], []);
  const ids = expectationIds(expectation);
  await containers.shared.pages.get(source.id).update({ "system.body": "# Changed after Cut" });
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: currentLayout
  }, { noteIds: [source.id], fromUserId: gm.id });
  const beforePages = containers.shared.pages.size;
  const rejected = await handleClipboardPasteShared(containers.shared, {
    requestId: "req-stale", operationId: "staleOperation01", transfer,
    placement: { x: 100, y: 100 }, offset: { x: 0, y: 0 },
    sourceExpectation: expectation, sourceNoteIds: ids.noteIds, sourceFreePinIds: ids.freePinIds
  }, gm.id);
  assert.equal(rejected.type, "clipboardRejected");
  assert.equal(rejected.reason, "stale-source");
  assert.equal(containers.shared.pages.size, beforePages, "stale Cut creates no destination pages");
});

test("R2 failed shared cleanup rejects honestly and a retry restores no broad snapshot", async () => {
  const a = await note("# Rollback A");
  const b = await note("# Rollback B");
  await containers.shared.pages.get(containers.ids.layoutPage).update({
    "system.cards": {
      [a.id]: { x: 20, y: 20, anchors: { main: { kind: "main", x: 0.5, y: 0 } } },
      [b.id]: { x: 300, y: 20, anchors: { main: { kind: "main", x: 0.5, y: 0 } } }
    },
    "system.pins": {}, "system.pinLinks": {}, "system.labels": {}
  });
  const link = { id: "rollbackLink", targetId: b.id, sourceAnchorId: "main", targetAnchorId: "main" };
  await containers.shared.pages.get(a.id).update({ "system.links": [link] });
  const { expectation, destinationOperationId } = await primeCutDestination(
    containers.shared, [a.id, b.id], []
  );
  const originalUpdate = b.update.bind(b);
  let failed = false;
  b.update = async changes => {
    if (Object.hasOwn(changes, "system.deleted") && !failed) {
      failed = true;
      throw new Error("injected second note deletion failure");
    }
    return originalUpdate(changes);
  };
  const request = {
    requestId: "rollback-ok", operationId: "rollbackOperation1",
    destinationOperationId, expectation, noteIds: [a.id, b.id], freePinIds: []
  };
  let result;
  try {
    result = await handleClipboardRemoveShared(containers.shared, request, gm.id);
  } finally {
    b.update = originalUpdate;
  }
  assert.equal(result.type, "clipboardRejected");
  assert.equal(result.reason, "partial-source");
  const retried = await handleClipboardRemoveShared(containers.shared, request, gm.id);
  assert.equal(retried.type, "clipboardSourceRemoved");
  assert.ok(containers.shared.pages.get(a.id).system.deleted);
  assert.ok(containers.shared.pages.get(b.id).system.deleted);
  const layout = layoutPage(containers.shared).system;
  assert.equal(layout.cards[a.id], undefined);
  assert.equal(layout.cards[b.id], undefined);
  assert.deepEqual(containers.shared.pages.get(a.id).system.links, [link],
    "soft-deleted source links stay stored for Undo/restore");
});

test("R2 repeated cleanup failures are reported honestly and retry completes", async () => {
  const a = await note("# Rollback fail A");
  const b = await note("# Rollback fail B");
  await containers.shared.pages.get(containers.ids.layoutPage).update({
    "system.cards": {
      [a.id]: { x: 20, y: 20, anchors: { main: { kind: "main", x: 0.5, y: 0 } } },
      [b.id]: { x: 300, y: 20, anchors: { main: { kind: "main", x: 0.5, y: 0 } } }
    },
    "system.pins": {}, "system.pinLinks": {}, "system.labels": {}
  });
  const { expectation, destinationOperationId } = await primeCutDestination(
    containers.shared, [a.id, b.id], []
  );
  const originalB = b.update.bind(b);
  b.update = async changes => {
    if (Object.hasOwn(changes, "system.deleted")) throw new Error("injected repeated deletion failure");
    return originalB(changes);
  };
  const request = {
    requestId: "rollback-fail", operationId: "rollbackOperation2",
    destinationOperationId, expectation, noteIds: [a.id, b.id], freePinIds: []
  };
  let first;
  let second;
  try {
    first = await handleClipboardRemoveShared(containers.shared, request, gm.id);
    second = await handleClipboardRemoveShared(containers.shared, request, gm.id);
  } finally {
    b.update = originalB;
  }
  assert.equal(first.type, "clipboardRejected");
  assert.equal(second.type, "clipboardRejected");
  assert.equal(first.reason, "partial-source");
  assert.equal(second.reason, "partial-source");
  assert.equal(containers.shared.pages.get(b.id).system.deleted ?? null, null,
    "the failed second source deletion remains live and inspectable");
  assert.ok(layoutPage(containers.shared).system.cards[b.id],
    "the failed source card remains available for retry");
  const retried = await handleClipboardRemoveShared(containers.shared, request, gm.id);
  assert.equal(retried.type, "clipboardSourceRemoved");
  assert.ok(containers.shared.pages.get(a.id).system.deleted);
  assert.ok(containers.shared.pages.get(b.id).system.deleted);
  assert.equal(layoutPage(containers.shared).system.cards[a.id], undefined);
  assert.equal(layoutPage(containers.shared).system.cards[b.id], undefined);
});

test("R5 free-pin-only bundles paste, replay, move and Undo on the shared canvas", async () => {
  const freeOne = `freeA${foundry.utils.randomID()}`;
  const freeTwo = `freeB${foundry.utils.randomID()}`;
  await containers.shared.pages.get(containers.ids.layoutPage).update({
    "system.cards": {}, "system.labels": {},
    "system.pins": {
      [freeOne]: { noteId: "", x: 40, y: 60, isDefault: false },
      [freeTwo]: { noteId: "", x: 260, y: 60, isDefault: false }
    },
    "system.pinLinks": {
      freeWire: { source: `p:${freeOne}`, target: `p:${freeTwo}`, color: "#234567" }
    }
  });
  const layout = layoutPage(containers.shared).system;
  const transfer = buildClipboardTransfer({ kind: "shared", pages: containers.shared.pages, layout },
    { noteIds: [], freePinIds: [freeOne, freeTwo], fromUserId: gm.id });
  assert.equal(transfer.notes.length, 0);
  assert.equal(Object.keys(transfer.freePins).length, 2);

  const beforePins = Object.keys(layoutPage(containers.shared).system.pins).length;
  const { requestEditReply } = await import("../scripts/socket.mjs");
  const { clearDirectHistory, replayDirectHistory } = await import("../scripts/direct-history.mjs");
  const operationId = "freePinPaste0001";
  clearDirectHistory({ userId: gm.id, shared: containers.shared });
  const pasted = await requestEditReply({
    type: "clipboardPasteShared", operationId, transfer,
    placement: { x: 800, y: 600 }, offset: { x: 0, y: 0 }
  });
  assert.equal(pasted.type, "clipboardPasteApplied");
  assert.equal(pasted.noteIds.length, 0);
  assert.equal(pasted.freePinIds.length, 2);
  const currentLayout = layoutPage(containers.shared).system;
  assert.ok(pasted.freePinIds.every(id => currentLayout.pins[id]));
  const newFreeLink = Object.values(currentLayout.pinLinks)
    .find(link => pasted.freePinIds.every(id => [link.source, link.target].includes(`p:${id}`)));
  assert.ok(newFreeLink, "the internal free-pin thread is copied");

  const replay = await requestEditReply({
    type: "clipboardPasteShared", operationId, transfer,
    placement: { x: 800, y: 600 }, offset: { x: 0, y: 0 }
  });
  assert.equal(replay.replayed, true);
  const retarget = await requestEditReply({
    type: "clipboardPasteShared", operationId, transfer,
    placement: { x: 900, y: 700 }, offset: { x: 24, y: 24 }
  });
  assert.equal(retarget.reason, "operation-conflict");
  assert.deepEqual(replay.freePinIds, pasted.freePinIds, "idempotent bundle ids");
  assert.equal(Object.keys(layoutPage(containers.shared).system.pins).length, beforePins + 2,
    "one pasted pair, never a second paste from replay");

  const expectation = sharedSourceExpectation(
    containers.shared.pages, layoutPage(containers.shared).system,
    [], [freeOne, freeTwo]
  );
  const moved = await requestEditReply({
    type: "clipboardMoveShared", operationId: "freePinMove00001",
    expectation, noteIds: [], freePinIds: [freeOne, freeTwo], dx: 10, dy: 20
  });
  assert.equal(moved.type, "clipboardMoveApplied");
  assert.equal(layoutPage(containers.shared).system.pins[freeOne].x, 50);
  assert.equal(layoutPage(containers.shared).system.pins[freeOne].y, 80);

  const replayUndo = direction => replayDirectHistory(direction, {
    userId: gm.id, shared: containers.shared, notify: () => {}
  });
  assert.equal(await replayUndo("undo"), true);
  assert.equal(layoutPage(containers.shared).system.pins[freeOne].x, 40,
    "the first Undo restores the moved source pins");
  assert.equal(layoutPage(containers.shared).system.pins[freeOne].y, 60);
  assert.equal(await replayUndo("undo"), true);
  const afterUndo = layoutPage(containers.shared).system;
  assert.ok(!pasted.freePinIds.some(id => afterUndo.pins[id]),
    "the next Undo removes the pasted free-pin bundle");
});

test("S1 successful Cut cleanup preserves complete unrelated threads and Undo restores the selected graph", async () => {
  const a = await note("# Cut source");
  const b = await note("# Unrelated B");
  const c = await note("# Unrelated C");
  const d = await note("# External D");
  const e = await note("# Locked E");
  await containers.shared.pages.get(containers.ids.layoutPage).update({
    "system.cards": Object.fromEntries([a, b, c, d, e].map((page, index) => [
      page.id, { x: index * 240, y: 20, anchors: { main: { kind: "main", x: 0.5, y: 0 } } }
    ])),
    "system.pins": {}, "system.pinLinks": {}, "system.labels": {}
  });
  const aLink = {
    id: "selectedInternal", targetId: b.id, sourceAnchorId: "main", targetAnchorId: "main",
    color: "#112233", material: "thread", thickness: 2, slack: 1, pattern: "solid", ends: "none",
    routeAnchors: [{ noteId: d.id, anchorId: "main" }]
  };
  const bLink = {
    id: "unrelatedThread1", targetId: c.id, sourceAnchorId: "main", targetAnchorId: "main",
    color: "#445566", material: "thread", thickness: 3, slack: 1, pattern: "solid", ends: "none",
    routeAnchors: [{ noteId: e.id, anchorId: "main" }]
  };
  const dLink = {
    id: "externalToA", targetId: a.id, sourceAnchorId: "main", targetAnchorId: "main",
    color: "#778899", material: "thread", thickness: 1, slack: 1, pattern: "solid", ends: "none",
    routeAnchors: [{ noteId: a.id, anchorId: "main" }, { noteId: e.id, anchorId: "main" }]
  };
  const eLink = {
    id: "unrelatedE", targetId: c.id, sourceAnchorId: "main", targetAnchorId: "main",
    color: "#abcdef", routeAnchors: []
  };
  await containers.shared.pages.get(a.id).update({ "system.links": [aLink] });
  await containers.shared.pages.get(b.id).update({ "system.links": [bLink] });
  await containers.shared.pages.get(d.id).update({ "system.links": [dLink] });
  await containers.shared.pages.get(e.id).update({ "system.links": [eLink] });
  for (const page of [a, b, d, e]) {
    const links = readLinks(page);
    await page.update({
      "system.links": [],
      "system.linkStorageVersion": 1,
      "system.linkMap": Object.fromEntries(links.map(link => [link.id, link])),
      "system.linkTombstones": {}
    });
  }
  const originals = new Map([a, b, c, d, e].map(page => [page.id, structuredClone(readLinks(page))]));
  const expectation = sharedSourceExpectation(
    containers.shared.pages, layoutPage(containers.shared).system, [a.id], []
  );
  const { initializeAuthority, grantLease, releaseLease } = await import("../scripts/edit-session.mjs");
  const { clearDirectHistory, replayDirectHistory } = await import("../scripts/direct-history.mjs");
  initializeAuthority();
  const locked = grantLease({
    noteId: e.id, userId: gm.id, userName: gm.name, clientSessionId: "unrelated-lock-session",
    revision: 0
  });
  assert.ok(locked.lease);
  const { requestEditReply } = await import("../scripts/socket.mjs");
  try {
    clearDirectHistory({ userId: gm.id, shared: containers.shared });
    const destinationOperationId = "cutS1Destination01";
    const cutTransfer = buildClipboardTransfer({
      kind: "shared", pages: containers.shared.pages, layout: layoutPage(containers.shared).system
    }, { noteIds: [a.id], freePinIds: [], fromUserId: gm.id });
    const cutPasted = await requestEditReply({
      type: "clipboardPasteShared", operationId: destinationOperationId,
      transfer: cutTransfer, placement: { x: 2200, y: 1400 }, offset: { x: 0, y: 0 },
      sourceExpectation: expectation, sourceNoteIds: [a.id], sourceFreePinIds: []
    });
    assert.equal(cutPasted.type, "clipboardPasteApplied");
    const reply = await requestEditReply({
      type: "clipboardRemoveShared", operationId: "cleanupUnrelatedGraph1",
      destinationOperationId, expectation, noteIds: [a.id], freePinIds: []
    });
    assert.equal(reply.type, "clipboardSourceRemoved");
    assert.ok(containers.shared.pages.get(a.id).system.deleted);
    assert.deepEqual(readLinks(containers.shared.pages.get(b.id)), originals.get(b.id),
      "an unrelated thread keeps every field, including its route waypoint");
    assert.deepEqual(readLinks(containers.shared.pages.get(e.id)), originals.get(e.id),
      "the locked unrelated note is not rewritten or required for the lock plan");
    assert.deepEqual(readLinks(containers.shared.pages.get(a.id)), originals.get(a.id),
      "soft-deleted source threads remain stored for Undo/restore");
    const expectedD = structuredClone(originals.get(d.id));
    expectedD[0].routeAnchors = [{ noteId: e.id, anchorId: "main" }];
    assert.deepEqual(readLinks(containers.shared.pages.get(d.id)), expectedD,
      "only the waypoint owned by the cut note is removed; the thread itself is preserved");
    for (const page of [a, b, d, e]) {
      for (const link of readLinks(page)) {
        assert.equal(typeof link.id, "string", "no malformed thread survives cleanup");
        assert.equal(typeof link.targetId, "string");
      }
    }

    releaseLease(locked.lease, "cleanup complete");
    let replayNotice = "";
    assert.equal(await replayDirectHistory("undo", {
      userId: gm.id, shared: containers.shared, notify: message => { replayNotice = message; }
    }), true, replayNotice);
    assert.equal(containers.shared.pages.get(a.id).system.deleted ?? null, null);
    for (const page of [a, b, d, e]) {
      assert.deepEqual(readLinks(page), originals.get(page.id),
        "Undo restores every thread and waypoint exactly");
    }
  } finally {
    releaseLease(locked.lease, "test cleanup");
  }
});
