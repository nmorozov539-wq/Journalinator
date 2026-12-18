import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const gm = makeUser("ClipboardServer1", { isGM: true });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
const { buildClipboardTransfer } = await import("../scripts/private-transfer.mjs");
const { sharedSourceExpectation, expectationIds } = await import("../scripts/clipboard-model.mjs");
const {
  handleClipboardPasteShared, handleClipboardMoveShared, handleClipboardRemoveShared,
  handleClipboardStatus, handleClipboardValidateSource
} = await import("../scripts/socket/handlers/clipboard.mjs");
const { layoutPage } = await import("../scripts/socket/core.mjs");

async function note(body) {
  return JournalEntryPage.create({
    name: `server-${foundry.utils.randomID()}`,
    type: "fvtt-journalinator.note",
    system: { body, authorId: gm.id }
  }, { parent: containers.shared });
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
  const status = handleClipboardStatus(containers.shared, {
    requestId: "req-3", operationId
  }, gm.id);
  assert.equal(status.found, true);
  assert.equal(status.result.type, "clipboardPasteApplied");

  const expectSource = () => sharedSourceExpectation(
    containers.shared.pages, layoutPage(containers.shared).system,
    [source.id], ["freeOne"]
  );
  const beforeMove = expectSource();
  const validation = handleClipboardValidateSource(containers.shared, {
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
  const removed = await handleClipboardRemoveShared(containers.shared, {
    requestId: "req-6", operationId: "removeOperation01",
    expectation: beforeRemove, noteIds: [source.id], freePinIds: ["freeOne"]
  }, gm.id);
  assert.equal(removed.type, "clipboardSourceRemoved");
  assert.ok(containers.shared.pages.get(source.id).system.deleted);
  assert.equal(layoutPage(containers.shared).system.cards[source.id], undefined);
  assert.equal(layoutPage(containers.shared).system.pins.freeOne, undefined);
  assert.equal(layoutPage(containers.shared).system.pinLinks.edge, undefined);
  assert.ok(containers.shared.pages.get(other.id), "unselected notes stay");
  assert.ok(containers.shared.pages.get(pastedId), "destination copy stays");

  const replayRemove = await handleClipboardRemoveShared(containers.shared, {
    requestId: "req-7", operationId: "removeOperation01",
    expectation: beforeRemove, noteIds: [source.id], freePinIds: ["freeOne"]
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

test("R2 failed shared cleanup rollback restores every earlier note's deletion field, links and cards", async () => {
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
  const before = sharedSourceExpectation(
    containers.shared.pages, layoutPage(containers.shared).system, [a.id, b.id], []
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
  try {
    const result = await handleClipboardRemoveShared(containers.shared, {
      requestId: "rollback-ok", operationId: "rollbackOperation1",
      expectation: before, noteIds: [a.id, b.id], freePinIds: []
    }, gm.id);
    assert.equal(result.type, "clipboardRejected");
    assert.equal(result.reason, "write-failed");
  } finally {
    b.update = originalUpdate;
  }
  assert.equal(containers.shared.pages.get(a.id).system.deleted ?? null, null,
    "the first successfully deleted note is restored");
  assert.equal(containers.shared.pages.get(b.id).system.deleted ?? null, null);
  const layout = layoutPage(containers.shared).system;
  assert.ok(layout.cards[a.id], "the first note card is restored");
  assert.ok(layout.cards[b.id], "the second note card is restored");
  assert.deepEqual(containers.shared.pages.get(a.id).system.links, [link],
    "note links are restored with the deletion fields");
});

test("R2 rollback failure is reported honestly while persisted state stays inspectable", async () => {
  const a = await note("# Rollback fail A");
  const b = await note("# Rollback fail B");
  await containers.shared.pages.get(containers.ids.layoutPage).update({
    "system.cards": {
      [a.id]: { x: 20, y: 20, anchors: { main: { kind: "main", x: 0.5, y: 0 } } },
      [b.id]: { x: 300, y: 20, anchors: { main: { kind: "main", x: 0.5, y: 0 } } }
    },
    "system.pins": {}, "system.pinLinks": {}, "system.labels": {}
  });
  const before = sharedSourceExpectation(
    containers.shared.pages, layoutPage(containers.shared).system, [a.id, b.id], []
  );
  const originalA = a.update.bind(a);
  const originalB = b.update.bind(b);
  let aDeletionWrites = 0;
  a.update = async changes => {
    if (Object.hasOwn(changes, "system.deleted")) {
      aDeletionWrites += 1;
      if (aDeletionWrites > 1) throw new Error("injected rollback failure on first note");
    }
    return originalA(changes);
  };
  b.update = async changes => {
    if (Object.hasOwn(changes, "system.deleted")) throw new Error("injected second note deletion failure");
    return originalB(changes);
  };
  try {
    const result = await handleClipboardRemoveShared(containers.shared, {
      requestId: "rollback-fail", operationId: "rollbackOperation2",
      expectation: before, noteIds: [a.id, b.id], freePinIds: []
    }, gm.id);
    assert.equal(result.type, "clipboardRejected");
    assert.equal(result.reason, "write-failed");
  } finally {
    a.update = originalA;
    b.update = originalB;
  }
  assert.ok(containers.shared.pages.get(a.id).system.deleted,
    "a failed rollback leaves the earlier deletion observable rather than claiming success");
  assert.equal(containers.shared.pages.get(b.id).system.deleted ?? null, null);
  const layout = layoutPage(containers.shared).system;
  assert.ok(layout.cards[a.id] && layout.cards[b.id], "layout rollback still restores cards");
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
  const operationId = "freePinPaste0001";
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
  const moved = await handleClipboardMoveShared(containers.shared, {
    requestId: "free-pin-move", operationId: "freePinMove00001",
    expectation, noteIds: [], freePinIds: [freeOne, freeTwo], dx: 10, dy: 20
  }, gm.id);
  assert.equal(moved.type, "clipboardMoveApplied");
  assert.equal(layoutPage(containers.shared).system.pins[freeOne].x, 50);
  assert.equal(layoutPage(containers.shared).system.pins[freeOne].y, 80);

  const undo = await requestEditReply({ type: "canvasHistory", direction: "undo" });
  assert.equal(undo, true);
  const afterUndo = layoutPage(containers.shared).system;
  assert.ok(!pasted.freePinIds.some(id => afterUndo.pins[id]),
    "one Undo removes the pasted free-pin bundle");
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
  const originals = new Map([a, b, c, d, e].map(page => [page.id, structuredClone(page.system.links ?? [])]));
  const expectation = sharedSourceExpectation(
    containers.shared.pages, layoutPage(containers.shared).system, [a.id], []
  );
  const { initializeAuthority, grantLease, releaseLease } = await import("../scripts/edit-session.mjs");
  initializeAuthority();
  const locked = grantLease({
    noteId: e.id, userId: gm.id, userName: gm.name, clientSessionId: "unrelated-lock-session",
    revision: 0
  });
  assert.ok(locked.lease);
  const { requestEditReply } = await import("../scripts/socket.mjs");
  try {
    const reply = await requestEditReply({
      type: "clipboardRemoveShared", operationId: "cleanupUnrelatedGraph1",
      expectation, noteIds: [a.id], freePinIds: []
    });
    assert.equal(reply.type, "clipboardSourceRemoved");
    assert.ok(containers.shared.pages.get(a.id).system.deleted);
    assert.deepEqual(containers.shared.pages.get(b.id).system.links, originals.get(b.id),
      "an unrelated thread keeps every field, including its route waypoint");
    assert.deepEqual(containers.shared.pages.get(e.id).system.links, originals.get(e.id),
      "the locked unrelated note is not rewritten or required for the lock plan");
    assert.deepEqual(containers.shared.pages.get(a.id).system.links, originals.get(a.id),
      "soft-deleted source threads remain stored for Undo/restore");
    const expectedD = structuredClone(originals.get(d.id));
    expectedD[0].routeAnchors = [{ noteId: e.id, anchorId: "main" }];
    assert.deepEqual(containers.shared.pages.get(d.id).system.links, expectedD,
      "only the waypoint owned by the cut note is removed; the thread itself is preserved");
    for (const page of [a, b, d, e]) {
      for (const link of page.system.links ?? []) {
        assert.equal(typeof link.id, "string", "no malformed thread survives cleanup");
        assert.equal(typeof link.targetId, "string");
      }
    }

    releaseLease(locked.lease, "cleanup complete");
    assert.equal(await requestEditReply({ type: "canvasHistory", direction: "undo" }), true);
    assert.equal(containers.shared.pages.get(a.id).system.deleted ?? null, null);
    for (const page of [a, b, d, e]) {
      assert.deepEqual(page.system.links, originals.get(page.id),
        "Undo restores every thread and waypoint exactly");
    }
  } finally {
    releaseLease(locked.lease, "test cleanup");
  }
});
