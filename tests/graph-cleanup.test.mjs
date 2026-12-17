import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { isTombstoned, readLinks } from "../scripts/board/link-store.mjs";

const MODULE_ID = "fvtt-journalinator";
const NOTE_TYPE = `${MODULE_ID}.note`;

const gm = makeUser("GMuser0000000001", { isGM: true, name: "GM" });
const player = makeUser("Player0000000001", { name: "Player One" });
const env = installFoundry({ user: gm, users: [gm, player] });
const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
const socket = await import("../scripts/socket.mjs");
socket.registerSocket();

const layoutPage = containers.shared.pages.get(containers.ids.layoutPage);
const skin = () => ({
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
});

function setUser(user) {
  game.user = user;
}

async function createNote(fields = {}) {
  setUser(gm);
  return socket.requestEditReply({
    type: "createNote", body: "", layout: "plain", skin: skin(), x: 10, y: 20, ...fields
  });
}

async function write(message) {
  setUser(gm);
  return socket.requestWrite(message);
}

function keyedLink(id, targetId, fields = {}) {
  return {
    id,
    targetId,
    sourceAnchorId: "main",
    targetAnchorId: "main",
    direction: "one",
    label: id,
    color: "#000000",
    lineStyle: "solid",
    origin: "drawn",
    edited: false,
    createdBy: gm.id,
    routeAnchors: [],
    pins: [],
    ...fields
  };
}

/** Seed a version-1 page directly; cleanup must then use keyed paths only. */
async function seedKeyed(page, links, { tombstones = {} } = {}) {
  const linkMap = {};
  for (const entry of links) linkMap[entry.id] = entry;
  await page.update({
    "system.linkStorageVersion": 1,
    "system.linkMap": linkMap,
    "system.linkTombstones": tombstones
  });
}

function linkMapOf(page) {
  return page.system.linkMap ?? {};
}

/** Record the root keys of every update so broad writes are visible to assertions. */
function spyUpdates(page) {
  const changes = [];
  const original = page.update;
  page.update = async function update(next) {
    changes.push(Object.keys(next));
    return original.call(this, next);
  };
  return {
    changes,
    restore() { page.update = original; }
  };
}

async function quietErrors(fn) {
  const original = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = original;
  }
}

function assertNoBroadWrites(recorded) {
  for (const keys of recorded) {
    assert.ok(!keys.includes("system.links"), `unexpected whole links array write: ${keys}`);
    for (const field of ["system.cards", "system.labels", "system.pins", "system.pinLinks"]) {
      assert.ok(!keys.includes(field), `unexpected whole map write: ${keys}`);
    }
  }
}

test("soft delete and restore preserve keyed links and only patch route waypoints", async () => {
  const target = await createNote({ body: "keyed target", x: 10, y: 10 });
  const survivor = await createNote({ body: "keyed survivor", x: 400, y: 10 });
  const targetPage = containers.shared.pages.get(target.noteId);
  const survivorPage = containers.shared.pages.get(survivor.noteId);
  const routed = keyedLink("linkKeyed00000001", target.noteId, {
    label: "routed",
    routeAnchors: [{ noteId: target.noteId, anchorId: "main" }]
  });
  const unrelated = keyedLink("linkKeyed00000002", "noteElsewhere000001", {
    label: "unrelated",
    routeAnchors: [{ noteId: "noteElsewhere000001", anchorId: "main" }]
  });
  await seedKeyed(survivorPage, [routed, unrelated]);

  const survivorSpy = spyUpdates(survivorPage);
  const layoutSpy = spyUpdates(layoutPage);
  try {
    assert.equal(await write({ type: "deleteNote", noteId: target.noteId }), true);
    assert.ok(targetPage.system.deleted, "the target is trashed");
    assert.equal(survivorPage.system.linkStorageVersion, 1, "keyed storage stays authoritative");
    assert.deepEqual(linkMapOf(survivorPage).linkKeyed00000001.routeAnchors, [],
      "only the waypoint naming the trashed note is removed");
    assert.equal(linkMapOf(survivorPage).linkKeyed00000001.label, "routed");
    assert.deepEqual(linkMapOf(survivorPage).linkKeyed00000002, unrelated,
      "an unrelated link is byte-for-byte unchanged");

    assert.equal(await write({ type: "restoreNote", noteId: target.noteId }), true);
    assert.equal(targetPage.system.deleted, null, "the target is live again");
    assert.deepEqual(linkMapOf(survivorPage), {
      linkKeyed00000001: { ...routed, routeAnchors: [] },
      linkKeyed00000002: unrelated
    }, "restore never rewrites the survivor's keyed links");
    assert.deepEqual(readLinks(survivorPage).map(entry => entry.id),
      ["linkKeyed00000001", "linkKeyed00000002"]);
  } finally {
    survivorSpy.restore();
    layoutSpy.restore();
  }
  assertNoBroadWrites(survivorSpy.changes);
  assertNoBroadWrites(layoutSpy.changes);
});

test("a concurrent field edit survives route cleanup on the same and another link", async () => {
  const target = await createNote({ body: "concurrent target", x: 10, y: 10 });
  const survivor = await createNote({ body: "concurrent survivor", x: 400, y: 10 });
  const survivorPage = containers.shared.pages.get(survivor.noteId);
  await seedKeyed(survivorPage, [
    keyedLink("linkConcurrent0001", target.noteId, {
      label: "routed",
      routeAnchors: [{ noteId: target.noteId, anchorId: "main" }]
    }),
    keyedLink("linkConcurrent0002", "noteElsewhere000001", { label: "background" })
  ]);

  const original = survivorPage.update;
  let injected = false;
  survivorPage.update = async function update(changes) {
    if (!injected && Object.keys(changes).some(key => key.includes("routeAnchors"))) {
      injected = true;
      // A second client edits a different link between this cleanup's read and write.
      await original.call(this, { "system.linkMap.linkConcurrent0002.label": "edited by peer" });
    }
    return original.call(this, changes);
  };
  try {
    assert.equal(await write({ type: "deleteNote", noteId: target.noteId }), true);
    assert.equal(injected, true);
    assert.equal(linkMapOf(survivorPage).linkConcurrent0002.label, "edited by peer",
      "the concurrent edit is not overwritten");
    assert.deepEqual(linkMapOf(survivorPage).linkConcurrent0001.routeAnchors, []);
    assert.equal(linkMapOf(survivorPage).linkConcurrent0001.label, "routed");
  } finally {
    survivorPage.update = original;
  }
});

test("empty trash tombstones links into deleted notes and keeps unrelated link fields", async () => {
  const target = await createNote({ body: "trash target", x: 10, y: 10 });
  const survivor = await createNote({ body: "trash survivor", x: 400, y: 10 });
  const survivorPage = containers.shared.pages.get(survivor.noteId);
  const doomed = keyedLink("linkDoomed00000001", target.noteId, { label: "doomed" });
  const kept = keyedLink("linkKept000000001", "noteElsewhere000001", {
    label: "kept", color: "#123456", material: "ink", thickness: 3,
    routeAnchors: [{ noteId: "noteElsewhere000001", anchorId: "minor" }]
  });
  await seedKeyed(survivorPage, [doomed, kept]);

  const survivorSpy = spyUpdates(survivorPage);
  const layoutSpy = spyUpdates(layoutPage);
  try {
    assert.equal(await write({ type: "deleteNote", noteId: target.noteId }), true);
    assert.equal(await write({ type: "emptyTrash" }), true);
    assert.equal(containers.shared.pages.get(target.noteId), undefined);
    assert.equal(isTombstoned(survivorPage, "linkDoomed00000001"), true,
      "a permanently removed link leaves a tombstone");
    assert.equal(linkMapOf(survivorPage).linkDoomed00000001, undefined);
    assert.deepEqual(linkMapOf(survivorPage).linkKept000000001, kept,
      "unrelated link fields survive empty trash");
    assert.deepEqual(readLinks(survivorPage).map(entry => entry.id), ["linkKept000000001"]);
  } finally {
    survivorSpy.restore();
    layoutSpy.restore();
  }
  assertNoBroadWrites(survivorSpy.changes);
  assertNoBroadWrites(layoutSpy.changes);
});

test("empty-trash partial failure leaves unrelated cards, pins and labels intact", async () => {
  const target = await createNote({ body: "partial target", x: 10, y: 10 });
  const survivor = await createNote({ body: "partial survivor", x: 400, y: 10 });
  const targetPage = containers.shared.pages.get(target.noteId);
  const survivorPage = containers.shared.pages.get(survivor.noteId);
  await seedKeyed(survivorPage, [
    keyedLink("linkPartial0000001", target.noteId)
  ]);
  await layoutPage.update({
    "system.pins.attachedPin": { noteId: target.noteId, x: 0.5, y: 0.5, isDefault: false },
    "system.pins.freePin": { noteId: "", x: 800, y: 400, isDefault: false },
    "system.labels.attachedStamp": {
      text: "", x: 0, y: 0, size: 14, color: "#53936b", stamp: "compass",
      noteId: target.noteId, corner: "top-left"
    },
    "system.labels.freeStamp": {
      text: "", x: 0, y: 0, size: 14, color: "#53936b", stamp: "star",
      noteId: "", corner: "top-right"
    }
  });
  assert.equal(await write({ type: "deleteNote", noteId: target.noteId }), true);
  assert.ok(targetPage.system.deleted);

  const original = survivorPage.update;
  let failures = 1;
  survivorPage.update = async function update(changes) {
    if (failures > 0 && Object.keys(changes).some(key => key.includes("linkTombstones"))) {
      failures -= 1;
      throw new Error("survivor cleanup rejected");
    }
    return original.call(this, changes);
  };
  let failed;
  try {
    failed = await quietErrors(() => write({ type: "emptyTrash" }));
  } finally {
    survivorPage.update = original;
  }

  assert.equal(failed, false, "a partial cleanup is not acknowledged as success");
  assert.ok(targetPage.system.deleted, "the trash entry remains for a retry");
  assert.ok(layoutPage.system.pins.attachedPin, "the trashed note's pin is not lost");
  assert.ok(layoutPage.system.pins.freePin, "an unrelated pin is untouched");
  assert.ok(layoutPage.system.labels.attachedStamp, "the trashed note's stamp is not lost");
  assert.ok(layoutPage.system.labels.freeStamp, "an unrelated label is untouched");
  assert.ok(linkMapOf(survivorPage).linkPartial0000001, "the survivor link was not removed");
  assert.ok(layoutPage.system.cards[survivor.noteId], "surviving cards are untouched");

  // The retry starts from current data, applies the same narrow keys and completes.
  assert.equal(await write({ type: "emptyTrash" }), true);
  assert.equal(containers.shared.pages.get(target.noteId), undefined);
  assert.equal(layoutPage.system.pins.attachedPin, undefined);
  assert.ok(layoutPage.system.pins.freePin);
  assert.equal(layoutPage.system.labels.attachedStamp, undefined);
  assert.ok(layoutPage.system.labels.freeStamp);
});

test("a tombstoned link is never restored with the note", async () => {
  const target = await createNote({ body: "tombstone target", x: 10, y: 10 });
  const survivor = await createNote({ body: "tombstone survivor", x: 400, y: 10 });
  const targetPage = containers.shared.pages.get(target.noteId);
  const survivorPage = containers.shared.pages.get(survivor.noteId);
  const live = keyedLink("linkTombLive000001", "noteElsewhere000001");
  await seedKeyed(survivorPage, [live], {
    tombstones: {
      linkTombGone000001: { at: 5, by: gm.id, reason: "deleted" }
    }
  });
  const before = JSON.stringify(survivorPage.system);

  assert.equal(await write({ type: "deleteNote", noteId: target.noteId }), true);
  assert.equal(await write({ type: "restoreNote", noteId: target.noteId }), true);
  assert.equal(targetPage.system.deleted, null);
  assert.equal(isTombstoned(survivorPage, "linkTombGone000001"), true,
    "restore does not clear a tombstone");
  assert.equal(linkMapOf(survivorPage).linkTombGone000001, undefined,
    "restore does not recreate the deleted key");
  assert.deepEqual(readLinks(survivorPage).map(entry => entry.id), ["linkTombLive000001"]);
  assert.equal(JSON.stringify(survivorPage.system), before,
    "restore writes no link storage at all");
});

test("a late route cleanup on a trashed page does not revive it", async () => {
  const owner = await createNote({ body: "trashed route owner", x: 10, y: 10 });
  const laterTarget = await createNote({ body: "later target", x: 400, y: 10 });
  const ownerPage = containers.shared.pages.get(owner.noteId);
  await seedKeyed(ownerPage, [
    keyedLink("linkTrashedOwner01", laterTarget.noteId, {
      routeAnchors: [{ noteId: laterTarget.noteId, anchorId: "main" }]
    }),
    keyedLink("linkTrashedOwner02", "noteElsewhere000001", { label: "keep" })
  ]);
  assert.equal(await write({ type: "deleteNote", noteId: owner.noteId }), true);
  const deletedAt = JSON.stringify(ownerPage.system.deleted);
  assert.ok(deletedAt);

  assert.equal(await write({ type: "deleteNote", noteId: laterTarget.noteId }), true);
  assert.equal(JSON.stringify(ownerPage.system.deleted), deletedAt,
    "cleaning a trashed owner's route does not clear its deleted marker");
  assert.deepEqual(linkMapOf(ownerPage).linkTrashedOwner01.routeAnchors, []);
  assert.equal(linkMapOf(ownerPage).linkTrashedOwner02.label, "keep");
  assert.equal(ownerPage.system.linkStorageVersion, 1);
});

test("delete, restore and empty trash only write narrow graph keys", async () => {
  const target = await createNote({ body: "narrow target", x: 10, y: 10 });
  const survivor = await createNote({ body: "narrow survivor", x: 400, y: 10 });
  const survivorPage = containers.shared.pages.get(survivor.noteId);
  await seedKeyed(survivorPage, [
    keyedLink("linkNarrow00000001", target.noteId, {
      routeAnchors: [{ noteId: target.noteId, anchorId: "main" }]
    })
  ]);
  await layoutPage.update({
    "system.cards.narrowGhost0001": { x: 0, y: 0, anchors: { stale: { kind: "minor" } } }
  });

  const survivorSpy = spyUpdates(survivorPage);
  const layoutSpy = spyUpdates(layoutPage);
  try {
    assert.equal(await write({ type: "deleteNote", noteId: target.noteId }), true);
    assert.equal(await write({ type: "restoreNote", noteId: target.noteId }), true);
    assert.equal(await write({ type: "deleteNote", noteId: target.noteId }), true);
    assert.equal(await write({ type: "emptyTrash" }), true);
  } finally {
    survivorSpy.restore();
    layoutSpy.restore();
  }
  assertNoBroadWrites(survivorSpy.changes);
  assertNoBroadWrites(layoutSpy.changes);
  assert.equal(survivorPage.system.linkStorageVersion, 1);
});

test("permanent deletion stays GM-only", async () => {
  const target = await createNote({ body: "gm only target", x: 10, y: 10 });
  assert.equal(await write({ type: "deleteNote", noteId: target.noteId }), true);
  const { handleEmptyTrash } = await import("../scripts/socket/handlers/notes.mjs");
  assert.equal(await handleEmptyTrash(containers.shared, { type: "emptyTrash" }, player.id), false);
  assert.ok(containers.shared.pages.get(target.noteId), "a player cannot empty the trash");
});

test("emptying an empty trash writes nothing", async () => {
  // Clear any trash left by earlier cases so this test starts from a genuinely empty bin.
  await write({ type: "emptyTrash" });
  const spy = spyUpdates(layoutPage);
  try {
    assert.equal(await write({ type: "emptyTrash" }), false);
  } finally {
    spy.restore();
  }
  assert.deepEqual(spy.changes, []);
});
