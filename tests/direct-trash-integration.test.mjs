import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT } from "../scripts/store/write-mode.mjs";
import { setDirectSaveSettleMsForTests } from "../scripts/socket/direct-editor.mjs";

const gm = makeUser("TrashGM000000001", { isGM: true, name: "GM" });
const alice = makeUser("TrashAlice000001", { name: "Alice" });
const env = installFoundry({ user: gm, users: [gm, alice] });
const containers = await makeContainers(env);
await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
assert.equal((await reconcileDirectPermissions()).ok, true);
setDirectSaveSettleMsForTests(0);
const socket = await import("../scripts/socket.mjs");
globalThis.game.user = alice;

function layout() {
  return containers.shared.pages.get(containers.ids.layoutPage);
}

async function createNote() {
  const reply = await socket.requestEditReply({
    type: "createNote",
    body: "# Trash target\n\nKeep this body.",
    layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    x: 30, y: 40
  });
  assert.equal(reply.type, "noteCreated");
  return reply;
}

test("direct deleteNotes trashes the page and removes only its card", async () => {
  const created = await createNote();
  const page = containers.shared.pages.get(created.noteId);
  assert.ok(layout().system.cards[created.noteId]);
  const applied = await socket.requestWriteApplied({
    type: "deleteNotes", noteIds: [created.noteId], undoId: "TrashUndo0000001"
  });
  assert.equal(applied, true);
  assert.ok(page.system.deleted, "the page keeps its trash metadata");
  assert.equal(page.system.deleted.by, alice.id);
  assert.equal(page.system.body, "# Trash target\n\nKeep this body.");
  assert.equal(Object.hasOwn(layout().system.cards, created.noteId), false);
});

test("direct restoreNote puts the card back at the saved position and clears the marker", async () => {
  const created = await createNote();
  await socket.requestWriteApplied({
    type: "deleteNotes", noteIds: [created.noteId], undoId: "TrashUndo0000002"
  });
  await socket.requestWrite({ type: "restoreNote", noteId: created.noteId });
  const page = containers.shared.pages.get(created.noteId);
  assert.equal(page.system.deleted, null);
  assert.equal(layout().system.cards[created.noteId].x, 30);
  assert.equal(layout().system.cards[created.noteId].y, 40);
  assert.equal(page.system.body, "# Trash target\n\nKeep this body.");
});

test("a late move after trash cannot reduce restore to a partial card", async () => {
  const created = await createNote();
  const original = structuredClone(layout().system.cards[created.noteId]);
  await socket.requestWriteApplied({
    type: "deleteNotes", noteIds: [created.noteId], undoId: "TrashUndo0000004"
  });
  // Simulate a move request that read the live note before the delete and wrote only x/y after
  // the card key was removed. Restore must rebuild the saved card, not reuse this fragment.
  layout().system.cards[created.noteId] = { x: 900, y: 910 };
  await socket.requestWrite({ type: "restoreNote", noteId: created.noteId });
  const card = layout().system.cards[created.noteId];
  assert.equal(card.x, 900, "the later position is preserved");
  assert.equal(card.y, 910);
  assert.deepEqual(card.sizing, original.sizing);
  assert.ok(card.anchors?.main, "anchors are restored");
  assert.deepEqual(card.ports, original.ports);
});

test("a save after trash is rejected and does not revive the note", async () => {
  const created = await createNote();
  const grant = await socket.requestEditReply({
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "trash-save-session"
  });
  assert.equal(grant.type, "noteEditGranted");
  const blocked = await socket.requestWriteApplied({
    type: "deleteNotes", noteIds: [created.noteId], undoId: "TrashUndo0000003"
  });
  assert.equal(blocked, false, "even the current editor cannot trash the note");
  assert.equal(containers.shared.pages.get(created.noteId).system.deleted, null);
  await socket.requestEditReply({ type: "endNoteEdit", noteId: created.noteId, lease: grant.lease });
  await socket.requestWriteApplied({
    type: "deleteNotes", noteIds: [created.noteId], undoId: "TrashUndo0000003"
  });
  const bodyBefore = containers.shared.pages.get(created.noteId).system.body;
  const rejected = await socket.requestEditReply({
    type: "saveNoteBody",
    noteId: created.noteId,
    lease: grant.lease,
    sequence: 1,
    baseRevision: 0,
    body: "revived?",
    geometry: null,
    eventIds: []
  });
  assert.equal(rejected.type, "noteSaveRejected");
  assert.equal(rejected.reason, "leaseLost");
  assert.equal(containers.shared.pages.get(created.noteId).system.body, bodyBefore);
  assert.equal(Object.hasOwn(layout().system.cards, created.noteId), false);
});

test("permanent emptyTrash stays unavailable in direct mode", async () => {
  const reply = await socket.requestEditReply({ type: "emptyTrash" });
  assert.equal(reply.type, "writeRejected");
  assert.equal(reply.reason, "unsupportedDirect");
});

test("the trash toolbar button is available in direct mode", async () => {
  globalThis.foundry.applications = { api: { DialogV2: {} } };
  const { renderToolbar } = await import("../scripts/app/journal-app/topbar.mjs");
  const html = renderToolbar({
    context: {
      canManagePrivate: false, appearanceAvailable: true, themeList: [],
      themeChoice: "stylized", authors: [], directWrite: true, sharedWritable: true
    },
    privateView: false,
    offline: false,
    directWrite: true,
    selectionMode: "all",
    filterAuthors: new Set(),
    layoutFilter: "",
    excludeMainPins: false,
    sharedPinActive: false,
    privatePinActive: false
  });
  const button = html.match(/<button[^>]*journalinator-trash[^>]*>/)?.[0] ?? "";
  assert.ok(button, "the trash button is rendered");
  assert.doesNotMatch(button, /\bdisabled\b/,
    "direct mode can open the trash and restore with narrow writes");
});
