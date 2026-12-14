/**
 * Keyed relay pin/anchor wiring.
 *
 * The relay handlers write one `linkMap`/`tombstone`/`anchors`/`pins`/`pinLinks` key per change.
 * These tests drive the handlers directly against pages that are already at keyed storage version
 * and pin the concurrency/field-merge contract:
 * - different anchors/pins/pin-links written concurrently all survive;
 * - same-key writes are last-write-wins;
 * - a pin operation patches only the link endpoint fields it owns;
 * - delete writes a tombstone before removing the map key and never resurrects the link;
 * - anchor cleanup is a set of per-anchor deletions;
 * - no handler writes a whole `system.links`, `linkMap`, `anchors`, `pins` or `pinLinks` map;
 * - readers resolve keyed pages through `readLinks`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { MODULE_ID } from "../scripts/store/write-mode.mjs";
import { readLinks } from "../scripts/board/link-store.mjs";
import { createPinController } from "../scripts/app/canvas/pins.mjs";
import {
  handleAddCardAnchor, handleBoardPinAction, handleDeletePins, handleMoveCardAnchor,
  handleNormalizePins, handleRemoveCardAnchor, handleSetMainPinEnabled, handleUndoPinChange
} from "../scripts/socket/handlers/pins.mjs";
import {
  handleDirectBoardPinAction, handleDirectRemoveCardAnchor
} from "../scripts/socket/direct-pins.mjs";

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const ATTACHMENT = {
  mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
};

function linkFields(overrides = {}) {
  return {
    label: "", direction: "one", color: "", lineStyle: "solid", origin: "drawn", edited: false,
    createdBy: "", sourceAnchorId: "", targetAnchorId: "", routeAnchors: [], pins: [],
    ...overrides
  };
}

async function setup() {
  const gm = makeUser("GraphPinGM000001", { isGM: true, name: "GM" });
  const alice = makeUser("GraphPinAlice001", { name: "Alice" });
  const env = installFoundry({ user: alice, users: [gm, alice] });
  const containers = await makeContainers(env);
  const shared = containers.shared;
  const layout = shared.pages.get(containers.ids.layoutPage);
  return { env, shared, layout, alice, gm };
}

/** A page already at keyed storage: version 1, an empty map and no legacy array content. */
async function makeKeyedNote(shared, name, links = []) {
  const page = await JournalEntryPage.create({
    name,
    type: `${MODULE_ID}.note`,
    system: {
      schemaVersion: 2, body: `# ${name}`, revision: 0, layout: "plain", skin: SKIN,
      attachment: { ...ATTACHMENT }, links: [], authorId: "", createdAt: 0, updatedAt: 0,
      deleted: null, lastSave: null, saveClaims: {},
      linkStorageVersion: 1, linkMap: {}, linkTombstones: {},
      linkMigration: { version: 1, from: 0, at: 0, by: "", count: 0, ids: [] }
    }
  }, { parent: shared });
  for (const link of links) {
    await page.update({ [`system.linkMap.${link.id}`]: link });
  }
  return page;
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

/** Records every update payload (layout or page) without changing behaviour. */
function trackWrites(document) {
  const log = [];
  const original = document.update.bind(document);
  document.update = async changes => {
    log.push(structuredClone(changes));
    return original(changes);
  };
  return { log, restore() { document.update = original; } };
}

function assertKeyedLayoutPaths(log, noteIds) {
  for (const changes of log) {
    for (const path of Object.keys(changes)) {
      assert.notEqual(path, "system.pins", `whole pins map write: ${path}`);
      assert.notEqual(path, "system.pinLinks", `whole pinLinks map write: ${path}`);
      assert.equal(path.endsWith(".anchors"), false, `whole anchors map write: ${path}`);
      const anchorPrefix = noteIds.some(id => path.startsWith(`system.cards.${id}.anchors.`));
      assert.ok(
        path.startsWith("system.pins.") || path.startsWith("system.pinLinks.") || anchorPrefix,
        `unexpected layout path: ${path}`
      );
    }
  }
}

function assertNoWholeLinkWrites(log) {
  for (const changes of log) {
    for (const path of Object.keys(changes)) {
      assert.notEqual(path, "system.links", "a whole legacy link array was written");
      assert.notEqual(path, "system.linkMap", "a whole linkMap was written");
    }
  }
}

test("anchor move on a keyed page patches only endpoint fields and keeps other links", async () => {
  const { shared, layout, alice } = await setup();
  const a = await makeKeyedNote(shared, "move-a");
  const b = await makeKeyedNote(shared, "move-b");
  const c = await makeKeyedNote(shared, "move-c");
  addCard(layout, a.id, { minorA: { kind: "minor", x: 0.2, y: 0.5, createdBy: "" } });
  addCard(layout, b.id);
  addCard(layout, c.id);
  const movedLink = linkFields({
    id: "MoveLink00000001", targetId: b.id, sourceAnchorId: "minorA",
    targetAnchorId: "main", label: "keep me", color: "link1"
  });
  const otherLink = linkFields({
    id: "MoveLink00000002", targetId: c.id, label: "unrelated", color: "link2"
  });
  await a.update({
    [`system.linkMap.${movedLink.id}`]: movedLink,
    [`system.linkMap.${otherLink.id}`]: otherLink
  });
  const pageWrites = trackWrites(a);
  const layoutWrites = trackWrites(layout);
  try {
    await handleMoveCardAnchor(shared, {
      noteId: a.id, anchorId: "minorA", x: 0.72, y: 0.5
    }, alice.id);

    assert.equal(layout.system.cards[a.id].anchors.minorA.x, 0.72);
    assert.equal(layout.system.cards[a.id].anchors.minorA.y, 0.5);
    const saved = a.system.linkMap[movedLink.id];
    assert.equal(saved.label, "keep me");
    assert.equal(saved.color, "link1");
    assert.deepEqual(saved.sourcePoint, { x: 0.72, y: 0.5 });
    assert.ok(saved.sourceSide);
    assert.deepEqual(a.system.linkMap[otherLink.id], otherLink,
      "the unrelated keyed link is untouched");
    assert.equal(a.system.links.length, 0, "the legacy array stays dormant");
    assertNoWholeLinkWrites(pageWrites.log);
    assertKeyedLayoutPaths(layoutWrites.log, [a.id]);
    for (const changes of pageWrites.log) {
      for (const path of Object.keys(changes)) {
        assert.ok(path.startsWith(`system.linkMap.${movedLink.id}.`), path);
      }
    }
  } finally {
    pageWrites.restore();
    layoutWrites.restore();
  }
});

test("pin delete tombstones keyed endpoint links and keeps unrelated links", async () => {
  const { shared, layout, alice } = await setup();
  const a = await makeKeyedNote(shared, "delete-a");
  const b = await makeKeyedNote(shared, "delete-b");
  const trashed = await makeKeyedNote(shared, "delete-trashed");
  trashed.system.deleted = { at: 1, by: "x" };
  addCard(layout, a.id);
  addCard(layout, b.id);
  await layout.update({
    "system.pins.keepPin00000001": { noteId: "", x: 900, y: 400, isDefault: false },
    "system.pins.dropPin00000001": { noteId: "", x: 800, y: 400, isDefault: false }
  });
  const doomed = linkFields({
    id: "DeleteLink0000001", targetId: b.id, sourcePinRef: "p:dropPin00000001"
  });
  const keep = linkFields({
    id: "DeleteLink0000002", targetId: b.id, sourcePinRef: "p:keepPin00000001"
  });
  const trashedLink = linkFields({
    id: "DeleteLink0000003", targetId: b.id, sourcePinRef: "p:dropPin00000001"
  });
  await a.update({
    [`system.linkMap.${doomed.id}`]: doomed,
    [`system.linkMap.${keep.id}`]: keep
  });
  await trashed.update({ [`system.linkMap.${trashedLink.id}`]: trashedLink });
  const pageWrites = [trackWrites(a), trackWrites(trashed)];
  try {
    await handleBoardPinAction(shared, {
      action: { type: "delete", ref: "p:dropPin00000001" }
    }, alice.id);

    assert.equal(Object.hasOwn(layout.system.pins, "dropPin00000001"), false);
    assert.ok(layout.system.pins.keepPin00000001);
    assert.equal(Object.hasOwn(a.system.linkMap, doomed.id), false);
    assert.ok(a.system.linkTombstones[doomed.id], "delete wrote a tombstone");
    assert.ok(a.system.linkMap[keep.id], "an unrelated keyed link survives");
    assert.equal(readLinks(a).some(link => link.id === doomed.id), false,
      "a tombstoned link is not readable");
    assert.equal(Object.hasOwn(trashed.system.linkMap, trashedLink.id), false,
      "trashed owners are cleaned through keyed reads too");
    assert.equal(a.system.links.length, 0, "the legacy array is not rewritten");
    for (const tracked of pageWrites) assertNoWholeLinkWrites(tracked.log);
  } finally {
    for (const tracked of pageWrites) tracked.restore();
  }
});

test("concurrent relay anchor add and pin add on different keys all survive", async () => {
  const { shared, layout, alice } = await setup();
  const a = await makeKeyedNote(shared, "concurrent-a");
  const b = await makeKeyedNote(shared, "concurrent-b");
  addCard(layout, a.id);
  addCard(layout, b.id);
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
    const writes = [
      handleAddCardAnchor(shared, { noteId: a.id, kind: "minor", x: 0.1, y: 0.5 }, alice.id),
      handleAddCardAnchor(shared, { noteId: a.id, kind: "minor", x: 0.9, y: 0.5 }, alice.id),
      handleBoardPinAction(shared, {
        action: { type: "add", noteId: "", x: 100, y: 100 }
      }, alice.id),
      handleBoardPinAction(shared, {
        action: { type: "add", noteId: "", x: 200, y: 200 }
      }, alice.id)
    ];
    release();
    await Promise.all(writes);
    const anchors = Object.keys(layout.system.cards[a.id].anchors).filter(id => id !== "main");
    assert.equal(anchors.length, 2, "both concurrent anchors survive");
    assert.equal(Object.keys(layout.system.pins).length, 2, "both concurrent pins survive");
  } finally {
    layout.update = original;
  }
});

test("same-key relay anchor move is last-write-wins", async () => {
  const { shared, layout, alice } = await setup();
  const a = await makeKeyedNote(shared, "lww-a");
  addCard(layout, a.id, { lwwAnchor00000001: { kind: "minor", x: 0.5, y: 0.5 } });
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
    const first = handleMoveCardAnchor(shared, {
      noteId: a.id, anchorId: "lwwAnchor00000001", x: 0.2, y: 0.2
    }, alice.id);
    const second = handleMoveCardAnchor(shared, {
      noteId: a.id, anchorId: "lwwAnchor00000001", x: 0.8, y: 0.8
    }, alice.id);
    await second;
    assert.equal(layout.system.cards[a.id].anchors.lwwAnchor00000001.x, 0.8);
    release();
    await first;
    assert.equal(layout.system.cards[a.id].anchors.lwwAnchor00000001.x, 0.2,
      "the update that lands last wins");
  } finally {
    layout.update = original;
  }
});

test("pin delete vs move: delete first rejects the move, move first then delete wins", async () => {
  const { shared, layout, alice } = await setup();
  await layout.update({
    "system.pins.racePin000000001": { noteId: "", x: 10, y: 10, isDefault: false },
    "system.pins.racePin000000002": { noteId: "", x: 20, y: 20, isDefault: false }
  });
  await handleBoardPinAction(shared, {
    action: { type: "delete", ref: "p:racePin000000001" }
  }, alice.id);
  await handleBoardPinAction(shared, {
    action: { type: "move", ref: "p:racePin000000001", noteId: "", x: 50, y: 50 }
  }, alice.id);
  assert.equal(Object.hasOwn(layout.system.pins, "racePin000000001"), false,
    "a move after delete cannot recreate the deleted key");

  await handleBoardPinAction(shared, {
    action: { type: "move", ref: "p:racePin000000002", noteId: "", x: 40, y: 40 }
  }, alice.id);
  await handleBoardPinAction(shared, {
    action: { type: "delete", ref: "p:racePin000000002" }
  }, alice.id);
  assert.equal(layout.system.pins.racePin000000002, undefined,
    "a delete after a move removes the moved pin");
});

test("main-pin disable redistributes only affected keyed endpoint fields", async () => {
  const { shared, layout, alice } = await setup();
  const hub = await makeKeyedNote(shared, "hub");
  const source = await makeKeyedNote(shared, "source");
  const far = await makeKeyedNote(shared, "far");
  addCard(layout, hub.id);
  addCard(layout, source.id);
  addCard(layout, far.id);
  const affected = linkFields({
    id: "MainPinLink000001", targetId: hub.id, sourceAnchorId: "main",
    targetAnchorId: "main", label: "affected", color: "link1"
  });
  const unrelated = linkFields({
    id: "MainPinLink000002", targetId: far.id, sourceAnchorId: "main",
    targetAnchorId: "main", label: "unrelated", color: "link2"
  });
  await source.update({
    [`system.linkMap.${affected.id}`]: affected,
    [`system.linkMap.${unrelated.id}`]: unrelated
  });
  const pageWrites = trackWrites(source);
  const layoutWrites = trackWrites(layout);
  try {
    await handleSetMainPinEnabled(shared, {
      noteId: hub.id, enabled: false, undoId: "disableMain000001"
    }, alice.id);

    assert.equal(hub.system.attachment.mainPinEnabled, false);
    const changed = readLinks(source).find(link => link.id === affected.id);
    assert.equal(changed.label, "affected", "unrelated fields survive the redistribution");
    assert.equal(changed.color, "link1");
    assert.ok(changed.targetAnchorId && changed.targetAnchorId !== "main",
      "the endpoint moves to a redistribution anchor");
    const untouched = readLinks(source).find(link => link.id === unrelated.id);
    assert.deepEqual(untouched, unrelated, "the unrelated link is not rewritten");
    assertNoWholeLinkWrites(pageWrites.log);
    assertKeyedLayoutPaths(layoutWrites.log, [hub.id]);
    for (const changes of pageWrites.log) {
      for (const path of Object.keys(changes)) {
        assert.ok(path.startsWith(`system.linkMap.${affected.id}.`), path);
      }
    }

    await handleUndoPinChange(shared, { undoId: "disableMain000001" }, alice.id);
    assert.equal(hub.system.attachment.mainPinEnabled, true);
    assert.deepEqual(readLinks(source).find(link => link.id === affected.id), affected,
      "undo restores only the redistributed link fields");
  } finally {
    pageWrites.restore();
    layoutWrites.restore();
  }
});

test("pin merge moves keyed links across pages and undo clears the tombstone", async () => {
  const { shared, layout, alice } = await setup();
  const a = await makeKeyedNote(shared, "merge-a");
  const b = await makeKeyedNote(shared, "merge-b");
  const c = await makeKeyedNote(shared, "merge-c");
  addCard(layout, a.id);
  addCard(layout, b.id, { mergeMinor000001: { kind: "minor", x: 0.25, y: 0 } });
  addCard(layout, c.id);
  const link = linkFields({
    id: "MergeLink00000001", targetId: c.id, sourceAnchorId: "main",
    targetAnchorId: "main", label: "moves with the pin"
  });
  await a.update({ [`system.linkMap.${link.id}`]: link });
  const pageWrites = trackWrites(a);
  try {
    await handleBoardPinAction(shared, {
      action: { type: "merge", source: `n:${a.id}:main`, target: `n:${b.id}:mergeMinor000001`,
        undoId: "mergeKeyed0000001" }
    }, alice.id);

    assert.equal(a.system.attachment.mainPinEnabled, false);
    assert.deepEqual(readLinks(a), []);
    assert.equal(Object.hasOwn(a.system.linkMap, link.id), false);
    assert.ok(a.system.linkTombstones[link.id], "the source delete is tombstoned");
    const moved = readLinks(b);
    assert.equal(moved.length, 1);
    assert.equal(moved[0].id, link.id);
    assert.equal(moved[0].sourcePinRef, `n:${b.id}:mergeMinor000001`);
    assert.equal(moved[0].targetId, c.id);
    assertNoWholeLinkWrites(pageWrites.log);

    await handleUndoPinChange(shared, { undoId: "mergeKeyed0000001" }, alice.id);
    assert.equal(a.system.attachment.mainPinEnabled, true);
    assert.deepEqual(readLinks(a), [link], "the merge undo restores the original link");
    assert.equal(Object.hasOwn(a.system.linkTombstones, link.id), false,
      "undo clears the tombstone instead of leaving the link unreadable");
    assert.deepEqual(readLinks(b), []);
  } finally {
    pageWrites.restore();
  }
});

test("normalize keeps manual minors and folds legacy mains with per-anchor writes", async () => {
  const { shared, layout, alice } = await setup();
  const a = await makeKeyedNote(shared, "prune-a");
  const b = await makeKeyedNote(shared, "prune-b");
  addCard(layout, a.id, {
    referenced000001: { kind: "minor", x: 0.2, y: 0.5 },
    manual0000000001: { kind: "minor", x: 0.8, y: 0.5 },
    legacyMain00001: { kind: "main", x: 0.5, y: 0, createdBy: "" }
  });
  addCard(layout, b.id);
  await a.update({
    [`system.linkMap.ReferenceLink001`]: linkFields({
      id: "ReferenceLink001", targetId: b.id, sourceAnchorId: "referenced000001"
    })
  });
  const layoutWrites = trackWrites(layout);
  try {
    await handleNormalizePins(shared, {}, alice.id);
    assert.ok(layout.system.cards[a.id].anchors.referenced000001,
      "a referenced minor anchor is never pruned");
    assert.ok(layout.system.cards[a.id].anchors.manual0000000001,
      "a manually placed minor pin survives normalization, as before");
    assert.ok(layout.system.cards[a.id].anchors.main, "the main anchor is permanent");
    assert.equal(Object.hasOwn(layout.system.cards[a.id].anchors, "legacyMain00001"), false,
      "the non-canonical main id is folded into `main`");
    assertKeyedLayoutPaths(layoutWrites.log, [a.id, b.id]);
    for (const changes of layoutWrites.log) {
      for (const path of Object.keys(changes)) {
        assert.ok(path.startsWith(`system.cards.${a.id}.anchors.`), path);
      }
    }
  } finally {
    layoutWrites.restore();
  }
});

test("direct pins read keyed note links through the adapter", async () => {
  const { shared, layout, alice } = await setup();
  const a = await makeKeyedNote(shared, "direct-a");
  const b = await makeKeyedNote(shared, "direct-b");
  addCard(layout, a.id, { directAnchor00001: { kind: "minor", x: 0.4, y: 0.5 } });
  addCard(layout, b.id);
  await layout.update({
    "system.pins.directPin0000001": { noteId: "", x: 500, y: 500, isDefault: false }
  });
  await a.update({
    [`system.linkMap.DirectLink000001`]: linkFields({
      id: "DirectLink000001", targetId: b.id, sourceAnchorId: "directAnchor00001",
      sourcePinRef: "p:directPin0000001"
    })
  });
  const layoutWrites = trackWrites(layout);
  try {
    const anchor = await handleDirectRemoveCardAnchor(shared, {
      noteId: a.id, anchorId: "directAnchor00001"
    }, alice.id);
    assert.equal(anchor.status, "rejected");
    assert.equal(anchor.reason, "anchorReferencedByNoteLink");

    const pin = await handleDirectBoardPinAction(shared, {
      action: { type: "delete", ref: "p:directPin0000001" }
    }, alice.id);
    assert.equal(pin.status, "rejected");
    assert.equal(pin.reason, "pinReferencedByNoteLink");
    assert.equal(layoutWrites.log.length, 0, "a referenced key is never deleted");
    assert.ok(layout.system.cards[a.id].anchors.directAnchor00001);
    assert.ok(layout.system.pins.directPin0000001);
    assert.equal(readLinks(a).length, 1);
  } finally {
    layoutWrites.restore();
  }
});

test("a version-0 page is migrated once by a pin write and keeps its legacy array dormant", async () => {
  const { shared, layout, alice } = await setup();
  // Legacy page: version 0 and an array that still holds the link.
  const a = await JournalEntryPage.create({
    name: "legacy-a",
    type: `${MODULE_ID}.note`,
    system: {
      schemaVersion: 2, body: "# legacy-a", revision: 0, layout: "plain", skin: SKIN,
      attachment: { ...ATTACHMENT }, links: [], authorId: "", createdAt: 0, updatedAt: 0,
      deleted: null, lastSave: null, saveClaims: {}, linkStorageVersion: 0, linkMap: {}
    }
  }, { parent: shared });
  const b = await makeKeyedNote(shared, "legacy-b");
  addCard(layout, a.id, { legacyAnchor00001: { kind: "minor", x: 0.3, y: 0.5 } });
  addCard(layout, b.id);
  const link = linkFields({
    id: "LegacyLink0000001", targetId: b.id, sourceAnchorId: "legacyAnchor00001"
  });
  await a.update({ "system.links": [link] });
  const pageWrites = trackWrites(a);
  try {
    await handleMoveCardAnchor(shared, {
      noteId: a.id, anchorId: "legacyAnchor00001", x: 0.6, y: 0.5
    }, alice.id);
    assert.equal(a.system.linkStorageVersion, 1, "the pin write migrated the page");
    assert.deepEqual(a.system.links, [link], "the legacy array is left dormant, not rewritten");
    assert.equal(a.system.linkMap[link.id].id, link.id);
    assert.deepEqual(a.system.linkMap[link.id].sourcePoint, { x: 0.6, y: 0.5 });
    assert.equal(readLinks(a).length, 1);
    assertNoWholeLinkWrites(pageWrites.log);
    for (const changes of pageWrites.log) {
      for (const path of Object.keys(changes)) {
        assert.ok(
          path.startsWith("system.linkMap") || path === "system.linkStorageVersion"
            || path === "system.linkMigration",
          path
        );
      }
    }
  } finally {
    pageWrites.restore();
  }
});

test("mixed keyed/v0 normalization promotes, merges and canonicalizes with keyed writes", async () => {
  const { shared, layout, alice } = await setup();
  const target = await makeKeyedNote(shared, "mix-target");
  const promote = await JournalEntryPage.create({
    name: "mix-promote", type: `${MODULE_ID}.note`,
    system: {
      schemaVersion: 2, body: "# mix-promote", revision: 0, layout: "plain", skin: SKIN,
      attachment: { ...ATTACHMENT }, links: [], authorId: "", createdAt: 0, updatedAt: 0,
      deleted: null, lastSave: null, saveClaims: {}, linkStorageVersion: 0, linkMap: {}
    }
  }, { parent: shared });
  const merge = await makeKeyedNote(shared, "mix-merge");
  const canon = await makeKeyedNote(shared, "mix-canon");
  addCard(layout, target.id);
  addCard(layout, promote.id);
  addCard(layout, merge.id, {
    mergeMinor00001: { kind: "minor", x: 0.2, y: 0.5 },
    mergeMinor00002: { kind: "minor", x: 0.2, y: 0.5 }
  });
  addCard(layout, canon.id, {
    legacyMain00001: { kind: "main", x: 0.5, y: 0, createdBy: "" }
  });
  const promoteLink = linkFields({
    id: "MixPromote000001", targetId: target.id, targetAnchorId: "main",
    sourcePoint: { x: 0.4, y: 0.6 }, sourceSide: "right"
  });
  delete promoteLink.sourceAnchorId;
  const mergeLink = linkFields({
    id: "MixMerge00000001", targetId: target.id, sourceAnchorId: "mergeMinor00002"
  });
  const canonLink = linkFields({
    id: "MixCanon00000001", targetId: canon.id, targetAnchorId: "legacyMain00001"
  });
  await promote.update({ "system.links": [promoteLink] });
  await merge.update({ [`system.linkMap.${mergeLink.id}`]: mergeLink });
  await canon.update({ [`system.linkMap.${canonLink.id}`]: canonLink });

  const pageWrites = trackWrites(promote);
  const layoutWrites = trackWrites(layout);
  try {
    await handleNormalizePins(shared, {}, alice.id);

    // Promotion: the point-only endpoint gains a stable minor anchor on its owner card.
    assert.equal(promote.system.linkStorageVersion, 1);
    assert.deepEqual(promote.system.links, [promoteLink], "legacy array stays dormant");
    const promotedLink = readLinks(promote)[0];
    assert.ok(promotedLink.sourceAnchorId, "the legacy endpoint was promoted");
    assert.equal(
      layout.system.cards[promote.id].anchors[promotedLink.sourceAnchorId].kind, "minor");
    assertNoWholeLinkWrites(pageWrites.log);

    // Merge: the two coincident minors fold into the deterministic first id.
    const mergedLink = readLinks(merge)[0];
    assert.equal(mergedLink.sourceAnchorId, "mergeMinor00001");
    assert.equal(Object.hasOwn(layout.system.cards[merge.id].anchors, "mergeMinor00002"), false);
    assert.deepEqual(layout.system.cards[merge.id].anchors.mergeMinor00001,
      { kind: "minor", x: 0.2, y: 0.5 });

    // Canonicalization: the legacy main id is folded into `main` and the link follows.
    assert.equal(readLinks(canon)[0].targetAnchorId, "main");
    assert.equal(layout.system.cards[canon.id].anchors.main.kind, "main");
    assert.equal(Object.hasOwn(layout.system.cards[canon.id].anchors, "legacyMain00001"), false);

    assertKeyedLayoutPaths(layoutWrites.log, [target.id, promote.id, merge.id, canon.id]);
    for (const changes of pageWrites.log) {
      for (const path of Object.keys(changes)) {
        assert.ok(
          path.startsWith("system.linkMap") || path === "system.linkStorageVersion"
            || path === "system.linkMigration",
          path
        );
      }
    }
  } finally {
    pageWrites.restore();
    layoutWrites.restore();
  }
});

test("canvas pin link refs resolve keyed note links", async () => {
  const { shared, layout } = await setup();
  const a = await makeKeyedNote(shared, "canvas-a");
  const b = await makeKeyedNote(shared, "canvas-b");
  addCard(layout, a.id, { canvasAnchor00001: { kind: "minor", x: 0.5, y: 0.5 } });
  addCard(layout, b.id);
  const link = linkFields({
    id: "CanvasLink0000001", targetId: b.id,
    sourceAnchorId: "canvasAnchor00001", targetAnchorId: "main"
  });
  await a.update({ [`system.linkMap.${link.id}`]: link });
  const controller = createPinController({
    layout: layout.system,
    notes: [a, b],
    pinLinks: {},
    pinsEnabled: true
  });
  const refs = controller.linkRefsFor(`n:${a.id}:canvasAnchor00001`);
  assert.equal(refs.has(`note:${a.id}:${link.id}`), true,
    "the canvas sees a reference stored only in linkMap");
});

test("no relay pin handler writes a whole link or layout map", async () => {
  const { shared, layout, alice } = await setup();
  const a = await makeKeyedNote(shared, "all-a");
  const b = await makeKeyedNote(shared, "all-b");
  addCard(layout, a.id, { allAnchor00000001: { kind: "minor", x: 0.5, y: 0.5 } });
  addCard(layout, b.id);
  await a.update({
    [`system.linkMap.AllLink000000001`]: linkFields({
      id: "AllLink000000001", targetId: b.id, sourceAnchorId: "allAnchor00000001"
    })
  });
  const pageWrites = trackWrites(a);
  const layoutWrites = trackWrites(layout);
  try {
    const added = await handleBoardPinAction(shared, {
      action: { type: "add", noteId: "", x: 300, y: 300 }
    }, alice.id);
    await handleAddCardAnchor(shared, { noteId: b.id, kind: "minor", x: 0.3, y: 0.4 }, alice.id);
    const freePin = Object.entries(layout.system.pins).find(([, pin]) => !pin.noteId)[0];
    await handleBoardPinAction(shared, {
      action: { type: "connect", source: `n:${a.id}:allAnchor00000001`, target: `p:${freePin}`,
        style: {} }
    }, alice.id);
    await handleMoveCardAnchor(shared, {
      noteId: a.id, anchorId: "allAnchor00000001", x: 0.6, y: 0.5
    }, alice.id);
    await handleDeletePins(shared, { refs: [`p:${freePin}`] }, alice.id);
    await handleRemoveCardAnchor(shared, { noteId: a.id, anchorId: "allAnchor00000001" }, alice.id);

    assertNoWholeLinkWrites(pageWrites.log);
    assertKeyedLayoutPaths(layoutWrites.log, [a.id, b.id]);
    assert.equal(added, undefined, "relay handler keeps its reply shape");
  } finally {
    pageWrites.restore();
    layoutWrites.restore();
  }
});

test("concurrent pin-link create and update on different keys both survive", async () => {
  const { shared, layout, alice } = await setup();
  await layout.update({
    "system.pins.chainPin00000001": { noteId: "", x: 10, y: 10, isDefault: false },
    "system.pins.chainPin00000002": { noteId: "", x: 20, y: 20, isDefault: false },
    "system.pins.chainPin00000003": { noteId: "", x: 30, y: 30, isDefault: false },
    "system.pinLinks.chainLink000001": {
      source: "p:chainPin00000001", target: "p:chainPin00000002",
      label: "", color: "link1", secondaryColor: "", material: "linen", thickness: 2.6,
      slack: 0.09, pattern: "continuous", ends: "standard"
    }
  });
  const original = layout.update.bind(layout);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let gated = 0;
  layout.update = async changes => {
    if (gated < 2) {
      gated += 1;
      await gate;
    }
    return original(changes);
  };
  try {
    const created = handleBoardPinAction(shared, {
      action: { type: "connect", source: "p:chainPin00000002", target: "p:chainPin00000003" }
    }, alice.id);
    const updated = handleBoardPinAction(shared, {
      action: { type: "updateLink", linkId: "chainLink000001", fields: { color: "link2" } }
    }, alice.id);
    release();
    await Promise.all([created, updated]);
    const links = Object.entries(layout.system.pinLinks);
    assert.equal(links.length, 2, "the concurrent pin link create survives");
    assert.equal(layout.system.pinLinks.chainLink000001.color, "link2");
    assert.equal(layout.system.pinLinks.chainLink000001.source, "p:chainPin00000001",
      "the update did not rewrite the link endpoints");
    assert.equal(links.some(([id]) => id !== "chainLink000001"), true);
  } finally {
    layout.update = original;
  }
});

test("same-key pin move is last-write-wins", async () => {
  const { shared, layout, alice } = await setup();
  await layout.update({
    "system.pins.lwwPin0000000001": { noteId: "", x: 10, y: 10, isDefault: false }
  });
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
    const first = handleBoardPinAction(shared, {
      action: { type: "move", ref: "p:lwwPin0000000001", noteId: "", x: 100, y: 100 }
    }, alice.id);
    const second = handleBoardPinAction(shared, {
      action: { type: "move", ref: "p:lwwPin0000000001", noteId: "", x: 200, y: 200 }
    }, alice.id);
    await second;
    assert.equal(layout.system.pins.lwwPin0000000001.x, 200);
    release();
    await first;
    assert.equal(layout.system.pins.lwwPin0000000001.x, 100,
      "the write that lands last wins");
  } finally {
    layout.update = original;
  }
});

test("anchor add vs move on the same card keeps both anchors", async () => {
  const { shared, layout, alice } = await setup();
  const a = await makeKeyedNote(shared, "addmove-a");
  addCard(layout, a.id, { existingAnchor0001: { kind: "minor", x: 0.1, y: 0.5 } });
  const original = layout.update.bind(layout);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let delayed = false;
  layout.update = async changes => {
    if (!delayed) {
      delayed = true;
      await gate;
    }
    return original(changes);
  };
  try {
    const added = handleAddCardAnchor(shared, {
      noteId: a.id, kind: "minor", x: 0.9, y: 0.5
    }, alice.id);
    const moved = handleMoveCardAnchor(shared, {
      noteId: a.id, anchorId: "existingAnchor0001", x: 0.2, y: 0.6
    }, alice.id);
    release();
    await Promise.all([added, moved]);
    const anchors = layout.system.cards[a.id].anchors;
    assert.equal(anchors.existingAnchor0001.x, 0.2);
    assert.equal(anchors.existingAnchor0001.y, 0.6, "the moved anchor keeps its new position");
    assert.equal(Object.keys(anchors).filter(id => id !== "main").length, 2,
      "the concurrently added anchor survives");
  } finally {
    layout.update = original;
  }
});
