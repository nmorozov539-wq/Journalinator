import { makeNoteOnTestBoard, TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCanvasHistory, matchesHistory, patchHistory } from "../scripts/canvas-history.mjs";
import { installFoundry, makeContainers, makeUser, JournalEntryPage } from "./fake-foundry.mjs";
import { privateStore } from "../scripts/store/private-store.mjs";
import { privateCanvasHistory, replayPrivateCanvas } from "../scripts/store/private-store/canvas-history.mjs";
import { resolveSkin } from "../scripts/skins/registry.mjs";
import {
  clearDirectHistory, directHistoryState, replayDirectHistory
} from "../scripts/direct-history.mjs";
import { receiveDirectEditSession } from "../scripts/socket/direct-editor.mjs";

const gm = makeUser("HistoryGM0000001", { isGM: true });
const player = makeUser("HistoryUser00001");
const env = installFoundry({ user: gm, users: [gm, player] });
const containers = await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
const layout = containers.shared.pages.get(containers.ids.layoutPage);
const socket = await import("../scripts/socket.mjs");
socket.registerSocket();

async function create(body = "# Text") {
  const reply = await socket.requestEditReply({
    type: "createNote", body, layout: "plain", skin: resolveSkin({}), x: 10, y: 20
  });
  assert.equal(reply.type, "noteCreated");
  return containers.shared.pages.get(reply.noteId);
}
const closeLease = async note => {
  const reply = await socket.requestEditReply({
    type: "beginNoteEdit", noteId: note.id, clientSessionId: "history-tab"
  });
  if (reply.lease) await socket.requestEditReply({
    type: "endNoteEdit", noteId: note.id, lease: reply.lease
  });
};
const replayShared = direction => replayDirectHistory(direction, {
  userId: gm.id, shared: containers.shared, notify: () => {}
});

test("direct shared history interleaves move, creation and deletion while preserving text", async () => {
  const note = await create("# Direct history");
  await closeLease(note);
  clearDirectHistory({ userId: gm.id, shared: containers.shared });
  await socket.requestWrite({ type: "moveCard", noteId: note.id, x: 70, y: 80 });
  assert.equal(layout.system.cards[note.id].x, 70);
  await note.update({ "system.body": "# Later text", "system.revision": 4 });
  assert.equal(await replayShared("undo"), true);
  assert.equal(layout.system.cards[note.id].x, 10);
  assert.equal(await replayShared("redo"), true);
  assert.equal(layout.system.cards[note.id].x, 70);
  assert.equal(note.system.body, "# Later text");
  assert.equal(note.system.revision, 4);

  await socket.requestWrite({ type: "deleteNotes", noteIds: [note.id], undoId: "HistDelete000001" });
  assert.ok(note.system.deleted);
  assert.equal(await replayShared("undo"), true);
  assert.equal(note.system.deleted, null);
  assert.equal(await replayShared("redo"), true);
  assert.ok(note.system.deleted);
  assert.equal(note.system.body, "# Later text");
  assert.equal(directHistoryState({ userId: gm.id, shared: containers.shared }).canUndo, true);
  assert.equal(directHistoryState({ userId: gm.id, shared: containers.shared }).canRedo, false);
});

test("a foreign peer lease blocks direct shared replay until release", async () => {
  const note = await create("# Lease replay");
  await closeLease(note);
  clearDirectHistory({ userId: gm.id, shared: containers.shared });
  await socket.requestWrite({ type: "moveCard", noteId: note.id, x: 120, y: 130 });
  const token = "a".repeat(32);
  receiveDirectEditSession({
    type: "directEditSession", action: "intent", noteId: note.id,
    userId: player.id, clientSessionId: "foreign-tab", token
  }, player.id);
  assert.equal(await replayShared("undo"), false);
  assert.equal(layout.system.cards[note.id].x, 120);
  receiveDirectEditSession({
    type: "directEditSession", action: "release", noteId: note.id,
    userId: player.id, clientSessionId: "foreign-tab", token
  }, player.id);
  assert.equal(await replayShared("undo"), true);
  assert.equal(layout.system.cards[note.id].x, 10);
});

test("private and shared history remain independent, with private text and viewport excluded", async () => {
  const shared = await create("# Shared independent");
  await closeLease(shared);
  clearDirectHistory({ userId: gm.id, shared: containers.shared });
  await socket.requestWrite({ type: "moveCard", noteId: shared.id, x: 90, y: 100 });
  const page = await privateStore.createFor(gm);
  let status = privateStore.inspectWorkspace(page);
  status.workspace.layout.subBoards = structuredClone(TEST_SUB_BOARDS);
  const made = makeNoteOnTestBoard(privateStore, { body: "private text", cards: {}, notes: {}, x: 3, y: 4 });
  status.workspace.notes[made.note.id] = made.note; status.workspace.layout.cards[made.note.id] = made.card;
  await privateStore.save(page, status.workspace, status.rev);
  status = privateStore.inspectWorkspace(page);
  status.workspace.layout.cards[made.note.id].x = 100;
  await privateStore.save(page, status.workspace, status.rev);
  status = privateStore.inspectWorkspace(page);
  status.workspace.notes[made.note.id].body = "private new text";
  status.workspace.notes[made.note.id].revision = 5;
  status.workspace.layout.viewport = { x: 900, y: 800, zoom: 0.5 };
  await privateStore.save(page, status.workspace, status.rev);
  assert.equal(await replayPrivateCanvas(privateStore, page, "undo"), true);
  let stored = privateStore.read(page);
  assert.equal(stored.layout.cards[made.note.id].x, 3);
  assert.equal(stored.notes[made.note.id].body, "private new text");
  assert.equal(stored.notes[made.note.id].revision, 5);
  assert.equal(stored.layout.viewport.x, 900);
  assert.equal(layout.system.cards[shared.id].x, 90);
  assert.equal(await replayShared("undo"), true);
  assert.equal(layout.system.cards[shared.id].x, 10);
  assert.equal(await replayPrivateCanvas(privateStore, page, "redo"), true);
  stored = privateStore.read(page);
  assert.equal(stored.layout.cards[made.note.id].x, 100);
  assert.equal(stored.notes[made.note.id].body, "private new text");
  assert.equal(privateCanvasHistory(page).state().canRedo, false);
});

test("grouped adjustments are one step; empty, failed and queued replays do not lose entries", async () => {
  const history = createCanvasHistory(); let current = { a: 0, b: 0 };
  const apply = async (changes, forward) => {
    if (!matchesHistory(current, changes, forward)) return false;
    current = patchHistory(current, changes, forward); return true;
  };
  assert.equal(await history.replay("undo", apply), false);
  history.record(current, { a: 1, b: 0 }, "slider"); current.a = 1;
  history.record(current, { a: 2, b: 3 }, "slider"); current = { a: 2, b: 3 };
  assert.equal(await history.replay("undo", async () => false), false);
  assert.equal(history.state().canUndo, true);
  assert.equal(await history.replay("undo", apply), true); assert.deepEqual(current, { a: 0, b: 0 });
  assert.equal(history.state().canUndo, false);
  await history.replay("redo", apply);
  assert.deepEqual(current, { a: 2, b: 3 });
  const results = await Promise.all([history.replay("undo", apply), history.replay("undo", apply)]);
  assert.deepEqual(results, [true, false]);
});

test("canvas history queues new records behind an in-flight replay", async () => {
  const history = createCanvasHistory();
  history.record({ x: 0 }, { x: 1 });
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const undone = history.replay("undo", async () => { await blocked; return true; });
  await Promise.resolve();
  history.record({ x: 0 }, { x: 2 });
  release();
  assert.equal(await undone, true);
  assert.equal(history.state().canRedo, false, "the new action clears Redo after the replay completes");
  let current = { x: 2 };
  assert.equal(await history.replay("undo", async (changes, forward) => {
    assert.equal(matchesHistory(current, changes, forward), true);
    current = patchHistory(current, changes, forward); return true;
  }), true);
  assert.deepEqual(current, { x: 0 });
  assert.equal(history.state().canUndo, false);
});

test("private appearance joins movement history, keeps revisions increasing and preserves text", async () => {
  const previous = game.user;
  game.user = player;
  try {
    const page = await privateStore.createFor(player);
    let status = privateStore.inspectWorkspace(page);
    status.workspace.layout.subBoards = structuredClone(TEST_SUB_BOARDS);
    const made = makeNoteOnTestBoard(privateStore, { body: "private source", cards: {}, notes: {}, x: 7, y: 8 });
    status.workspace.notes[made.note.id] = made.note; status.workspace.layout.cards[made.note.id] = made.card;
    await privateStore.save(page, status.workspace, status.rev);
    const { registerCanvasHistoryRequest } = await import("../scripts/canvas-history.mjs");
    for (const [i, font] of ["serif", "display"].entries()) {
      status = privateStore.inspectWorkspace(page);
      registerCanvasHistoryRequest(`private-adjust-${i}`, "private-slider");
      status.workspace.notes[made.note.id].appearance = { version: 1, revision: i + 1,
        values: { note: { material: { font } } }, lastWrite: { requestId: `private-adjust-${i}`, actorId: player.id } };
      await privateStore.save(page, status.workspace, status.rev);
    }
    status = privateStore.inspectWorkspace(page);
    status.workspace.layout.cards[made.note.id].x = 90;
    await privateStore.save(page, status.workspace, status.rev);
    assert.equal(await replayPrivateCanvas(privateStore, page, "undo"), true, "movement is a separate step after the slider");
    assert.equal(privateStore.read(page).notes[made.note.id].appearance.values.note.material.font, "display");
    assert.equal(await replayPrivateCanvas(privateStore, page, "undo"), true, "one step undoes both slider frames");
    let stored = privateStore.read(page);
    assert.deepEqual(stored.notes[made.note.id].appearance.values, {});
    assert.equal(stored.notes[made.note.id].appearance.revision, 3);
    assert.equal(await replayPrivateCanvas(privateStore, page, "redo"), true);
    stored = privateStore.read(page);
    assert.equal(stored.notes[made.note.id].appearance.revision, 4);
    assert.equal(stored.notes[made.note.id].body, "private source");
    assert.equal(await replayPrivateCanvas(privateStore, page, "undo"), true);
    assert.equal(await replayPrivateCanvas(privateStore, page, "undo"), true, "creation can be undone after appearance");
    assert.equal(privateStore.read(page).notes[made.note.id], undefined);
    assert.equal(await replayPrivateCanvas(privateStore, page, "redo"), true);
    assert.equal(privateStore.read(page).notes[made.note.id].body, "private source");
    assert.equal(await replayPrivateCanvas(privateStore, page, "redo"), true);
  } finally { game.user = previous; }
});

test("private replay respects another tab's lock and a newer workspace change", async () => {
  const page = privateStore.findActive(gm.id);
  const noteId = Object.keys(privateStore.read(page).notes)[0];
  let status = privateStore.inspectWorkspace(page);
  const initialX = status.workspace.layout.cards[noteId].x;
  status.workspace.layout.cards[noteId].x = initialX + 30;
  await privateStore.save(page, status.workspace, status.rev);
  const { PrivateEditCoordinator } = await import("../scripts/private/private-session/coordinator.mjs");
  const lock = new PrivateEditCoordinator({ worldId: game.world.id, userId: gm.id, workspacePageId: page.id, noteId, sessionId: "another-tab" });
  assert.equal(lock.acquire().ok, true);
  try { assert.equal(await replayPrivateCanvas(privateStore, page, "undo"), false); }
  finally { lock.release(); lock.dispose(); }
  assert.equal(privateCanvasHistory(page).state().canUndo, true);
  status = privateStore.inspectWorkspace(page);
  status.workspace.layout.cards[noteId].x = initialX + 99;
  await privateStore.save(page, status.workspace, status.rev, { history: false });
  assert.equal(await replayPrivateCanvas(privateStore, page, "undo"), false);
  assert.equal(privateStore.read(page).layout.cards[noteId].x, initialX + 99);
  status = privateStore.inspectWorkspace(page);
  status.workspace.layout.cards[noteId].x = initialX + 30;
  await privateStore.save(page, status.workspace, status.rev, { history: false });
  assert.equal(await replayPrivateCanvas(privateStore, page, "undo"), true);
  assert.equal(privateStore.read(page).layout.cards[noteId].x, initialX);
});
