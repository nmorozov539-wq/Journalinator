import { TEST_SUB_BOARDS, workspaceOnTestBoard } from "./board-fixtures.mjs";
import { makeNoteOnTestBoard } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser, JournalEntryPage } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID } from "../scripts/store/write-mode.mjs";
import { readLinks } from "../scripts/board/link-store.mjs";
import {
  beginDirectHistory, clearDirectHistory, directHistoryState, finishDirectHistory,
  replayDirectHistory
} from "../scripts/direct-history.mjs";
import { sharedSourceExpectation } from "../scripts/clipboard-model.mjs";
import { buildClipboardTransfer } from "../scripts/private-transfer.mjs";
import { privateStore } from "../scripts/store/private-store.mjs";
import { replayPrivateCanvas } from "../scripts/store/private-store/canvas-history.mjs";
import { withCanvasHistoryGroup } from "../scripts/canvas-history.mjs";

const gm = makeUser("DirectUndoGM0001", { isGM: true, name: "GM" });
const alice = makeUser("DirectUndoAlice1", { name: "Alice" });
const bob = makeUser("DirectUndoBob001", { name: "Bob" });
const env = installFoundry({ user: gm, users: [gm, alice, bob] });
const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", true);
assert.equal((await reconcileDirectPermissions()).ok, true);
const socket = await import("../scripts/socket.mjs");

const skin = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const clone = value => structuredClone(value);
const layout = () => containers.shared.pages.get(containers.ids.layoutPage);
const cards = () => layout().system.cards;
let notices = [];

function context(userId = game.user.id) {
  return {
    shared: containers.shared,
    userId,
    notify: message => notices.push(message)
  };
}

function resetHistory() {
  clearDirectHistory({ userId: game.user.id, shared: containers.shared });
  notices = [];
}

async function createNote(body = "# Note", x = 10, y = 20) {
  const reply = await socket.requestEditReply({
    type: "createNote", body, layout: "plain", skin, x, y
  });
  assert.equal(reply.type, "noteCreated");
  // Setup notes are not the step under test.
  clearDirectHistory({ userId: game.user.id, shared: containers.shared });
  return reply.noteId;
}

/** Mirrors the dispatcher patch: capture -> run -> record only a confirmed write. */
async function applyWrite(message) {
  const userId = game.user.id;
  const token = beginDirectHistory(message, { shared: containers.shared, userId });
  let result;
  try {
    result = await socket.requestWrite(message);
  } catch (error) {
    finishDirectHistory(token, false, context(userId));
    throw error;
  }
  const recorded = finishDirectHistory(token, result, context(userId));
  return { result, recorded };
}

async function applyReply(message) {
  const userId = game.user.id;
  const token = beginDirectHistory(message, { shared: containers.shared, userId });
  let reply;
  try {
    reply = await socket.requestEditReply(message);
  } catch (error) {
    finishDirectHistory(token, false, context(userId));
    throw error;
  }
  const recorded = finishDirectHistory(token, reply, context(userId));
  return { reply, recorded };
}

const undo = () => replayDirectHistory("undo", context());
const redo = () => replayDirectHistory("redo", context());
const state = () => directHistoryState({ userId: game.user.id, shared: containers.shared });

test("direct board pin add has conflict-safe undo and redo", async () => {
  game.user = alice;
  resetHistory();
  const added = await socket.requestEditReply({
    type: "boardPinAction", action: { type: "add", x: 4200, y: 4300 }
  });
  assert.equal(added.ok, true);
  assert.ok(layout().system.pins[added.pinId]);
  assert.equal(state().canUndo, true);
  assert.equal(await undo(), true);
  assert.equal(layout().system.pins[added.pinId], undefined);
  assert.equal(await redo(), true);
  assert.ok(layout().system.pins[added.pinId]);

  const other = await socket.requestEditReply({
    type: "boardPinAction", action: { type: "add", x: 4400, y: 4300 }
  });
  resetHistory();
  const exposed = await socket.requestEditReply({
    type: "boardPinAction", action: { type: "add", x: 4600, y: 4300 }
  });
  game.user = bob;
  const connected = await socket.requestEditReply({
    type: "boardPinAction", action: {
      type: "connect", source: `p:${exposed.pinId}`, target: `p:${other.pinId}`
    }
  });
  assert.equal(connected.ok, true);
  game.user = alice;
  assert.equal(await undo(), false, "undo must retain a pin another player linked");
  assert.ok(layout().system.pins[exposed.pinId]);
  assert.ok(layout().system.pinLinks[connected.linkId]);
  clearDirectHistory({ userId: bob.id, shared: containers.shared });
});

test("main-pin disable creates no direct history step", async () => {
  game.user=alice;
  const noteId=await createNote("# Permanent pin",4800,4800);
  resetHistory();
  const disabled=await socket.requestEditReply({type:"setMainPinEnabled",noteId,enabled:false});
  assert.notEqual(disabled?.ok,true);
  assert.equal(containers.shared.pages.get(noteId).system.attachment.mainPinEnabled,true);
  assert.equal(await undo(),false);
  const attachment=await socket.requestEditReply({type:"setNoteAttachment",noteIds:[noteId],
    fields:{mainPinEnabled:false}});
  assert.notEqual(attachment?.ok,true);
  assert.equal(await undo(),false);
});

test("single card move is one undo/redo step with the original narrow geometry", async () => {
  game.user = alice;
  resetHistory();
  const note = await createNote("# Move", 10, 20);
  const initial = clone(cards()[note]);
  const { result, recorded } = await applyWrite({ type: "moveCard", noteId: note, x: 100, y: 110 });
  assert.equal(result, true);
  assert.equal(recorded, true);
  assert.equal(state().canUndo, true);
  assert.equal(cards()[note].x, 100);

  assert.equal(await undo(), true);
  assert.equal(cards()[note].x, initial.x);
  assert.equal(cards()[note].y, initial.y);
  assert.equal(state().canRedo, true);

  assert.equal(await redo(), true);
  assert.equal(cards()[note].x, 100);
  assert.equal(cards()[note].y, 110);
});

test("group move is one gesture and refuses the whole undo when any card conflicts", async () => {
  game.user = alice;
  resetHistory();
  const a = await createNote("# A", 10, 20);
  const b = await createNote("# B", 30, 40);
  const initialA = clone(cards()[a]);
  const initialB = clone(cards()[b]);
  const { recorded } = await applyWrite({
    type: "moveCards",
    moves: [{ noteId: a, x: 200, y: 210 }, { noteId: b, x: 300, y: 310 }]
  });
  assert.equal(recorded, true);
  assert.equal(cards()[a].x, 200);
  assert.equal(cards()[b].x, 300);

  // A peer changes only one affected card after the gesture.
  await layout().update({ [`system.cards.${a}.x`]: 999 });
  notices = [];
  assert.equal(await undo(), false);
  assert.equal(cards()[a].x, 999, "the peer value is preserved");
  assert.equal(cards()[b].x, 300, "the other card is not half-undone");
  assert.ok(notices.some(message => /Undo\/Redo skipped/.test(message)), "an explicit stale notice is shown");
  assert.equal(state().canUndo, true, "the refused step stays available");

  // Restore the peer value and the same gesture undoes both cards together.
  await layout().update({ [`system.cards.${a}.x`]: 200 });
  assert.equal(await undo(), true);
  assert.equal(cards()[a].x, initialA.x);
  assert.equal(cards()[b].x, initialB.x);
  assert.equal(await redo(), true);
  assert.equal(cards()[a].x, 200);
  assert.equal(cards()[b].x, 300);
});

test("unrelated later peer changes survive a successful undo", async () => {
  game.user = alice;
  resetHistory();
  const a = await createNote("# A", 10, 20);
  const b = await createNote("# B", 30, 40);
  const initialA = clone(cards()[a]);
  await applyWrite({ type: "moveCard", noteId: a, x: 300, y: 310 });
  await layout().update({
    [`system.cards.${a}.rotation`]: 0.5,
    [`system.cards.${b}.x`]: 777
  });
  assert.equal(await undo(), true);
  assert.equal(cards()[a].x, initialA.x);
  assert.equal(cards()[a].rotation, 0.5, "another field on the same card is preserved");
  assert.equal(cards()[b].x, 777, "an unrelated card is preserved");
});

test("link create and update undo/redo through keyed storage", async () => {
  game.user = alice;
  resetHistory();
  const source = await createNote("# Source", 10, 20);
  const target = await createNote("# Target", 30, 40);
  const { result, recorded } = await applyWrite({
    type: "createLink", sourceId: source, targetId: target,
    sourceAnchorId: "main", targetAnchorId: "main"
  });
  assert.equal(result, true);
  assert.equal(recorded, true);
  const page = containers.shared.pages.get(source);
  assert.equal(page.system.linkStorageVersion, 1);
  assert.equal(readLinks(page).length, 1);
  const link = clone(readLinks(page)[0]);

  assert.equal(await undo(), true);
  assert.equal(readLinks(page).length, 0, "the new link key is removed");
  assert.equal(await redo(), true);
  assert.deepEqual(readLinks(page)[0], link, "redo restores the exact link and id");

  const { recorded: updated } = await applyWrite({
    type: "updateLink", noteId: source, linkId: link.id, fields: { label: "Clue" }
  });
  assert.equal(updated, true);
  assert.equal(readLinks(page)[0].label, "Clue");
  assert.equal(await undo(), true);
  assert.equal(readLinks(page)[0].label, "");
  assert.equal(await redo(), true);
  assert.equal(readLinks(page)[0].label, "Clue");
});

test("link delete undo re-adds the exact link and clears its tombstone", async () => {
  game.user = alice;
  resetHistory();
  const source = await createNote("# Source", 10, 20);
  const target = await createNote("# Target", 30, 40);
  await applyWrite({
    type: "createLink", sourceId: source, targetId: target,
    sourceAnchorId: "main", targetAnchorId: "main"
  });
  const page = containers.shared.pages.get(source);
  const link = clone(readLinks(page)[0]);
  const { recorded } = await applyWrite({ type: "deleteLink", noteId: source, linkId: link.id });
  assert.equal(recorded, true);
  assert.equal(readLinks(page).length, 0);
  assert.ok(Object.hasOwn(page.system.linkTombstones, link.id));

  assert.equal(await undo(), true);
  assert.deepEqual(readLinks(page)[0], link, "the exact stored link is restored");
  assert.equal(Object.hasOwn(page.system.linkTombstones, link.id), false,
    "the tombstone is cleared explicitly");

  assert.equal(await redo(), true);
  assert.equal(readLinks(page).length, 0);
  assert.ok(Object.hasOwn(page.system.linkTombstones, link.id), "redo deletes it again");
});

test("a peer change to the same link field refuses the undo and is preserved", async () => {
  game.user = alice;
  resetHistory();
  const source = await createNote("# Source", 10, 20);
  const target = await createNote("# Target", 30, 40);
  await applyWrite({
    type: "createLink", sourceId: source, targetId: target,
    sourceAnchorId: "main", targetAnchorId: "main"
  });
  const page = containers.shared.pages.get(source);
  const linkId = readLinks(page)[0].id;
  await applyWrite({ type: "updateLink", noteId: source, linkId, fields: { label: "Mine" } });
  assert.equal(readLinks(page)[0].label, "Mine");

  await page.update({ [`system.linkMap.${linkId}.label`]: "Peer" });
  notices = [];
  assert.equal(await undo(), false);
  assert.equal(readLinks(page)[0].label, "Peer");
  assert.equal(state().canUndo, true);
  assert.ok(notices.some(message => /Undo\/Redo skipped/.test(message)));
});

test("trash delete and restore undo/redo with the saved card and marker", async () => {
  game.user = alice;
  resetHistory();
  const note = await createNote("# Trash", 30, 40);
  const page = containers.shared.pages.get(note);
  const originalCard = clone(cards()[note]);
  const { reply, recorded } = await applyReply({
    type: "deleteNotes", noteIds: [note], undoId: foundry.utils.randomID()
  });
  assert.equal(reply.type, "noteDeleteApplied");
  assert.equal(recorded, true);
  assert.ok(page.system.deleted);
  assert.equal(Object.hasOwn(cards(), note), false);

  assert.equal(await undo(), true);
  assert.equal(page.system.deleted, null);
  assert.deepEqual(cards()[note], originalCard);
  assert.equal(page.system.body, "# Trash", "text is never part of the canvas history");

  assert.equal(await redo(), true);
  assert.ok(page.system.deleted);
  assert.equal(Object.hasOwn(cards(), note), false);
});

test("restore undo re-trashes with its exact marker and redo restores the card", async () => {
  game.user = alice;
  resetHistory();
  const note = await createNote("# Restore", 15, 25);
  const page = containers.shared.pages.get(note);
  // Trash without recording, then clear so only the restore is in this stack.
  await socket.requestEditReply({
    type: "deleteNotes", noteIds: [note], undoId: foundry.utils.randomID()
  });
  resetHistory();
  const marker = clone(page.system.deleted);
  const { reply, recorded } = await applyReply({ type: "restoreNote", noteId: note });
  assert.equal(reply.type, "noteRestoreApplied");
  assert.equal(recorded, true);
  assert.equal(page.system.deleted, null);

  assert.equal(await undo(), true);
  assert.deepEqual(page.system.deleted, marker);
  assert.equal(Object.hasOwn(cards(), note), false);

  assert.equal(await redo(), true);
  assert.equal(page.system.deleted, null);
  assert.ok(cards()[note]);
});

test("refused and partial restores record no direct undo step and keep trash recoverable", async () => {
  game.user = alice;
  resetHistory();
  const note = await createNote("# Failed restore", 30, 40);
  const page = containers.shared.pages.get(note);
  await socket.requestEditReply({
    type: "deleteNotes", noteIds: [note], undoId: foundry.utils.randomID()
  });
  resetHistory();
  const boardsBefore = clone(layout().system.subBoards);
  layout().system.subBoards = {};
  try {
    const { reply, recorded } = await applyReply({ type: "restoreNote", noteId: note });
    assert.equal(reply.type, "noteRestoreRejected");
    assert.equal(reply.ok, false);
    assert.equal(recorded, false);
    assert.equal(state().canUndo, false);
    assert.equal(state().canRedo, false);
    assert.ok(page.system.deleted);
    assert.equal(Object.hasOwn(cards(), note), false);
    assert.equal(await undo(), false);
  } finally {
    layout().system.subBoards = boardsBefore;
  }

  const originalPageUpdate = page.update.bind(page);
  page.update = async changes => {
    if (Object.hasOwn(changes, "system.deleted")) throw new Error("marker clear rejected");
    return originalPageUpdate(changes);
  };
  let partial;
  try {
    partial = await applyReply({ type: "restoreNote", noteId: note });
  } finally {
    page.update = originalPageUpdate;
  }
  assert.equal(partial.reply.type, "noteRestorePartial");
  assert.equal(partial.recorded, false);
  assert.equal(state().canUndo, false, "a half-durable restore creates no history step");
  assert.ok(page.system.deleted);
  assert.ok(cards()[note]);

  const retried = await applyReply({ type: "restoreNote", noteId: note });
  assert.equal(retried.reply.type, "noteRestoreApplied");
  assert.equal(retried.recorded, true);
  assert.equal(page.system.deleted, null);
  assert.equal(state().canUndo, true, "only the confirmed retry enters history");
  assert.ok(cards()[note]);
});

test("layer and label writes undo/redo without touching other keys", async () => {
  game.user = alice;
  resetHistory();
  const note = await createNote("# Layers", 10, 20);
  const beforeLayer = cards()[note].layer;
  await applyWrite({ type: "setCardLayers", entries: [{ noteId: note, layer: 4 }] });
  assert.equal(cards()[note].layer, 4);
  assert.equal(await undo(), true);
  assert.deepEqual(cards()[note].layer, beforeLayer);
  assert.equal(await redo(), true);
  assert.equal(cards()[note].layer, 4);

  resetHistory();
  await applyWrite({ type: "addLabel", text: "Hello", x: 5, y: 6 });
  const labels = () => layout().system.labels;
  const ids = Object.keys(labels());
  assert.equal(ids.length, 1);
  const labelId = ids[0];
  const added = clone(labels()[labelId]);
  assert.equal(await undo(), true);
  assert.equal(labels()[labelId], undefined);
  assert.equal(await redo(), true);
  assert.deepEqual(labels()[labelId], added);

  await applyWrite({ type: "updateLabel", labelId, text: "Changed" });
  assert.equal(labels()[labelId].text, "Changed");
  assert.equal(await undo(), true);
  assert.equal(labels()[labelId].text, "Hello");
  assert.equal(await redo(), true);
  assert.equal(labels()[labelId].text, "Changed");

  const beforeRemove = clone(labels()[labelId]);
  await applyWrite({ type: "removeLabel", labelId });
  assert.equal(labels()[labelId], undefined);
  assert.equal(await undo(), true);
  assert.deepEqual(labels()[labelId], beforeRemove);
  assert.equal(await redo(), true);
  assert.equal(labels()[labelId], undefined);
});

test("one grouped mixed selection is one direct undo step", async () => {
  game.user = alice;
  resetHistory();
  const source = await createNote("# Source", 10, 20);
  const target = await createNote("# Target", 30, 40);
  await applyWrite({ type: "addLabel", text: "Selection", x: 7, y: 8 });
  const labelId = Object.keys(layout().system.labels)[0];
  await applyWrite({
    type: "createLink", sourceId: source, targetId: target,
    sourceAnchorId: "main", targetAnchorId: "main"
  });
  const page = containers.shared.pages.get(source);
  const linkId = readLinks(page)[0].id;
  resetHistory();

  let linkTask;
  let labelTask;
  withCanvasHistoryGroup(() => {
    linkTask = applyWrite({ type: "deleteLink", noteId: source, linkId });
    labelTask = applyWrite({ type: "removeLabel", labelId });
  });
  await Promise.all([linkTask, labelTask]);
  assert.equal(readLinks(page).length, 0);
  assert.equal(layout().system.labels[labelId], undefined);

  assert.equal(await undo(), true, "one Undo covers both selected categories");
  assert.equal(readLinks(page)[0].id, linkId);
  assert.equal(layout().system.labels[labelId].text, "Selection");
  assert.equal(await redo(), true);
  assert.equal(readLinks(page).length, 0);
  assert.equal(layout().system.labels[labelId], undefined);
});

test("a peer label edit refuses the whole label undo", async () => {
  game.user = alice;
  resetHistory();
  await createNote("# Label", 10, 20);
  await applyWrite({ type: "addLabel", text: "Hello", x: 5, y: 6 });
  const labelId = Object.keys(layout().system.labels)[0];
  await applyWrite({ type: "updateLabel", labelId, text: "Mine" });
  await layout().update({ [`system.labels.${labelId}.text`]: "Peer" });
  notices = [];
  assert.equal(await undo(), false);
  assert.equal(layout().system.labels[labelId].text, "Peer");
  assert.equal(state().canUndo, true);
  assert.ok(notices.some(message => /Undo\/Redo skipped/.test(message)));
});

test("refused, partial, unchanged and thrown writes never enter the stack", async () => {
  game.user = alice;
  resetHistory();
  const { result, recorded } = await applyWrite({
    type: "moveCard", noteId: "MissingNote00001", x: 1, y: 2
  });
  assert.equal(result, false);
  assert.equal(recorded, false);
  assert.equal(state().canUndo, false);

  const layers = await applyWrite({
    type: "setCardLayers", entries: [{ noteId: "MissingNote00001", layer: 2 }]
  });
  assert.equal(layers.result.type, "cardLayersRejected");
  assert.equal(layers.recorded, false);
  assert.equal(state().canUndo, false);

  const note = await createNote("# Throw", 10, 20);
  const token = beginDirectHistory({ type: "deleteNote", noteId: note },
    { shared: containers.shared, userId: game.user.id });
  assert.equal(finishDirectHistory(token, { type: "noteDeletePartial" }, context()), false);
  assert.equal(state().canUndo, false, "a partial trash batch records no step");

  const original = layout().update;
  layout().update = async () => { throw new Error("injected history failure"); };
  try {
    await assert.rejects(
      applyWrite({ type: "moveCard", noteId: note, x: 5, y: 6 }),
      /injected history failure/
    );
  } finally {
    layout().update = original;
  }
  assert.equal(state().canUndo, false, "a thrown write records no step");
});

test("shared and private histories are separate and user-scoped", async () => {
  game.user = alice;
  const bobNote = await createNote("# Bob", 50, 60);
  resetHistory();
  const note = await createNote("# Shared", 10, 20);
  const initial = clone(cards()[note]);
  await applyWrite({ type: "moveCard", noteId: note, x: 120, y: 130 });
  assert.equal(state().canUndo, true);

  try {
    game.user = bob;
    assert.equal(directHistoryState({ userId: bob.id, shared: containers.shared }).canUndo, false,
      "another user's direct stack is empty");
    const bobWrite = await applyWrite({ type: "moveCard", noteId: bobNote, x: 500, y: 510 });
    assert.equal(bobWrite.recorded, true);
    assert.equal(directHistoryState({ userId: bob.id, shared: containers.shared }).canUndo, true);
  } finally {
    game.user = alice;
  }
  assert.equal(directHistoryState({ userId: bob.id, shared: containers.shared }).canUndo, true,
    "Bob still owns his step");

  const page = await privateStore.createFor(alice);
  let status = privateStore.inspectWorkspace(page);
  status.workspace = workspaceOnTestBoard(status.workspace);
  const made = makeNoteOnTestBoard(privateStore, {
    body: "private text", cards: {}, notes: {}, x: 3, y: 4
  });
  status.workspace.notes[made.note.id] = made.note;
  status.workspace.layout.cards[made.note.id] = made.card;
  await privateStore.save(page, status.workspace, status.rev);
  status = privateStore.inspectWorkspace(page);
  status.workspace.layout.cards[made.note.id].x = 90;
  await privateStore.save(page, status.workspace, status.rev);

  assert.equal(await replayPrivateCanvas(privateStore, page, "undo"), true);
  assert.equal(privateStore.read(page).layout.cards[made.note.id].x, 3);
  assert.equal(state().canUndo, true, "private undo does not spend the shared stack");
  assert.equal(cards()[note].x, 120, "private undo does not touch the shared board");

  assert.equal(await undo(), true);
  assert.equal(cards()[note].x, initial.x);
  assert.equal(privateStore.read(page).layout.cards[made.note.id].x, 3,
    "shared undo does not touch the private workspace");
  assert.equal(cards()[bobNote].x, 500, "Alice's undo never spends Bob's step");
  assert.equal(directHistoryState({ userId: bob.id, shared: containers.shared }).canUndo, true);
});

const smallBoard = (x = 0, y = 0, width = 1200, height = 900, name = "A") => ({
  x, y, width, height, name, createdBy: alice.id
});

async function withBoards(boards, run) {
  const before = clone(layout().system.subBoards);
  layout().system.subBoards = clone(boards);
  try { return await run(); }
  finally { layout().system.subBoards = before; }
}

test("direct card history refuses a missing or resized board and preserves unrelated fields", async () => {
  game.user = alice;
  await withBoards({ a: smallBoard() }, async () => {
    resetHistory();
    const note = await createNote("# Placement", 100, 100);
    const page = containers.shared.pages.get(note);
    await layout().update({
      [`system.cards.${note}.x`]: 1030,
      [`system.cards.${note}.y`]: 200,
      [`system.cards.${note}.autoSizeOrigin`]: { x: 1150, y: 200 },
      [`system.cards.${note}.rotation`]: 0.7,
      [`system.cards.${note}.layer`]: 4,
      [`system.cards.${note}.boardId`]: "a"
    });
    resetHistory();
    assert.equal(await socket.requestWrite({ type: "moveCard", noteId: note, x: 100, y: 200 }), true);
    assert.equal(cards()[note].x, 100);
    assert.deepEqual(cards()[note].autoSizeOrigin, { x: 220, y: 200 });
    // An unrelated damaged record never blocks this step.
    await layout().update({
      "system.cards.damagedUnrelated": { x: 9999, y: 9999, boardId: "gone" }
    });
    await layout().update({ "system.subBoards.a.width": 1000 });
    notices = [];
    assert.equal(await undo(), false);
    assert.equal(cards()[note].x, 100, "off-board destination is refused");
    assert.deepEqual(cards()[note].autoSizeOrigin, { x: 220, y: 200 });
    assert.equal(cards()[note].rotation, 0.7);
    assert.equal(cards()[note].layer, 4);
    assert.equal(cards().damagedUnrelated.boardId, "gone", "unrelated damaged data survives");
    assert.equal(state().canUndo, true, "the refused step stays on the stack");
    assert.ok(notices.some(message => /Undo\/Redo skipped/.test(message)));

    await layout().update({ "system.subBoards.a.width": 1200 });
    assert.equal(await undo(), true);
    assert.equal(cards()[note].x, 1030);
    assert.deepEqual(cards()[note].autoSizeOrigin, { x: 1150, y: 200 });
    assert.equal(cards()[note].rotation, 0.7, "unrelated field on the same member survives");
    assert.equal(cards()[note].layer, 4);
    assert.equal(cards().damagedUnrelated.boardId, "gone");

    assert.equal(await redo(), true);
    await layout().update({ "system.subBoards.-=a": null });
    notices = [];
    assert.equal(await undo(), false, "a deleted target board is not resurrected through undo");
    assert.equal(cards()[note].x, 100);
    assert.equal(layout().system.subBoards.a, undefined);
    assert.equal(state().canUndo, true);
    await layout().update({ "system.subBoards.a": smallBoard() });
    assert.equal(await undo(), true);
    assert.equal(cards()[note].x, 1030);
    delete cards().damagedUnrelated;
    void page;
  });
});

test("direct loose pin history redo refuses stale board placement and converges after repair", async () => {
  game.user = alice;
  await withBoards({ a: smallBoard() }, async () => {
    resetHistory();
    const added = await socket.requestEditReply({
      type: "boardPinAction", action: { type: "add", x: 1150, y: 450, boardId: "a" }
    });
    assert.equal(added.ok, true);
    assert.equal(layout().system.pins[added.pinId].boardId, "a");
    assert.equal(await undo(), true);
    assert.equal(layout().system.pins[added.pinId], undefined);
    await layout().update({ "system.subBoards.a.width": 800 });
    notices = [];
    assert.equal(await redo(), false, "a resized board must not accept the stale pin assignment");
    assert.equal(layout().system.pins[added.pinId], undefined);
    assert.equal(state().canRedo, true);
    assert.ok(notices.some(message => /Undo\/Redo skipped/.test(message)));
    await layout().update({ "system.subBoards.a.width": 1200 });
    assert.equal(await redo(), true);
    assert.equal(layout().system.pins[added.pinId].x, 1150);
    assert.equal(await undo(), true);
    assert.equal(layout().system.pins[added.pinId], undefined);
  });
});

test("direct trash undo refuses a moved board and preserves the trashed graph until repaired", async () => {
  game.user = alice;
  await withBoards({ a: smallBoard() }, async () => {
    resetHistory();
    const note = await createNote("# Moved board trash", 100, 100);
    const page = containers.shared.pages.get(note);
    assert.equal((await socket.requestEditReply({
      type: "deleteNotes", noteIds: [note], undoId: foundry.utils.randomID()
    })).type, "noteDeleteApplied");
    const marker = clone(page.system.deleted);
    assert.ok(marker);
    await layout().update({ "system.subBoards.a": smallBoard(3000, 2000) });
    notices = [];
    assert.equal(await undo(), false, "trash undo never relocates an off-board restored card");
    assert.deepEqual(page.system.deleted, marker);
    assert.equal(Object.hasOwn(cards(), note), false);
    assert.equal(state().canUndo, true);
    assert.ok(notices.some(message => /Undo\/Redo skipped/.test(message)));
    await layout().update({ "system.subBoards.a": smallBoard() });
    assert.equal(await undo(), true);
    assert.equal(page.system.deleted, null);
    assert.ok(cards()[note]);
    assert.equal(page.system.body, "# Moved board trash");
    assert.equal(await redo(), true);
    assert.ok(page.system.deleted);
    assert.equal(Object.hasOwn(cards(), note), false);
  });
});

test("direct trash replay verifies fresh state, retries partial writes and preserves marker order", async () => {
  game.user = alice;
  await withBoards({ a: smallBoard() }, async () => {
    resetHistory();
    const note = await createNote("# Replay guard", 100, 100);
    const page = containers.shared.pages.get(note);
    const originalCard = clone(cards()[note]);
    assert.equal((await socket.requestEditReply({
      type: "deleteNotes", noteIds: [note], undoId: foundry.utils.randomID()
    })).type, "noteDeleteApplied");
    const marker = clone(page.system.deleted);
    assert.ok(marker);
    const snapshot = live => ({
      id: live.id, _id: live._id, name: live.name, type: live.type, parent: live.parent,
      ownership: structuredClone(live.ownership), flags: structuredClone(live.flags),
      system: structuredClone(live.system ?? {}),
      async update() { throw new Error("detached snapshot must not be updated"); }
    });
    const originalDatabase = JournalEntryPage.database;
    let calls = 0;
    let failAt = 5;
    JournalEntryPage.database = {
      async get(_DocumentClass, { query } = {}) {
        calls += 1;
        if (calls === failAt) throw new Error("fresh read failed");
        const live = containers.shared.pages.get(query?._id);
        return live ? [snapshot(live)] : [];
      }
    };
    try {
      notices = [];
      const layoutWrites = [];
      const noteWrites = [];
      const systemLayoutWrites = () => layoutWrites.filter(keys =>
        keys.some(key => key.startsWith("system.")));
      const originalLayoutUpdate = layout().update;
      const originalPageUpdate = page.update;
      layout().update = async function (changes) {
        layoutWrites.push(Object.keys(changes));
        return originalLayoutUpdate.call(this, changes);
      };
      page.update = async function (changes) {
        noteWrites.push(Object.keys(changes));
        return originalPageUpdate.call(this, changes);
      };
      try {
        assert.equal(await undo(), false, "a fresh read failure is not proof of success");
        assert.equal(page.system.deleted, null, "both live writes landed in restore order");
        assert.ok(cards()[note], "the card restore was ordered before the marker clear");
        assert.equal(systemLayoutWrites().length, 1);
        assert.equal(noteWrites.length, 1);
        assert.equal(state().canUndo, true, "unverified history is retained");
        assert.ok(notices.some(message => /Undo\/Redo failed/.test(message)));
        layoutWrites.length = 0;
        noteWrites.length = 0;
        failAt = -1;
        assert.equal(await undo(), true, "retry consumes the already-applied step");
        assert.equal(systemLayoutWrites().length, 0, "retry performs no duplicate layout mutation");
        assert.equal(noteWrites.length, 0, "retry performs no duplicate marker mutation");
        assert.equal(state().canUndo, false);
        assert.equal(state().canRedo, true);
        assert.equal(page.system.deleted, null);
        assert.deepEqual(cards()[note], originalCard);
        assert.equal(page.system.body, "# Replay guard");

        // Redo delete: the marker is written before the card is removed. Interrupt the card
        // removal, then retry without rewriting the marker.
        layout().update = async function (changes) {
          layoutWrites.push(Object.keys(changes));
          if (Object.keys(changes).some(key => key.startsWith("system."))) {
            throw new Error("card removal interrupted");
          }
          return originalLayoutUpdate.call(this, changes);
        };
        notices = [];
        assert.equal(await redo(), false);
        assert.ok(page.system.deleted);
        assert.deepEqual(page.system.deleted, marker, "redo marker is written first");
        assert.ok(cards()[note], "the card remains until the layout removal lands");
        assert.equal(systemLayoutWrites().length, 1);
        assert.equal(noteWrites.length, 1, "marker write happened before the failed removal");
        assert.equal(state().canRedo, true);
        layoutWrites.length = 0;
        noteWrites.length = 0;
        layout().update = async function (changes) {
          layoutWrites.push(Object.keys(changes));
          return originalLayoutUpdate.call(this, changes);
        };
        assert.equal(await redo(), true);
        assert.equal(page.system.deleted?.undoId, marker.undoId);
        assert.deepEqual(page.system.deleted, marker);
        assert.equal(Object.hasOwn(cards(), note), false);
        assert.equal(noteWrites.length, 0, "retry never rewrites the landed trash marker");
        assert.equal(systemLayoutWrites().length, 1, "only the missing card removal is retried");
        assert.equal(page.system.body, "# Replay guard");
      } finally {
        layout().update = originalLayoutUpdate;
        page.update = originalPageUpdate;
      }
    } finally {
      if (originalDatabase === undefined) delete JournalEntryPage.database;
      else JournalEntryPage.database = originalDatabase;
    }
  });
});

test("direct replay uses fresh persisted state as truth and never overwrites a peer value", async () => {
  game.user = alice;
  await withBoards({ a: smallBoard() }, async () => {
    resetHistory();
    const note = await createNote("# Fresh conflict", 100, 100);
    await layout().update({
      [`system.cards.${note}.x`]: 400,
      [`system.cards.${note}.y`]: 200,
      [`system.cards.${note}.autoSizeOrigin`]: { x: 520, y: 200 },
      [`system.cards.${note}.boardId`]: "a"
    });
    resetHistory();
    assert.equal(await socket.requestWrite({ type: "moveCard", noteId: note, x: 100, y: 200 }), true);
    const originalDatabase = JournalEntryPage.database;
    const snapshot = live => ({
      id: live.id, _id: live._id, name: live.name, type: live.type, parent: live.parent,
      ownership: structuredClone(live.ownership), flags: structuredClone(live.flags),
      system: structuredClone(live.system ?? {}),
      async update() { throw new Error("detached snapshot must not be updated"); }
    });
    JournalEntryPage.database = {
      async get(_DocumentClass, { query } = {}) {
        const live = containers.shared.pages.get(query?._id);
        if (!live) return [];
        const fresh = snapshot(live);
        if (live.id === containers.ids.layoutPage) fresh.system.cards[note].x = 777;
        return [fresh];
      }
    };
    let layoutWrites = 0;
    const originalLayoutUpdate = layout().update;
    layout().update = async function (changes) {
      layoutWrites += 1;
      return originalLayoutUpdate.call(this, changes);
    };
    try {
      notices = [];
      assert.equal(await undo(), false, "fresh peer value refuses the stale replay");
      assert.equal(layoutWrites, 0, "refused replay writes nothing");
      assert.equal(cards()[note].x, 100, "live value is also not partially overwritten");
      assert.equal(state().canUndo, true);
      assert.ok(notices.some(message => /Undo\/Redo skipped/.test(message)));
    } finally {
      layout().update = originalLayoutUpdate;
      if (originalDatabase === undefined) delete JournalEntryPage.database;
      else JournalEntryPage.database = originalDatabase;
    }
    assert.equal(await undo(), true);
    assert.equal(cards()[note].x, 400);
  });
});

test("direct replay refuses a locked note and keeps the step available", async () => {
  game.user = alice;
  const note = await createNote("# Locked history", 100, 100);
  await layout().update({
    [`system.cards.${note}.x`]: 300,
    [`system.cards.${note}.autoSizeOrigin`]: { x: 430, y: 100 }
  });
  resetHistory();
  assert.equal(await socket.requestWrite({ type: "moveCard", noteId: note, x: 400, y: 150 }), true);
  const edit = await import("../scripts/edit-session.mjs");
  const held = edit.grantLease({ noteId: note, userId: bob.id, clientSessionId: "history-lease" });
  try {
    notices = [];
    assert.equal(await undo(), false);
    assert.equal(cards()[note].x, 400);
    assert.equal(state().canUndo, true);
    assert.ok(notices.some(message => /editing/i.test(message)));
  } finally { edit.releaseLease(held.lease); }
  const { receiveDirectEditSession } = await import("../scripts/socket/direct-editor.mjs");
  const token = "a".repeat(32);
  const message = { noteId: note, userId: bob.id, clientSessionId: "history-peer", token };
  receiveDirectEditSession({ ...message, action: "active" }, bob.id);
  try {
    assert.equal(await undo(), false, "a live direct editor peer blocks replay");
    assert.equal(cards()[note].x, 400);
    assert.equal(state().canUndo, true);
  } finally { receiveDirectEditSession({ ...message, action: "release" }, bob.id); }
  assert.equal(await undo(), true);
  assert.equal(cards()[note].x, 300);
});

test("direct pin paths create pins and links as one undo step", async () => {
  game.user = alice;
  resetHistory();
  const a = await createNote("# Path A", 100, 100);
  const b = await createNote("# Path B", 500, 100);
  resetHistory();
  const { reply, recorded } = await applyReply({
    type: "boardPinAction",
    action: {
      type: "path",
      sourceRef: `n:${a}:main`,
      targetRef: `n:${b}:main`,
      pins: [{ x: 600, y: 500 }],
      style: { material: "linen", thickness: 3, slack: 0.1,
        pattern: "continuous", ends: "standard" }
    }
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.pinIds?.length, 1);
  assert.equal(reply.linkIds?.length, 2);
  assert.ok(layout().system.pins[reply.pinIds[0]]);
  assert.ok(reply.linkIds.every(id => layout().system.pinLinks[id]));
  assert.equal(recorded, true);
  assert.equal(await undo(), true);
  assert.equal(layout().system.pins[reply.pinIds[0]], undefined);
  assert.ok(reply.linkIds.every(id => layout().system.pinLinks[id] === undefined));
  assert.equal(await redo(), true);
  assert.ok(layout().system.pins[reply.pinIds[0]]);
  assert.ok(reply.linkIds.every(id => layout().system.pinLinks[id]));
  clearDirectHistory({ userId: alice.id, shared: containers.shared });
});

test("note creation is one direct undo step that keeps the text", async () => {
  resetHistory();
  const { noteId } = await socket.requestEditReply({
    type: "createNote", body: "# Fresh", layout: "plain", skin, x: 30, y: 40
  });
  const card = clone(cards()[noteId]);
  assert.equal(await undo(), true);
  assert.equal(cards()[noteId], undefined);
  assert.ok(containers.shared.pages.get(noteId).system.deleted);
  assert.equal(containers.shared.pages.get(noteId).system.body, "# Fresh");
  assert.equal(await redo(), true);
  assert.deepEqual(cards()[noteId], card);
  assert.ok(!containers.shared.pages.get(noteId).system.deleted);
});

test("shared paste and move are direct undo steps", async () => {
  resetHistory();
  const source = await createNote("# Copy me", 40, 40);
  const card = cards()[source];
  const moved = await socket.requestEditReply({
    type: "clipboardMoveShared", operationId: "undoMove1", noteIds: [source], freePinIds: [],
    expectation: sharedSourceExpectation(containers.shared.pages, layout().system, [source], []),
    dx: 20, dy: 0
  });
  assert.equal(moved.type, "clipboardMoveApplied", moved.reason);
  assert.equal(await undo(), true);
  assert.equal(cards()[source].x, card.x);

  resetHistory();
  const transfer = buildClipboardTransfer({ kind: "shared", pages: containers.shared.pages,
    layout: layout().system }, { noteIds: [source], freePinIds: [], fromUserId: alice.id });
  transfer.freePins = { pinUndo000000001: { x: 200, y: 200, boardId: card.boardId } };
  const pasted = await socket.requestEditReply({
    type: "clipboardPasteShared", operationId: "undoPaste1", transfer,
    placement: { x: 80, y: 80 }, offset: { x: 0, y: 0 }
  });
  assert.equal(pasted.type, "clipboardPasteApplied", pasted.reason);
  const [noteId] = pasted.noteIds;
  const pinId = pasted.freePinRefs[0].slice(2);
  assert.equal(await undo(), true);
  assert.equal(cards()[noteId], undefined);
  assert.equal(layout().system.pins[pinId], undefined);
  assert.equal(await redo(), true);
  assert.ok(cards()[noteId] && layout().system.pins[pinId]);
});

test("direct history stays bounded to the newest 100 steps", async () => {
  game.user = alice;
  resetHistory();
  const note = await createNote("# Bounded history", 10, 20);
  for (let index = 1; index <= 101; index += 1) {
    const { result, recorded } = await applyWrite({
      type: "moveCard", noteId: note, x: 100 + index, y: 20
    });
    assert.equal(result, true);
    assert.equal(recorded, true);
  }
  assert.equal(cards()[note].x, 201);
  for (let index = 0; index < 100; index += 1) {
    assert.equal(await undo(), true);
  }
  assert.equal(cards()[note].x, 101, "the oldest move was evicted from the bounded stack");
  assert.equal(state().canUndo, false);
  assert.equal(await undo(), false);
});

test("all shared history replay requires direct mode write access, even for the GM", async () => {
  game.user = gm;
  const note = await createNote("# GM gated history", 10, 20);
  resetHistory();
  const { result: first, recorded: firstRecorded } = await applyWrite({
    type: "moveCard", noteId: note, x: 100, y: 110
  });
  assert.equal(first, true);
  assert.equal(firstRecorded, true);
  const { result: second, recorded: secondRecorded } = await applyWrite({
    type: "moveCard", noteId: note, x: 200, y: 210
  });
  assert.equal(second, true);
  assert.equal(secondRecorded, true);
  assert.equal(cards()[note].x, 200);
  assert.equal(cards()[note].y, 210);

  // Leave both a past undo step and a future redo step available for the GM.
  assert.equal(await undo(), true);
  assert.equal(cards()[note].x, 100);
  assert.equal(cards()[note].y, 110);
  assert.equal(state().canUndo, true);
  assert.equal(state().canRedo, true);

  await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", false);
  const originalLayoutUpdate = layout().update;
  let layoutWrites = 0;
  layout().update = async function (changes) {
    layoutWrites += 1;
    return originalLayoutUpdate.call(this, changes);
  };
  try {
    notices = [];
    assert.equal(await undo(), false, "GM undo is refused while direct mode is disabled");
    assert.equal(await redo(), false, "GM redo is refused while direct mode is disabled");
    assert.equal(cards()[note].x, 100, "blocked undo/redo leaves the position unchanged");
    assert.equal(cards()[note].y, 110);
    assert.equal(layoutWrites, 0, "refused replay performs no writes before refusing");
    assert.equal(state().canUndo, true, "the blocked undo step remains available");
    assert.equal(state().canRedo, true, "the blocked redo step remains available");
    assert.ok(notices.length >= 2);
    assert.ok(notices.every(message => /Undo\/Redo failed/.test(message)),
      "disabled direct mode keeps the existing history failure reason");
  } finally {
    layout().update = originalLayoutUpdate;
    await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", true);
  }

  assert.equal(await redo(), true, "redo succeeds after re-enable");
  assert.equal(cards()[note].x, 200);
  assert.equal(cards()[note].y, 210);
  assert.equal(await undo(), true, "undo succeeds after re-enable");
  assert.equal(cards()[note].x, 100);
  assert.equal(cards()[note].y, 110);
});
