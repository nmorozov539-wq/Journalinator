import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import {
  ALLOW_PLAYERS_EDIT_SETTING, DIRECT_BACKUP_SETTING, directModeWritable,
  reconcileDirectPermissions, revokeDirectPermissions
} from "../scripts/store/direct-permissions.mjs";
import {
  MODULE_ID, ownershipLevel, participatingPlayerIds, sharedPageOwnership
} from "../scripts/store/write-mode.mjs";
import { setDirectSaveSettleMsForTests } from "../scripts/socket/direct-editor.mjs";

setDirectSaveSettleMsForTests(0);

const gm = makeUser("DirectGM00000001", { isGM: true, name: "GM" });
const alice = makeUser("DirectAlice00001", { name: "Alice" });
const bob = makeUser("DirectBob0000001", { name: "Bob" });
const env = installFoundry({ user: gm, users: [gm, alice, bob] });
const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
const socket = await import("../scripts/socket.mjs");

const skin = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };

function layout() {
  return containers.shared.pages.get(containers.ids.layoutPage);
}

function activity() {
  return containers.shared.pages.get(containers.ids.activityPage);
}

function historyPage() {
  return containers.history.pages.get(containers.ids.historyPage);
}

test("independent writing is always active and retains ownership helpers", async () => {
  assert.equal(Object.hasOwn(await import("../scripts/store/write-mode.mjs"), "isDirectWriteMode"), false,
    "the always-true direct-mode predicate is removed");
  assert.equal(directModeWritable(alice), false);
  assert.deepEqual(participatingPlayerIds([gm, alice, bob]), [alice.id, bob.id]);
  assert.deepEqual(sharedPageOwnership({ players: [gm, alice], gms: [gm] }), {
    default: -1,
    [alice.id]: 3,
    [gm.id]: 3
  });
});

test("GM setup grants parent and page ownership but protects hidden pages", async () => {
  // Foundry's real page default is INHERIT (-1), which is exactly the value that must not leak
  // parent OWNER into hidden pages.
  activity().ownership = { default: -1 };
  historyPage().ownership = { default: -1 };
  await game.settings.set(MODULE_ID, ALLOW_PLAYERS_EDIT_SETTING, true);
  const result = await reconcileDirectPermissions();
  assert.equal(result.ok, true);
  assert.equal(result.restored, false);
  assert.ok(game.settings.get(MODULE_ID, DIRECT_BACKUP_SETTING), "prior ownership is recorded");

  assert.equal(ownershipLevel(containers.shared.ownership, alice.id), 3);
  assert.equal(ownershipLevel(layout().ownership, alice.id), 3);
  assert.equal(activity().ownership.default, 0, "INHERIT is replaced by an explicit NONE");
  assert.equal(ownershipLevel(activity().ownership, alice.id), 0,
    "the activity page is not writable through parent ownership");
  assert.equal(ownershipLevel(activity().ownership, gm.id), 3);
  assert.equal(historyPage().ownership.default, 0, "INHERIT is replaced by an explicit NONE");
  assert.equal(ownershipLevel(historyPage().ownership, alice.id), 0,
    "the history page is not writable through parent ownership");
  assert.equal(ownershipLevel(historyPage().ownership, gm.id), 3);
  assert.equal(directModeWritable(alice), true);
});

test("a player creates and moves a shared note with no socket relay", async () => {
  globalThis.game.user = alice;
  const beforeSockets = env.socketLog.length;
  const created = await socket.requestEditReply({
    type: "createNote",
    body: "# Alice note\n\nCreated without a GM.",
    layout: "plain",
    skin,
    x: 40,
    y: 60,
    requestEdit: true
  });
  assert.equal(created.type, "noteCreated");
  assert.equal(typeof created.noteId, "string");
  assert.equal(created.editUnavailable, undefined, "the direct note opens the normal Markdown editor");
  const page = containers.shared.pages.get(created.noteId);
  assert.ok(page, "the page is written directly");
  assert.equal(ownershipLevel(page.ownership, alice.id), 3);
  assert.equal(ownershipLevel(page.ownership, bob.id), 3);
  assert.ok(layout().system.cards[created.noteId], "the card is written directly");
  assert.equal(env.socketLog.length, beforeSockets, "no GM-relay command leaves the client");

  await socket.requestWrite({ type: "moveCard", noteId: created.noteId, x: 222, y: 333 });
  assert.equal(layout().system.cards[created.noteId].x, 222);
  assert.equal(layout().system.cards[created.noteId].y, 333);
  assert.equal(env.socketLog.length, beforeSockets, "movement is also direct");
});

test("the same direct transport edits Markdown through begin, save and end", async () => {
  globalThis.game.user = alice;
  const noteId = [...containers.shared.pages.values()]
    .find(page => page.type === `${MODULE_ID}.note`)?.id;
  assert.ok(noteId);
  const grant = await socket.requestEditReply({
    type: "beginNoteEdit",
    noteId,
    clientSessionId: "DirectEditSession1"
  });
  assert.equal(grant.type, "noteEditGranted");
  assert.equal(grant.body.includes("Alice note"), true);
  const saved = await socket.requestEditReply({
    type: "saveNoteBody",
    noteId,
    lease: grant.lease,
    sequence: 1,
    baseRevision: grant.revision,
    body: "# Alice note\n\nEdited and saved without a GM.",
    geometry: null,
    eventIds: []
  });
  assert.equal(saved.type, "noteSaveAck");
  assert.equal(containers.shared.pages.get(noteId).system.revision, 1);
  assert.equal(containers.shared.pages.get(noteId).system.body,
    "# Alice note\n\nEdited and saved without a GM.");
  const ended = await socket.requestEditReply({
    type: "endNoteEdit",
    noteId,
    lease: grant.lease,
    sequence: 2,
    baseRevision: saved.revision,
    body: "# Alice note\n\nEdited and saved without a GM.",
    geometry: null,
    eventIds: []
  });
  assert.equal(ended.type, "noteEditEnded");
  assert.equal(ended.released, true);
});

test("an unsupported pin command is refused with a typed reply and no document change", async () => {
  const noteId = [...containers.shared.pages.values()]
    .find(page => page.type === `${MODULE_ID}.note`)?.id;
  assert.ok(noteId);
  const before = structuredClone(layout().system);
  const notices = env.notifications.length;
  const reply = await socket.requestEditReply({
    type: "undoPinChange",
    undoId: "missing-pin"
  });
  assert.equal(reply.type, "pinRejected");
  assert.equal(reply.reason, "unsupportedDirect");
  assert.deepEqual(layout().system, before);
  assert.ok(env.notifications.slice(notices).some(([level, text]) =>
    level === "warn" && /not available/i.test(text)));
});

test("a retry repairs a page whose layout card was lost", async () => {
  globalThis.game.user = alice;
  const first = await socket.requestEditReply({
    type: "createNote",
    body: "retry me",
    layout: "plain",
    skin,
    x: 10,
    y: 10,
    requestId: "DirectRetry000001"
  });
  assert.equal(first.type, "noteCreated");
  delete layout().system.cards[first.noteId];
  const second = await socket.requestEditReply({
    type: "createNote",
    body: "retry me",
    layout: "plain",
    skin,
    x: 10,
    y: 10,
    requestId: "DirectRetry000001"
  });
  assert.equal(second.type, "noteCreated");
  assert.equal(second.noteId, first.noteId, "the same operation id reuses the page");
  assert.ok(layout().system.cards[first.noteId], "the missing card is rebuilt");
});

test("revoking grants restores access and leaves new notes readable", async () => {
  globalThis.game.user = gm;
  const createdInDirect = [...containers.shared.pages.values()]
    .find(page => page.type === `${MODULE_ID}.note`);
  const result = await revokeDirectPermissions();
  assert.equal(result.restored, true);
  assert.equal(game.settings.get(MODULE_ID, DIRECT_BACKUP_SETTING), null,
    "the backup is consumed after rollback");
  assert.equal(ownershipLevel(containers.shared.ownership, alice.id), 0,
    "prior parent access was observer/none, so the direct grant is removed");
  assert.equal(ownershipLevel(layout().ownership, alice.id), 0);
  assert.equal(ownershipLevel(createdInDirect.ownership, alice.id), 2,
    "a page created during direct mode remains readable but not writable");
  assert.equal(directModeWritable(alice), false);
});
