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
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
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
  return socket.requestEditReply(message);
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

/** Seed a version-1 page directly; direct cleanup must then use keyed paths only. */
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

function assertNoBroadWrites(recorded) {
  for (const keys of recorded) {
    assert.ok(!keys.includes("system.links"), `unexpected whole links array write: ${keys}`);
    for (const field of ["system.cards", "system.labels", "system.pins", "system.pinLinks"]) {
      assert.ok(!keys.includes(field), `unexpected whole map write: ${keys}`);
    }
  }
}

test("direct soft delete and restore keep keyed links intact and write only narrow keys", async () => {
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
  const survivorBefore = structuredClone(survivorPage.system);

  const survivorSpy = spyUpdates(survivorPage);
  const layoutSpy = spyUpdates(layoutPage);
  try {
    const deleted = await write({ type: "deleteNote", noteId: target.noteId });
    assert.equal(deleted.type, "noteDeleteApplied");
    assert.ok(targetPage.system.deleted, "the target is trashed");
    assert.deepEqual(survivorPage.system, survivorBefore,
      "reversible delete does not rewrite another note's keyed links or waypoints");

    const restored = await write({ type: "restoreNote", noteId: target.noteId });
    assert.equal(restored.type, "noteRestoreApplied");
    assert.equal(targetPage.system.deleted, null, "the target is live again");
    assert.deepEqual(linkMapOf(survivorPage), {
      linkKeyed00000001: routed,
      linkKeyed00000002: unrelated
    }, "restore never rewrites the survivor's keyed links");
    assert.deepEqual(readLinks(survivorPage).map(entry => entry.id),
      ["linkKeyed00000001", "linkKeyed00000002"]);
  } finally {
    survivorSpy.restore();
    layoutSpy.restore();
  }
  assert.deepEqual(survivorSpy.changes, [], "direct trash/restore never writes an unrelated note page");
  assertNoBroadWrites(layoutSpy.changes);
});

test("a concurrent field edit survives direct delete and restore on another note", async () => {
  const target = await createNote({ body: "concurrent target", x: 10, y: 10 });
  const survivor = await createNote({ body: "concurrent survivor", x: 400, y: 10 });
  const survivorPage = containers.shared.pages.get(survivor.noteId);
  const kept = keyedLink("linkConcurrent0001", target.noteId, {
    label: "routed",
    routeAnchors: [{ noteId: target.noteId, anchorId: "main" }]
  });
  await seedKeyed(survivorPage, [kept]);
  await survivorPage.update({ "system.linkMap.linkConcurrent0001.label": "edited by peer" });

  const survivorBefore = structuredClone(survivorPage.system);
  assert.equal((await write({ type: "deleteNote", noteId: target.noteId })).type, "noteDeleteApplied");
  assert.equal((await write({ type: "restoreNote", noteId: target.noteId })).type, "noteRestoreApplied");
  assert.deepEqual(survivorPage.system, survivorBefore,
    "the concurrent edit and keyed map stay byte-identical across delete/restore");
  assert.equal(linkMapOf(survivorPage).linkConcurrent0001.label, "edited by peer");
  assert.deepEqual(linkMapOf(survivorPage).linkConcurrent0001.routeAnchors,
    [{ noteId: target.noteId, anchorId: "main" }]);
});

test("empty trash is refused explicitly in independent mode without touching keyed links", async () => {
  const target = await createNote({ body: "trash target", x: 10, y: 10 });
  const survivor = await createNote({ body: "trash survivor", x: 400, y: 10 });
  const survivorPage = containers.shared.pages.get(survivor.noteId);
  const doomed = keyedLink("linkDoomed00000001", target.noteId, { label: "doomed" });
  const kept = keyedLink("linkKept000000001", "noteElsewhere000001", {
    label: "kept", color: "#123456", material: "ink", thickness: 3,
    routeAnchors: [{ noteId: "noteElsewhere000001", anchorId: "minor" }]
  });
  await seedKeyed(survivorPage, [doomed, kept]);

  assert.equal((await write({ type: "deleteNote", noteId: target.noteId })).type, "noteDeleteApplied");
  const refused = await write({ type: "emptyTrash" });
  assert.equal(refused.type, "writeRejected");
  assert.equal(refused.reason, "unsupportedDirect");
  assert.ok(containers.shared.pages.get(target.noteId), "the trashed page remains recoverable");
  assert.equal(isTombstoned(survivorPage, "linkDoomed00000001"), false);
  assert.deepEqual(linkMapOf(survivorPage), {
    linkDoomed00000001: doomed,
    linkKept000000001: kept
  });
  assert.deepEqual(readLinks(survivorPage).map(entry => entry.id),
    ["linkDoomed00000001", "linkKept000000001"]);
});

test("empty-trash refusal leaves unrelated cards, pins, labels and survivor links intact", async () => {
  const target = await createNote({ body: "partial target", x: 10, y: 10 });
  const survivor = await createNote({ body: "partial survivor", x: 400, y: 10 });
  const targetPage = containers.shared.pages.get(target.noteId);
  const survivorPage = containers.shared.pages.get(survivor.noteId);
  await seedKeyed(survivorPage, [keyedLink("linkPartial0000001", target.noteId)]);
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
  assert.equal((await write({ type: "deleteNote", noteId: target.noteId })).type, "noteDeleteApplied");
  assert.equal((await write({ type: "deleteNotes", noteIds: [targetPage.id] })).type,
    "noteDeleteApplied");
  const refused = await write({ type: "emptyTrash" });
  assert.equal(refused.reason, "unsupportedDirect");
  assert.ok(targetPage.system.deleted, "the trash entry remains for a later GM cleanup");
  assert.ok(layoutPage.system.pins.attachedPin, "the trashed note's pin is not lost");
  assert.ok(layoutPage.system.pins.freePin, "an unrelated pin is untouched");
  assert.ok(layoutPage.system.labels.attachedStamp, "the trashed note's stamp is not lost");
  assert.ok(layoutPage.system.labels.freeStamp, "an unrelated label is untouched");
  assert.ok(linkMapOf(survivorPage).linkPartial0000001, "the survivor link was not removed");
  assert.ok(layoutPage.system.cards[survivor.noteId], "surviving cards are untouched");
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

  assert.equal((await write({ type: "deleteNote", noteId: target.noteId })).type, "noteDeleteApplied");
  assert.equal((await write({ type: "restoreNote", noteId: target.noteId })).type, "noteRestoreApplied");
  assert.equal(targetPage.system.deleted, null);
  assert.equal(isTombstoned(survivorPage, "linkTombGone000001"), true,
    "restore does not clear a tombstone");
  assert.equal(linkMapOf(survivorPage).linkTombGone000001, undefined,
    "restore does not recreate the deleted key");
  assert.deepEqual(readLinks(survivorPage).map(entry => entry.id), ["linkTombLive000001"]);
  assert.equal(JSON.stringify(survivorPage.system), before,
    "restore writes no link storage at all");
});

test("deleting a later note never revives or rewrites a trashed owner's links", async () => {
  const owner = await createNote({ body: "trashed route owner", x: 10, y: 10 });
  const laterTarget = await createNote({ body: "later target", x: 400, y: 10 });
  const ownerPage = containers.shared.pages.get(owner.noteId);
  await seedKeyed(ownerPage, [
    keyedLink("linkTrashedOwner01", laterTarget.noteId, {
      routeAnchors: [{ noteId: laterTarget.noteId, anchorId: "main" }]
    }),
    keyedLink("linkTrashedOwner02", "noteElsewhere000001", { label: "keep" })
  ]);
  assert.equal((await write({ type: "deleteNote", noteId: owner.noteId })).type, "noteDeleteApplied");
  const deletedAt = JSON.stringify(ownerPage.system.deleted);
  const linksAt = structuredClone(ownerPage.system.linkMap);
  assert.ok(deletedAt);

  assert.equal((await write({ type: "deleteNote", noteId: laterTarget.noteId })).type, "noteDeleteApplied");
  assert.equal(JSON.stringify(ownerPage.system.deleted), deletedAt,
    "deleting another note never clears the trashed owner's marker");
  assert.deepEqual(ownerPage.system.linkMap, linksAt,
    "a trashed owner's keyed links stay untouched");
  assert.equal(ownerPage.system.linkStorageVersion, 1);
});

test("delete and restore only write narrow graph keys and refusal writes nothing", async () => {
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
    assert.equal((await write({ type: "deleteNote", noteId: target.noteId })).type, "noteDeleteApplied");
    assert.equal((await write({ type: "restoreNote", noteId: target.noteId })).type, "noteRestoreApplied");
    assert.equal((await write({ type: "deleteNote", noteId: target.noteId })).type, "noteDeleteApplied");
    assert.equal((await write({ type: "emptyTrash" })).reason, "unsupportedDirect");
  } finally {
    survivorSpy.restore();
    layoutSpy.restore();
  }
  assert.deepEqual(survivorSpy.changes, []);
  assertNoBroadWrites(layoutSpy.changes);
  assert.equal(survivorPage.system.linkStorageVersion, 1);
});

test("permanent deletion stays GM-only and is unavailable through the direct socket", async () => {
  const target = await createNote({ body: "gm only target", x: 10, y: 10 });
  assert.equal((await write({ type: "deleteNote", noteId: target.noteId })).type, "noteDeleteApplied");
  const notesHandlers = await import("../scripts/socket/handlers/notes.mjs");
  assert.equal(typeof notesHandlers.handleEmptyTrash, "undefined",
    "the obsolete relay-only emptyTrash handler is removed");
  const refused = await write({ type: "emptyTrash" });
  assert.equal(refused.type, "writeRejected");
  assert.equal(refused.reason, "unsupportedDirect");
  assert.ok(containers.shared.pages.get(target.noteId), "trash remains guarded from shared cleanup");
});

test("empty trash refusal writes nothing to the layout", async () => {
  await write({ type: "restoreNote", noteId: [...containers.shared.pages.values()]
    .find(page => page.type === NOTE_TYPE && page.system.deleted)?.id ?? "" }).catch(() => {});
  const spy = spyUpdates(layoutPage);
  try {
    const refused = await write({ type: "emptyTrash" });
    assert.equal(refused.type, "writeRejected");
    assert.equal(refused.reason, "unsupportedDirect");
  } finally {
    spy.restore();
  }
  assert.deepEqual(spy.changes, []);
});
