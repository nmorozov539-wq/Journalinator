/**
 * Direct-mode pins/anchors contract.
 *
 * These tests exercise the handlers directly (the controller supplies the direct.mjs dispatch
 * patch separately). They pin the narrow write contract:
 * - one keyed anchor/pin/pin-link entry per change, never a whole map;
 * - different keys merge under simulated concurrency, same key is last-write-wins;
 * - malformed, trashed and missing endpoints reject without a write;
 * - a failed multi-key update reports applied/partial/rejected from observable state only and
 *   never restores a snapshot over unrelated keys;
 * - an unreferenced main pin toggles through keyed writes; referenced redistribution is gated.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { MODULE_ID } from "../scripts/store/write-mode.mjs";
import { readLinks } from "../scripts/board/link-store.mjs";
import { beginDirectHistory, clearDirectHistory, finishDirectHistory,
  replayDirectHistory } from "../scripts/direct-history.mjs";
import {
  DIRECT_MAIN_PIN_UNSUPPORTED, handleDirectAddCardAnchor, handleDirectBoardPinAction,
  handleDirectMoveCardAnchor, handleDirectRemoveCardAnchor, handleDirectSetMainPinEnabled
} from "../scripts/socket/direct-pins.mjs";

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const ATTACHMENT = {
  mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
};

async function makeNote(shared, name) {
  return JournalEntryPage.create({
    name,
    type: `${MODULE_ID}.note`,
    system: {
      schemaVersion: 2, body: `# ${name}`, revision: 0, layout: "plain", skin: SKIN,
      attachment: ATTACHMENT, links: [], authorId: "", createdAt: 0, updatedAt: 0,
      deleted: null, lastSave: null, saveClaims: {}
    }
  }, { parent: shared });
}

function addCard(layout, noteId, anchors = {}) {
  layout.system.cards[noteId] = {
    x: 0, y: 0, rotation: 0,
    anchors: {
      main: { kind: "main", x: 0.5, y: 0, createdBy: "" },
      ...anchors
    }
  };
}

async function setup() {
  const gm = makeUser("DirectPinGM00001", { isGM: true, name: "GM" });
  const alice = makeUser("DirectPinAlice01", { name: "Alice" });
  const env = installFoundry({ user: alice, users: [gm, alice] });
  const containers = await makeContainers(env);
  const shared = containers.shared;
  const layout = shared.pages.get(containers.ids.layoutPage);
  const note = await makeNote(shared, "pin-note-a");
  const noteB = await makeNote(shared, "pin-note-b");
  addCard(layout, note.id);
  addCard(layout, noteB.id);
  return { env, shared, layout, note, noteB, alice, gm };
}

/** Records every layout update payload without changing its behaviour. */
function trackWrites(layout) {
  const log = [];
  const original = layout.update.bind(layout);
  layout.update = async changes => {
    log.push(structuredClone(changes));
    return original(changes);
  };
  return { log, restore() { layout.update = original; } };
}

function addAnchor(shared, noteId, x, y, userId) {
  return handleDirectAddCardAnchor(shared, { noteId, kind: "minor", x, y }, userId);
}

function addPin(shared, x, y, userId) {
  return handleDirectBoardPinAction(shared, {
    action: { type: "add", noteId: "", x, y }
  }, userId);
}

function movePin(shared, pinId, x, y, userId) {
  return handleDirectBoardPinAction(shared, {
    action: { type: "move", ref: `p:${pinId}`, noteId: "", x, y }
  }, userId);
}

function connectPins(shared, source, target, userId, style = {}) {
  return handleDirectBoardPinAction(shared, {
    action: { type: "connect", source, target, style }
  }, userId);
}

test("direct pin merge retargets an external edge and replays its durable receipt", async () => {
  const { shared, layout, note, alice } = await setup();
  const from = await addPin(shared, 90, 90, alice.id);
  const to = await addPin(shared, 180, 90, alice.id);
  const connected = await connectPins(shared, `p:${from.pinId}`, `n:${note.id}:main`, alice.id);
  assert.equal(connected.ok, true);
  const action = { type: "merge", source: `p:${from.pinId}`, target: `p:${to.pinId}`,
    undoId: "DirectMerge00001" };
  clearDirectHistory({ userId: alice.id, shared });
  const token = beginDirectHistory({ type: "boardPinAction", action }, { shared, userId: alice.id });
  const merged = await handleDirectBoardPinAction(shared, { action }, alice.id);
  assert.equal(merged.ok, true, JSON.stringify(merged));
  assert.equal(finishDirectHistory(token, merged, { shared, userId: alice.id }), true);
  assert.equal(layout.system.pins[from.pinId], undefined);
  assert.equal(layout.system.pinLinks[connected.linkId].source, `p:${to.pinId}`);
  assert.equal(await replayDirectHistory("undo", { shared, userId: alice.id }), true);
  assert.ok(layout.system.pins[from.pinId]);
  assert.equal(layout.system.pinLinks[connected.linkId].source, `p:${from.pinId}`);
  assert.equal(await replayDirectHistory("redo", { shared, userId: alice.id }), true);
  assert.equal(layout.system.pins[from.pinId], undefined);
  assert.equal(layout.system.pinLinks[connected.linkId].source, `p:${to.pinId}`);
  const replay = await handleDirectBoardPinAction(shared, { action }, alice.id);
  assert.equal(replay.replayed, true);
});

test("direct merge migrates a legacy note link and retries after an interrupted page write", async () => {
  const { shared, layout, note, noteB, alice } = await setup();
  const from = await addPin(shared, 90, 90, alice.id);
  const to = await addPin(shared, 180, 90, alice.id);
  note.system.links = [{ id: "MergeNoteLink001", targetId: noteB.id,
    sourcePinRef: `p:${from.pinId}`, sourceAnchorId: "", targetAnchorId: "main",
    routeAnchors: [] }];
  const action = { type: "merge", source: `p:${from.pinId}`, target: `p:${to.pinId}`,
    undoId: "MergeLinkRetry001" };
  const original = note.update.bind(note);
  let blocked = false;
  note.update = async changes => {
    if (!blocked && Object.keys(changes).some(key => key.includes("linkMap"))) {
      blocked = true;
      throw new Error("injected interruption");
    }
    return original(changes);
  };
  try {
    const partial = await handleDirectBoardPinAction(shared, { action }, alice.id);
    assert.equal(partial.reason, "partialWrite");
    assert.ok(layout.system.pins[from.pinId]);
    const repaired = await handleDirectBoardPinAction(shared, { action }, alice.id);
    assert.equal(repaired.ok, true, JSON.stringify(repaired));
    assert.equal(note.system.linkStorageVersion, 1);
    assert.equal(readLinks(note)[0].sourcePinRef, `p:${to.pinId}`);
    assert.equal(layout.system.pins[from.pinId], undefined);
  } finally { note.update = original; }
});

test("an interrupted merge undo retries only pending keys", async () => {
  const { shared, layout, note, noteB, alice } = await setup();
  const from = await addPin(shared, 90, 90, alice.id);
  const to = await addPin(shared, 180, 90, alice.id);
  note.system.links = [{ id: "MergeUndoLink001", targetId: noteB.id,
    sourcePinRef: `p:${from.pinId}`, sourceAnchorId: "", targetAnchorId: "main",
    routeAnchors: [] }];
  const action = { type: "merge", source: `p:${from.pinId}`, target: `p:${to.pinId}`,
    undoId: "MergeUndoRetry01" };
  clearDirectHistory({ userId: alice.id, shared });
  const token = beginDirectHistory({ type: "boardPinAction", action }, { shared, userId: alice.id });
  const merged = await handleDirectBoardPinAction(shared, { action }, alice.id);
  assert.equal(merged.ok, true);
  finishDirectHistory(token, merged, { shared, userId: alice.id });
  const original = layout.update.bind(layout);
  let blocked = false;
  layout.update = async changes => {
    if (!blocked && Object.hasOwn(changes, `system.pins.${from.pinId}`)) {
      blocked = true;
      throw new Error("injected interrupted undo");
    }
    return original(changes);
  };
  try {
    assert.equal(await replayDirectHistory("undo", { shared, userId: alice.id }), false);
    assert.equal(readLinks(note)[0].sourcePinRef, `p:${from.pinId}`);
    assert.equal(layout.system.pins[from.pinId], undefined);
    assert.equal(await replayDirectHistory("undo", { shared, userId: alice.id }), true);
    assert.ok(layout.system.pins[from.pinId]);
    assert.equal(readLinks(note)[0].sourcePinRef, `p:${from.pinId}`);
  } finally { layout.update = original; }
});

test("minor anchor converts to a free pin with undo and redo", async () => {
  const { shared, layout, note, noteB, alice } = await setup();
  const anchor = await addAnchor(shared, note.id, 0.5, 0, alice.id);
  note.system.links = [{ id: "ConvertLink00001", targetId: noteB.id,
    sourcePinRef: `n:${note.id}:${anchor.anchorId}`,
    sourceAnchorId: anchor.anchorId, targetAnchorId: "main", routeAnchors: [] }];
  const action = { type: "move", ref: `n:${note.id}:${anchor.anchorId}`,
    noteId: "", x: 700, y: 450, undoId: "ConvertAnchor001" };
  clearDirectHistory({ userId: alice.id, shared });
  const token = beginDirectHistory({ type: "boardPinAction", action }, { shared, userId: alice.id });
  const converted = await handleDirectBoardPinAction(shared, { action }, alice.id);
  assert.equal(converted.ok, true, JSON.stringify(converted));
  assert.equal(finishDirectHistory(token, converted, { shared, userId: alice.id }), true);
  assert.equal(layout.system.cards[note.id].anchors[anchor.anchorId], undefined);
  assert.ok(layout.system.pins[converted.targetRef.slice(2)]);
  assert.equal(readLinks(note)[0].sourcePinRef, converted.targetRef);
  assert.equal(await replayDirectHistory("undo", { shared, userId: alice.id }), true);
  assert.ok(layout.system.cards[note.id].anchors[anchor.anchorId]);
  assert.equal(layout.system.pins[converted.targetRef.slice(2)], undefined);
  assert.equal(readLinks(note)[0].sourcePinRef, action.ref);
  assert.equal(await replayDirectHistory("redo", { shared, userId: alice.id }), true);
  assert.equal(readLinks(note)[0].sourcePinRef, converted.targetRef);
});

test("free pin converts to a note anchor", async () => {
  const { shared, layout, note, alice } = await setup();
  const pin = await addPin(shared, 90, 90, alice.id);
  const action = { type: "move", ref: `p:${pin.pinId}`, noteId: note.id,
    x: 0.5, y: 0, undoId: "ConvertFreePin01" };
  const converted = await handleDirectBoardPinAction(shared, { action }, alice.id);
  assert.equal(converted.ok, true, JSON.stringify(converted));
  assert.equal(layout.system.pins[pin.pinId], undefined);
  assert.ok(layout.system.cards[note.id].anchors[converted.targetRef.split(":")[2]]);
});

test("minor anchor add/move/remove writes only keyed anchor keys", async () => {
  const { shared, layout, note, alice } = await setup();
  const { log, restore } = trackWrites(layout);
  try {
    const added = await addAnchor(shared, note.id, 0.25, 0.5, alice.id);
    assert.equal(added.status, "applied");
    assert.ok(added.anchorId);
    assert.equal(layout.system.cards[note.id].anchors[added.anchorId].kind, "minor");
    assert.equal(layout.system.cards[note.id].anchors[added.anchorId].x, 0.25);
    assert.deepEqual(Object.keys(log.at(-1)),
      [`system.cards.${note.id}.anchors.${added.anchorId}`]);

    const moved = await handleDirectMoveCardAnchor(shared, {
      noteId: note.id, anchorId: added.anchorId, x: 0.75, y: 0.5
    }, alice.id);
    assert.equal(moved.status, "applied");
    assert.deepEqual(Object.keys(log.at(-1)).sort(), [
      `system.cards.${note.id}.anchors.${added.anchorId}.x`,
      `system.cards.${note.id}.anchors.${added.anchorId}.y`
    ]);
    assert.equal(layout.system.cards[note.id].anchors[added.anchorId].x, 0.75);

    const removed = await handleDirectRemoveCardAnchor(shared, {
      noteId: note.id, anchorId: added.anchorId
    }, alice.id);
    assert.equal(removed.status, "applied");
    assert.deepEqual(Object.keys(log.at(-1)),
      [`system.cards.${note.id}.anchors.-=${added.anchorId}`]);
    assert.equal(Object.hasOwn(layout.system.cards[note.id].anchors, added.anchorId), false);
    assert.deepEqual(note.system.links, [], "note link storage is untouched");
  } finally {
    restore();
  }
});

test("loose board pin add/move/delete writes only keyed pin keys", async () => {
  const { shared, layout, alice } = await setup();
  const { log, restore } = trackWrites(layout);
  try {
    const added = await addPin(shared, 120, 240, alice.id);
    assert.equal(added.status, "applied");
    assert.ok(added.pinId);
    assert.deepEqual(Object.keys(log.at(-1)), [`system.pins.${added.pinId}`]);
    assert.deepEqual(layout.system.pins[added.pinId], {
      noteId: "", x: 120, y: 240, isDefault: false, createdBy: alice.id
    });

    const moved = await movePin(shared, added.pinId, 150, 260, alice.id);
    assert.equal(moved.status, "applied");
    assert.deepEqual(Object.keys(log.at(-1)).sort(), [
      `system.pins.${added.pinId}.x`, `system.pins.${added.pinId}.y`
    ]);
    assert.equal(layout.system.pins[added.pinId].x, 150);
    assert.equal(layout.system.pins[added.pinId].y, 260);

    const removed = await handleDirectBoardPinAction(shared, {
      action: { type: "delete", ref: `p:${added.pinId}` }
    }, alice.id);
    assert.equal(removed.status, "applied");
    assert.deepEqual(Object.keys(log.at(-1)), [`system.pins.-=${added.pinId}`]);
    assert.equal(Object.hasOwn(layout.system.pins, added.pinId), false);
  } finally {
    restore();
  }
});

test("pin links connect, update keyed fields, delete; removing an anchor cleans its links", async () => {
  const { shared, layout, note, alice } = await setup();
  const { log, restore } = trackWrites(layout);
  try {
    const anchor = await addAnchor(shared, note.id, 0.4, 0.5, alice.id);
    const pinA = await addPin(shared, 300, 300, alice.id);
    const pinB = await addPin(shared, 420, 300, alice.id);
    const source = `n:${note.id}:${anchor.anchorId}`;
    const target = `p:${pinA.pinId}`;

    const connected = await connectPins(shared, source, target, alice.id);
    assert.equal(connected.status, "applied");
    assert.ok(connected.linkId);
    assert.deepEqual(Object.keys(log.at(-1)), [`system.pinLinks.${connected.linkId}`]);
    assert.equal(layout.system.pinLinks[connected.linkId].source, source);
    assert.equal(layout.system.pinLinks[connected.linkId].target, target);

    const updated = await handleDirectBoardPinAction(shared, {
      action: {
        type: "updateLink", linkId: connected.linkId,
        fields: { color: "link2", thickness: 11, pattern: "interrupted" }
      }
    }, alice.id);
    assert.equal(updated.status, "applied");
    assert.deepEqual(Object.keys(log.at(-1)).sort(), [
      `system.pinLinks.${connected.linkId}.color`,
      `system.pinLinks.${connected.linkId}.pattern`,
      `system.pinLinks.${connected.linkId}.thickness`
    ]);
    assert.equal(layout.system.pinLinks[connected.linkId].color, "link2");
    assert.equal(layout.system.pinLinks[connected.linkId].thickness, 11);

    // Removing the anchor deletes its pin-link key in the same keyed update.
    const removed = await handleDirectRemoveCardAnchor(shared, {
      noteId: note.id, anchorId: anchor.anchorId
    }, alice.id);
    assert.equal(removed.status, "applied");
    assert.deepEqual(removed.removedPinLinkIds, [connected.linkId]);
    assert.deepEqual(Object.keys(log.at(-1)).sort(), [
      `system.cards.${note.id}.anchors.-=${anchor.anchorId}`,
      `system.pinLinks.-=${connected.linkId}`
    ]);
    assert.equal(Object.hasOwn(layout.system.cards[note.id].anchors, anchor.anchorId), false);
    assert.equal(Object.hasOwn(layout.system.pinLinks, connected.linkId), false);
    assert.ok(layout.system.pins[pinA.pinId], "the unrelated pin survives");

    // A second link exercises the plain keyed delete path.
    const second = await connectPins(shared, `p:${pinA.pinId}`, `p:${pinB.pinId}`, alice.id);
    assert.equal(second.status, "applied");
    const deleted = await handleDirectBoardPinAction(shared, {
      action: { type: "deleteLink", linkId: second.linkId }
    }, alice.id);
    assert.equal(deleted.status, "applied");
    assert.deepEqual(Object.keys(log.at(-1)), [`system.pinLinks.-=${second.linkId}`]);
    assert.equal(Object.hasOwn(layout.system.pinLinks, second.linkId), false);
  } finally {
    restore();
  }
});

test("deleting a loose pin deletes its keyed pin links in one update", async () => {
  const { shared, layout, alice } = await setup();
  const { log, restore } = trackWrites(layout);
  try {
    const pinA = await addPin(shared, 10, 20, alice.id);
    const pinB = await addPin(shared, 30, 40, alice.id);
    const link = await connectPins(shared, `p:${pinA.pinId}`, `p:${pinB.pinId}`, alice.id);
    const before = log.length;
    const removed = await handleDirectBoardPinAction(shared, {
      action: { type: "delete", ref: `p:${pinA.pinId}` }
    }, alice.id);
    assert.equal(removed.status, "applied");
    assert.deepEqual(removed.removedPinLinkIds, [link.linkId]);
    assert.deepEqual(Object.keys(log[before]).sort(), [
      `system.pins.-=${pinA.pinId}`,
      `system.pinLinks.-=${link.linkId}`
    ].sort());
    assert.equal(Object.hasOwn(layout.system.pins, pinA.pinId), false);
    assert.equal(Object.hasOwn(layout.system.pinLinks, link.linkId), false);
    assert.ok(layout.system.pins[pinB.pinId], "the other pin and its key survive");
  } finally {
    restore();
  }
});

test("concurrent additions of different anchors and different pins all survive", async () => {
  const { shared, layout, note, alice } = await setup();
  const original = layout.update.bind(layout);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let gated = 0;
  layout.update = async changes => {
    if (gated < 4) {
      gated += 1;
      await gate;
    }
    return original(changes);
  };
  try {
    const firstAnchor = addAnchor(shared, note.id, 0.1, 0.5, alice.id);
    const secondAnchor = addAnchor(shared, note.id, 0.9, 0.5, alice.id);
    const firstPin = addPin(shared, 100, 100, alice.id);
    const secondPin = addPin(shared, 200, 200, alice.id);
    release();
    const [a1, a2, p1, p2] = await Promise.all([firstAnchor, secondAnchor, firstPin, secondPin]);
    for (const result of [a1, a2, p1, p2]) assert.equal(result.status, "applied");
    assert.notEqual(a1.anchorId, a2.anchorId);
    assert.ok(layout.system.cards[note.id].anchors[a1.anchorId]);
    assert.ok(layout.system.cards[note.id].anchors[a2.anchorId]);
    assert.ok(layout.system.pins[p1.pinId]);
    assert.ok(layout.system.pins[p2.pinId]);
    assert.equal(Object.keys(layout.system.cards[note.id].anchors).filter(id => id !== "main").length, 2);
  } finally {
    layout.update = original;
  }
});

test("same-key writes are last-write-wins without a rollback", async () => {
  const { shared, layout, note, alice } = await setup();
  const anchor = await addAnchor(shared, note.id, 0.5, 0.5, alice.id);
  const original = layout.update.bind(layout);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let delayed = false;
  layout.update = async changes => {
    if (!delayed && Object.keys(changes).some(key => key.endsWith(".x"))) {
      delayed = true;
      await gate;
    }
    return original(changes);
  };
  try {
    const first = handleDirectMoveCardAnchor(shared, {
      noteId: note.id, anchorId: anchor.anchorId, x: 0.2, y: 0.2
    }, alice.id);
    const second = handleDirectMoveCardAnchor(shared, {
      noteId: note.id, anchorId: anchor.anchorId, x: 0.8, y: 0.8
    }, alice.id);
    assert.equal((await second).status, "applied");
    assert.equal(layout.system.cards[note.id].anchors[anchor.anchorId].x, 0.8);
    release();
    assert.equal((await first).status, "applied");
    assert.equal(layout.system.cards[note.id].anchors[anchor.anchorId].x, 0.2,
      "the last applied update wins");
    assert.equal(layout.system.cards[note.id].anchors[anchor.anchorId].y, 0.2);
  } finally {
    layout.update = original;
  }
});

test("malformed, trashed and missing endpoints reject without writing", async () => {
  const { shared, layout, note, noteB, alice } = await setup();
  const trashed = await makeNote(shared, "pin-trashed");
  addCard(layout, trashed.id);
  trashed.system.deleted = true;
  const { log, restore } = trackWrites(layout);
  try {
    const missingAnchorNote = await addAnchor(shared, "AAAAAAAAAAAAAAAA", 0.5, 0.5, alice.id);
    assert.equal(missingAnchorNote.status, "rejected");
    assert.equal(missingAnchorNote.reason, "missingNote");

    const trashedAnchor = await addAnchor(shared, trashed.id, 0.5, 0.5, alice.id);
    assert.equal(trashedAnchor.reason, "noteNotLive");

    const badCoordinate = await addAnchor(shared, note.id, 1.5, 0.5, alice.id);
    assert.equal(badCoordinate.reason, "invalidCoordinates");

    const mainKind = await handleDirectAddCardAnchor(shared, {
      noteId: note.id, kind: "main", x: 0.5, y: 0.5
    }, alice.id);
    assert.equal(mainKind.reason, "invalidAnchorKind");

    const attachedPin = await handleDirectBoardPinAction(shared, {
      action: { type: "add", noteId: note.id, x: 0.5, y: 0.5 }
    }, alice.id);
    assert.equal(attachedPin.reason, "attachedPinUnsupported");

    const selfLink = await handleDirectBoardPinAction(shared, {
      action: { type: "connect", source: `n:${note.id}:main`, target: `n:${note.id}:main` }
    }, alice.id);
    assert.equal(selfLink.reason, "invalidPinEndpoint");

    const missingEndpoint = await handleDirectBoardPinAction(shared, {
      action: { type: "connect", source: `n:${note.id}:main`, target: "p:NOPE" }
    }, alice.id);
    assert.equal(missingEndpoint.reason, "invalidPinEndpoint");

    const trashedEndpoint = await handleDirectBoardPinAction(shared, {
      action: { type: "connect", source: `n:${trashed.id}:main`, target: `n:${noteB.id}:main` }
    }, alice.id);
    assert.equal(trashedEndpoint.reason, "invalidPinEndpoint");

    const merge = await handleDirectBoardPinAction(shared, {
      action: { type: "merge", source: `n:${note.id}:main`, target: `n:${noteB.id}:main` }
    }, alice.id);
    assert.equal(merge.reason, "invalidOperationId");

    const conversion = await handleDirectBoardPinAction(shared, {
      action: { type: "delete", ref: `n:${note.id}:main` }
    }, alice.id);
    assert.equal(conversion.reason, "pinConversionUnsupported");

    const pinA = await addPin(shared, 1, 1, alice.id);
    const pinB = await addPin(shared, 2, 2, alice.id);
    const link = await connectPins(shared, `p:${pinA.pinId}`, `p:${pinB.pinId}`, alice.id);
    const writesBefore = log.length;
    const badFields = await handleDirectBoardPinAction(shared, {
      action: { type: "updateLink", linkId: link.linkId, fields: { source: `p:${pinB.pinId}` } }
    }, alice.id);
    assert.equal(badFields.reason, "invalidPinLinkFields");
    const missingLink = await handleDirectBoardPinAction(shared, {
      action: { type: "deleteLink", linkId: "NOPE" }
    }, alice.id);
    assert.equal(missingLink.reason, "missingPinLink");
    assert.equal(log.length, writesBefore, "invalid input never reaches document.update");
  } finally {
    restore();
  }
});

test("the schema gate rejects direct pin writes before any update", async () => {
  const { shared, layout, note, alice } = await setup();
  const bad = await JournalEntryPage.create({
    name: "pin-incompatible", type: `${MODULE_ID}.note`,
    system: { schemaVersion: 1, body: "legacy", revision: 0 }
  }, { parent: shared });
  addCard(layout, bad.id);
  const { log, restore } = trackWrites(layout);
  try {
    const anchor = await addAnchor(shared, note.id, 0.5, 0.5, alice.id);
    assert.equal(anchor.status, "rejected");
    assert.equal(anchor.reason, "incompatible");
    const pin = await addPin(shared, 10, 10, alice.id);
    assert.equal(pin.reason, "incompatible");
    assert.equal(log.length, 0);
  } finally {
    restore();
  }
});

test("partial multi-key failure is reported and leaves unrelated keys untouched", async () => {
  const { shared, layout, note, alice } = await setup();
  const anchor = await addAnchor(shared, note.id, 0.3, 0.4, alice.id);
  const pinA = await addPin(shared, 50, 60, alice.id);
  const pinB = await addPin(shared, 70, 80, alice.id);
  const link = await connectPins(shared, `p:${pinA.pinId}`, `p:${pinB.pinId}`, alice.id);
  const original = layout.update.bind(layout);
  let calls = 0;
  layout.update = async changes => {
    calls += 1;
    const entries = Object.entries(changes);
    if (entries.length > 1) {
      // Simulate Foundry applying part of a multi-path update and then rejecting it.
      await original({ [entries[0][0]]: entries[0][1] });
      throw new Error("not authorized to update this document");
    }
    return original(changes);
  };
  try {
    const removed = await handleDirectBoardPinAction(shared, {
      action: { type: "delete", ref: `p:${pinA.pinId}` }
    }, alice.id);
    assert.equal(removed.status, "partial");
    assert.equal(removed.ok, false);
    assert.deepEqual(removed.applied, [`system.pins.-=${pinA.pinId}`]);
    assert.deepEqual(removed.failed, [`system.pinLinks.-=${link.linkId}`]);
    assert.equal(Object.hasOwn(layout.system.pins, pinA.pinId), false);
    assert.equal(Object.hasOwn(layout.system.pins, pinB.pinId), true,
      "the unrelated pin is not rolled back or touched");
    assert.ok(layout.system.cards[note.id].anchors[anchor.anchorId],
      "the unrelated anchor survives");
    assert.equal(Object.hasOwn(layout.system.pinLinks, link.linkId), true,
      "the unapplied key is reported, not silently rewritten");
    assert.equal(calls, 1, "no broad rollback write is attempted");
  } finally {
    layout.update = original;
  }
});

test("a failed single-key write rejects and leaves existing anchors/pins intact", async () => {
  const { shared, layout, note, alice } = await setup();
  const keep = await addAnchor(shared, note.id, 0.6, 0.5, alice.id);
  const pin = await addPin(shared, 90, 90, alice.id);
  const original = layout.update.bind(layout);
  layout.update = async () => { throw new Error("permission denied"); };
  try {
    const added = await addAnchor(shared, note.id, 0.2, 0.5, alice.id);
    assert.equal(added.status, "rejected");
    assert.equal(added.reason, "forbidden");
    assert.ok(layout.system.cards[note.id].anchors[keep.anchorId]);
    assert.ok(layout.system.pins[pin.pinId]);
    const moved = await movePin(shared, pin.pinId, 1, 1, alice.id);
    assert.equal(moved.status, "rejected");
    assert.equal(layout.system.pins[pin.pinId].x, 90);
  } finally {
    layout.update = original;
  }
});

test("note-link references defer anchor/pin deletion to the relay link owner", async () => {
  const { shared, layout, note, noteB, alice } = await setup();
  const anchor = await addAnchor(shared, note.id, 0.5, 0.5, alice.id);
  const pin = await addPin(shared, 11, 12, alice.id);
  note.system.links = [{
    id: "LinkRef000000001", targetId: noteB.id,
    sourceAnchorId: anchor.anchorId, targetAnchorId: "main",
    sourcePinRef: `p:${pin.pinId}`
  }];
  const { log, restore } = trackWrites(layout);
  try {
    const removedAnchor = await handleDirectRemoveCardAnchor(shared, {
      noteId: note.id, anchorId: anchor.anchorId
    }, alice.id);
    assert.equal(removedAnchor.reason, "anchorReferencedByNoteLink");
    const removedPin = await handleDirectBoardPinAction(shared, {
      action: { type: "delete", ref: `p:${pin.pinId}` }
    }, alice.id);
    assert.equal(removedPin.reason, "pinReferencedByNoteLink");
    assert.equal(log.length, 0);
    assert.ok(layout.system.cards[note.id].anchors[anchor.anchorId]);
    assert.ok(layout.system.pins[pin.pinId]);
  } finally {
    restore();
  }
});

test("an unreferenced main pin toggles and a referenced pin redistributes", async () => {
  const { shared, layout, note, alice } = await setup();
  const { log, restore } = trackWrites(layout);
  try {
    const disabled = await handleDirectSetMainPinEnabled(shared,
      { noteId: note.id, enabled: false }, alice.id);
    assert.equal(disabled.status, "applied");
    assert.equal(note.system.attachment.mainPinEnabled, false);
    const enabled = await handleDirectSetMainPinEnabled(shared,
      { noteId: note.id, enabled: true }, alice.id);
    assert.equal(enabled.status, "applied");
    assert.equal(note.system.attachment.mainPinEnabled, true);
    assert.ok(layout.system.cards[note.id].anchors.main);
    assert.equal(log.length, 0, "the existing anchor is preserved");
    const other = [...shared.pages].find(page => page.type === `${MODULE_ID}.note` && page.id !== note.id);
    note.system.links.push({ id: "pinLink000000001", targetId: other.id,
      sourceAnchorId: "main", targetAnchorId: "main" });
    const request = { type: "setMainPinEnabled", noteId: note.id, enabled: false,
      undoId: "MainRedistribute01" };
    clearDirectHistory({ userId: alice.id, shared });
    const token = beginDirectHistory(request, { shared, userId: alice.id });
    const redistributed = await handleDirectSetMainPinEnabled(shared, request, alice.id);
    assert.equal(redistributed.ok, true, JSON.stringify(redistributed));
    assert.equal(finishDirectHistory(token, redistributed, { shared, userId: alice.id }), true);
    assert.equal(note.system.attachment.mainPinEnabled, false);
    assert.notEqual(readLinks(note)[0].sourcePinRef, `n:${note.id}:main`);
    assert.ok(readLinks(note)[0].sourcePinRef.startsWith(`n:${note.id}:`));
    assert.ok(layout.system.cards[note.id].anchors[readLinks(note)[0].sourcePinRef.split(":")[2]]);
    assert.equal(await replayDirectHistory("undo", { shared, userId: alice.id }), true);
    assert.equal(note.system.attachment.mainPinEnabled, true);
    assert.equal(readLinks(note)[0].sourceAnchorId, "main");
    assert.equal(await replayDirectHistory("redo", { shared, userId: alice.id }), true);
    assert.equal(note.system.attachment.mainPinEnabled, false);
  } finally {
    restore();
  }
});

test("referenced main pin redistribution with a pin link redoes after undo", async () => {
  const { shared, layout, note, alice } = await setup();
  const free = await addPin(shared, 90, 90, alice.id);
  const linked = await connectPins(shared, `p:${free.pinId}`, `n:${note.id}:main`, alice.id);
  assert.equal(linked.ok, true);
  const request = { type: "setMainPinEnabled", noteId: note.id, enabled: false,
    undoId: "MainPinLinkRedo01" };
  clearDirectHistory({ userId: alice.id, shared });
  const token = beginDirectHistory(request, { shared, userId: alice.id });
  const disabled = await handleDirectSetMainPinEnabled(shared, request, alice.id);
  assert.equal(disabled.ok, true, JSON.stringify(disabled));
  assert.equal(finishDirectHistory(token, disabled, { shared, userId: alice.id }), true);
  const redirected = layout.system.pinLinks[linked.linkId].target;
  assert.notEqual(redirected, `n:${note.id}:main`);
  assert.equal(await replayDirectHistory("undo", { shared, userId: alice.id }), true);
  assert.equal(layout.system.pinLinks[linked.linkId].target, `n:${note.id}:main`);
  assert.equal(await replayDirectHistory("redo", { shared, userId: alice.id }), true);
  assert.equal(layout.system.pinLinks[linked.linkId].target, redirected);
  assert.equal(note.system.attachment.mainPinEnabled, false);
});

test("merge and conversion before main redistribution retain redo", async () => {
  const { shared, layout, note, alice } = await setup();
  const left = await addPin(shared, 90, 90, alice.id);
  const right = await addPin(shared, 180, 90, alice.id);
  const linked = await connectPins(shared, `p:${left.pinId}`, `n:${note.id}:main`, alice.id);
  assert.equal(linked.ok, true);
  const run = async action => {
    clearDirectHistory({ userId: alice.id, shared });
    const request = { type: "boardPinAction", action };
    const token = beginDirectHistory(request, { shared, userId: alice.id });
    const result = await handleDirectBoardPinAction(shared, request, alice.id);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(finishDirectHistory(token, result, { shared, userId: alice.id }), true);
    assert.equal(await replayDirectHistory("undo", { shared, userId: alice.id }), true);
    assert.equal(await replayDirectHistory("redo", { shared, userId: alice.id }), true);
    return result;
  };
  await run({ type: "merge", source: `p:${left.pinId}`, target: `p:${right.pinId}`,
    undoId: "MergeBeforeMain01" });
  await run({ type: "move", ref: `p:${right.pinId}`, noteId: note.id,
    x: 0.6, y: 0, undoId: "ConvertBeforeMain01" });
  clearDirectHistory({ userId: alice.id, shared });
  const request = { type: "setMainPinEnabled", noteId: note.id, enabled: false,
    undoId: "MainAfterConvert01" };
  const token = beginDirectHistory(request, { shared, userId: alice.id });
  const disabled = await handleDirectSetMainPinEnabled(shared, request, alice.id);
  assert.equal(disabled.ok, true, JSON.stringify(disabled));
  assert.equal(finishDirectHistory(token, disabled, { shared, userId: alice.id }), true);
  assert.equal(await replayDirectHistory("undo", { shared, userId: alice.id }), true);
  assert.equal(await replayDirectHistory("redo", { shared, userId: alice.id }), true);
  assert.equal(note.system.attachment.mainPinEnabled, false);
  assert.notEqual(layout.system.pinLinks[linked.linkId].target, `n:${note.id}:main`);
});

test("no handler ever writes a whole anchors, pins or pinLinks map", async () => {
  const { shared, layout, note, alice } = await setup();
  const { log, restore } = trackWrites(layout);
  try {
    const anchor = await addAnchor(shared, note.id, 0.5, 0.5, alice.id);
    await handleDirectMoveCardAnchor(shared, {
      noteId: note.id, anchorId: anchor.anchorId, x: 0.55, y: 0.5
    }, alice.id);
    const pinA = await addPin(shared, 10, 20, alice.id);
    const pinB = await addPin(shared, 30, 40, alice.id);
    await movePin(shared, pinA.pinId, 60, 70, alice.id);
    const link = await connectPins(shared, `p:${pinA.pinId}`, `p:${pinB.pinId}`, alice.id);
    await handleDirectBoardPinAction(shared, {
      action: { type: "updateLink", linkId: link.linkId, fields: { slack: 0.2 } }
    }, alice.id);
    await handleDirectBoardPinAction(shared, {
      action: { type: "deleteLink", linkId: link.linkId }
    }, alice.id);
    await handleDirectBoardPinAction(shared, {
      action: { type: "delete", ref: `p:${pinB.pinId}` }
    }, alice.id);
    await handleDirectRemoveCardAnchor(shared, {
      noteId: note.id, anchorId: anchor.anchorId
    }, alice.id);

    assert.ok(log.length > 0);
    for (const changes of log) {
      for (const [path, value] of Object.entries(changes)) {
        assert.notEqual(path, "system.pins");
        assert.notEqual(path, "system.pinLinks");
        assert.equal(path.endsWith(".anchors"), false, `whole anchors map write: ${path}`);
        assert.equal(
          path.startsWith(`system.pins.`)
          || path.startsWith("system.pinLinks.")
          || path.startsWith(`system.cards.${note.id}.anchors.`),
          true, `unexpected layout path: ${path}`
        );
        assert.notEqual(value, undefined);
      }
    }
  } finally {
    restore();
  }
});
