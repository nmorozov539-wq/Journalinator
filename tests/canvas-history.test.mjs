import { makeNoteOnTestBoard, TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCanvasHistory, matchesHistory, patchHistory } from "../scripts/canvas-history.mjs";
import { Hooks, installFoundry, makeContainers, makeUser, JournalEntryPage } from "./fake-foundry.mjs";
import { requestEditReply, requestWrite } from "../scripts/socket.mjs";
import { clientSessionId } from "../scripts/edit-session.mjs";
import { privateStore } from "../scripts/store/private-store.mjs";
import { privateCanvasHistory, replayPrivateCanvas } from "../scripts/store/private-store/canvas-history.mjs";
import { resolveSkin } from "../scripts/skins/registry.mjs";
import { readLinks } from "../scripts/board/link-store.mjs";

const gm = makeUser("HistoryGM0000001", { isGM: true });
const player = makeUser("HistoryUser00001");
const env = installFoundry({ user: gm, users: [gm, player] });
const containers = await makeContainers(env);
const layout = containers.shared.pages.get(containers.ids.layoutPage);
const command = (direction = "undo") => requestWrite({ type: "canvasHistory", direction, clientSessionId });
const lastState = [];
Hooks.on("journalinatorWriteApplied", message => { if (message.kind === "canvasHistory") lastState.push(message); });
async function create(body = "# Text") {
  const reply = await requestEditReply({ type: "createNote", body, layout: "plain", skin: resolveSkin({}), x: 10, y: 20 });
  assert.equal(reply.type, "noteCreated");
  return containers.shared.pages.get(reply.noteId);
}
async function closeLease(note) {
  // createNote opens a lease; release through its normal client protocol before structural actions.
  const reply = await requestEditReply({ type: "beginNoteEdit", noteId: note.id, clientSessionId });
  if (reply.lease) await requestEditReply({ type: "endNoteEdit", noteId: note.id, lease: reply.lease });
}

test("one canvas history interleaves moves, appearance, creation and deletion, preserving text", async () => {
  const note = await create("# Original");
  await closeLease(note);
  await requestWrite({ type: "moveCard", noteId: note.id, x: 70, y: 80 });
  const grant = await requestEditReply({ type: "beginNoteEdit", noteId: note.id, clientSessionId });
  const appearance = await requestEditReply({ type: "applyAppearance", target: { kind: "note", board: "shared", noteId: note.id },
    patch: { set: { note: { material: { font: "serif" } } }, unset: [] }, expectedRevision: 0, lease: grant.lease });
  assert.equal(appearance.type, "appearanceApplied");
  const saved = await requestEditReply({ type: "saveNoteBody", noteId: note.id, lease: grant.lease,
    sequence: 1, baseRevision: 0, body: "# Later text\n\nTyping has its own history." });
  assert.equal(saved.type, "noteSaveAck");
  const text = note.system.body, revision = note.system.revision;
  assert.equal(await command(), true, "appearance is the latest canvas step despite a later text save");
  assert.deepEqual(note.system.appearance.values, {});
  assert.equal(layout.system.cards[note.id].x, 70);
  assert.equal(await command(), true);
  assert.equal(layout.system.cards[note.id].x, 10);
  assert.equal(await command("redo"), true);
  assert.equal(layout.system.cards[note.id].x, 70);
  assert.equal(await command("redo"), true);
  assert.equal(note.system.appearance.values.note.material.font, "serif");
  assert.equal(note.system.body, text); assert.equal(note.system.revision, revision);
  await requestEditReply({ type: "endNoteEdit", noteId: note.id, lease: grant.lease });
  await requestWrite({ type: "deleteNotes", noteIds: [note.id], undoId: foundry.utils.randomID() });
  assert.ok(note.system.deleted);
  assert.equal(await command(), true);
  assert.equal(note.system.deleted, null);
  assert.equal(await command("redo"), true);
  assert.ok(note.system.deleted);
  assert.equal(note.system.body, text);
});
test('relay mixed motion is one undo/redo step including origin and membership',async()=>{
  const note=await create('# Relay motion');await closeLease(note);
  const card=layout.system.cards[note.id];
  await layout.update({
    'system.subBoards.a':{x:0,y:0,width:1200,height:900,name:'A',createdBy:gm.id},
    'system.subBoards.b':{x:1200,y:0,width:1200,height:900,name:'B',createdBy:gm.id},
    [`system.cards.${note.id}.x`]:900,[`system.cards.${note.id}.y`]:200,
    [`system.cards.${note.id}.autoSizeOrigin`]:{x:950,y:200},
    [`system.cards.${note.id}.boardId`]:'a',
    'system.pins.motionPin':{x:1100,y:400,noteId:'',boardId:'a'}
  });
  const motions=[{kind:'cards',id:note.id,x:1200,y:200,
    expected:{x:900,y:200,boardId:'a',origin:{x:950,y:200}}},
    {kind:'pins',id:'motionPin',x:1400,y:400,
      expected:{x:1100,y:400,boardId:'a'}}];
  assert.equal(await requestWrite({type:'layoutMotion',motions}),true);
  assert.equal(layout.system.cards[note.id].boardId,'b');
  assert.deepEqual(layout.system.cards[note.id].autoSizeOrigin,{x:1250,y:200});
  assert.equal(layout.system.pins.motionPin.boardId,'b');
  assert.equal(await command(),true);
  assert.deepEqual([layout.system.cards[note.id].x,layout.system.cards[note.id].boardId,
    layout.system.pins.motionPin.x,layout.system.pins.motionPin.boardId],[900,'a',1100,'a']);
  assert.deepEqual(layout.system.cards[note.id].autoSizeOrigin,{x:950,y:200});
  assert.equal(await command('redo'),true);
  assert.deepEqual([layout.system.cards[note.id].x,layout.system.cards[note.id].boardId,
    layout.system.pins.motionPin.x,layout.system.pins.motionPin.boardId],[1200,'b',1400,'b']);
  assert.equal(await requestWrite({type:'layoutMotion',motions}),false);
  assert.equal(await command(),true,'rejected motion did not add a history step');
  assert.equal(layout.system.cards[note.id].boardId,'a');
});

test("creation Undo/Redo retains the note id and current text", async () => {
  const note = await create("created text"); await closeLease(note);
  await note.update({ "system.body": "newer text", "system.revision": 4 });
  assert.equal(await command(), true);
  assert.ok(note.system.deleted); assert.equal(layout.system.cards[note.id], undefined);
  assert.equal(await command("redo"), true);
  assert.equal(note.system.deleted, null); assert.ok(layout.system.cards[note.id]);
  assert.equal(note.system.body, "newer text"); assert.equal(note.system.revision, 4);
});

test("stale shared Undo is refused and retained, unrelated later edits survive", async () => {
  const note = await create(); await closeLease(note);
  await requestWrite({ type: "moveCard", noteId: note.id, x: 50, y: 60 });
  await layout.update({ [`system.cards.${note.id}.x`]: 900 });
  assert.equal(await command(), false);
  assert.equal(layout.system.cards[note.id].x, 900);
  assert.equal(lastState.at(-1).canUndo, true);
  await layout.update({ [`system.cards.${note.id}.x`]: 50, "system.labels.remote": { text: "remote label", x: 5, y: 6, size: 12 } });
  assert.equal(await command(), true);
  assert.equal(layout.system.labels.remote.text, "remote label");
  await requestWrite({ type: "moveCard", noteId: note.id, x: 200, y: 220 });
  assert.equal(await command("redo"), false, "new canvas action clears Redo");
});

test("a failed multi-document replay rolls back and can be retried", async () => {
  const note = await create(); await closeLease(note);
  await requestWrite({ type: "deleteNotes", noteIds: [note.id], undoId: foundry.utils.randomID() });
  const original = layout.update;
  let fail = true;
  layout.update = async function (...args) { if (fail) { fail = false; await note.update({ "system.body": "text changed during replay", "system.revision": 12 }); throw new Error("injected layout failure"); } return original.apply(this, args); };
  try { assert.equal(await command(), false); assert.ok(note.system.deleted); }
  finally { layout.update = original; }
  assert.equal(note.system.body, "text changed during replay", "rollback never restores Markdown");
  assert.equal(note.system.revision, 12);
  assert.equal(await command(), true); assert.equal(note.system.deleted, null);
});

test("private and shared history are independent, with private text and viewport excluded", async () => {
  const shared = await create(); await closeLease(shared);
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
  assert.equal(shared.system.deleted, null);
  assert.equal(await command(), true); assert.ok(shared.system.deleted);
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

test("shared slider frames coalesce, and a different requester cannot spend your history", async () => {
  const note = await create("slider text"); await closeLease(note);
  const group = "slider-test";
  for (const [i, amplitude] of [1, 4, 8].entries()) {
    const grant = await requestEditReply({ type: "beginNoteEdit", noteId: note.id, clientSessionId });
    const reply = await requestEditReply({ type: "applyAppearance", canvasHistoryGroup: group,
      target: { kind: "note", board: "shared", noteId: note.id }, expectedRevision: i,
      patch: { set: { note: { effects: { tilt: { amplitude } } } }, unset: [] }, lease: grant.lease });
    assert.equal(reply.type, "appearanceApplied");
    await requestEditReply({ type: "endNoteEdit", noteId: note.id, lease: grant.lease });
  }
  assert.equal(await command(), true);
  assert.deepEqual(note.system.appearance.values, {}, "one Undo removes all frames and restores inheritance");
  assert.equal(await command("redo"), true);
  assert.equal(note.system.appearance.values.note.effects.tilt.amplitude, 8);
  const { withSharedCanvasHistory } = await import("../scripts/socket/canvas-history.mjs");
  const result = await withSharedCanvasHistory({ type: "canvasHistory", direction: "undo" }, player.id,
    () => { throw new Error("must not dispatch history as a normal write"); }, { acknowledge: () => {}, notify: () => {} });
  assert.equal(result, false);
  assert.equal(note.system.appearance.values.note.effects.tilt.amplitude, 8);
});

test("foreign edit leases block shared canvas replay and keep the step for retry", async () => {
  const note = await create(); await closeLease(note);
  await requestWrite({ type: "moveCard", noteId: note.id, x: 120, y: 130 });
  const { grantLease, releaseLease } = await import("../scripts/edit-session.mjs");
  const grant = grantLease({ noteId: note.id, userId: player.id, clientSessionId: "foreign-tab" });
  assert.ok(grant.lease);
  assert.equal(await command(), false);
  assert.equal(layout.system.cards[note.id].x, 120);
  releaseLease(grant.lease);
  assert.equal(await command(), true);
  assert.equal(layout.system.cards[note.id].x, 10);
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

test("thread creation replays and main-pin merge preserves its endpoint", async () => {
  const a = await create("A"), b = await create("B"), c = await create("C");
  for (const note of [a,b,c]) await closeLease(note);
  await requestWrite({type:"createLink",sourceId:a.id,targetId:c.id,sourceAnchorId:"main",targetAnchorId:"main"});
  const link=structuredClone(readLinks(a)[0]);
  assert.ok(link);
  assert.equal(await command(),true);assert.equal(readLinks(a).length,0);
  assert.equal(await command("redo"),true);assert.equal(readLinks(a)[0].id,link.id);
  await requestWrite({type:"boardPinAction",action:{type:"merge",source:`n:${a.id}:main`,target:`n:${b.id}:main`,undoId:foundry.utils.randomID()}});
  assert.equal(readLinks(a)[0].id,link.id);
  assert.equal(readLinks(b).length,0);
  assert.ok(layout.system.cards[a.id].anchors.main);
});

test("anchor moves replay and main-pin disable preserves the complete graph", async () => {
  const a = await create("# Anchor A"), b = await create("# Anchor B"), c = await create("# Unrelated");
  for (const note of [a, b, c]) await closeLease(note);
  const minor = "minorAnchorHist01";
  await layout.update({
    [`system.cards.${a.id}.anchors`]: {
      main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id },
      [minor]: { kind: "minor", x: 0.5, y: 1, createdBy: gm.id }
    },
    [`system.cards.${b.id}.anchors`]: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } },
    [`system.cards.${c.id}.anchors`]: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } }
  });
  const link = {
    id: "AnchorHistoryLink1", targetId: a.id, label: "", direction: "one", color: "",
    lineStyle: "solid", origin: "drawn", edited: false, createdBy: gm.id,
    sourceAnchorId: "main", targetAnchorId: minor,
    sourcePoint: { x: 0.5, y: 0 }, targetPoint: { x: 0.5, y: 1 }
  };
  const pageB = containers.shared.pages.get(b.id);
  await pageB.update({ "system.links": [link] });
  const graph = () => Object.fromEntries([...containers.shared.pages.values()]
    .filter(page => page.type === "fvtt-journalinator.note")
    .map(page => [page.id, structuredClone(readLinks(page))]));
  const anchors = () => structuredClone(layout.system.cards[a.id].anchors);
  const beforeAnchors = anchors();
  const beforeGraph = graph();

  await requestWrite({
    type: "moveCardAnchor", noteId: a.id, anchorId: minor, x: 0.2, y: 1
  });
  const movedAnchors = anchors();
  const movedGraph = graph();
  assert.notDeepEqual(movedAnchors, beforeAnchors);
  assert.notDeepEqual(movedGraph, beforeGraph);
  assert.deepEqual(
    movedGraph[b.id].find(item => item.id === link.id).targetPoint,
    { x: 0.2, y: 1 }
  );

  // A later unrelated edit must survive the scoped history step.
  await layout.update({ [`system.cards.${c.id}.x`]: 777 });
  assert.equal(await command(), true);
  assert.deepEqual(anchors(), beforeAnchors, "Undo restores the moved anchor");
  assert.deepEqual(graph(), beforeGraph, "Undo restores every linked endpoint");
  assert.equal(layout.system.cards[c.id].x, 777, "unrelated later edits survive Undo");
  assert.equal(await command("redo"), true);
  assert.deepEqual(anchors(), movedAnchors);
  assert.deepEqual(graph(), movedGraph);

  const hub = await create("# Hub"), source = await create("# Source");
  for (const note of [hub,source]) await closeLease(note);
  const hubPage=containers.shared.pages.get(hub.id);
  const beforePin={attachment:structuredClone(hubPage.system.attachment),
    anchors:structuredClone(layout.system.cards[hub.id].anchors),graph:graph()};
  await requestWrite({type:"setMainPinEnabled",noteId:hub.id,enabled:false,undoId:"MainPinHistoryUndo1"});
  assert.deepEqual(hubPage.system.attachment,beforePin.attachment);
  assert.deepEqual(layout.system.cards[hub.id].anchors,beforePin.anchors);
  assert.deepEqual(graph(),beforePin.graph);

});


test("a link-tool pin path creates its pins and links as one undo step", async () => {
  const a = await create("# Path A");
  const b = await create("# Path B");
  for (const note of [a, b]) await closeLease(note);
  const pinsBefore = Object.keys(layout.system.pins ?? {});
  const linksBefore = Object.keys(layout.system.pinLinks ?? {});
  const result = await requestWrite({
    type: "boardPinAction",
    action: {
      type: "path",
      sourceRef: `n:${a.id}:main`,
      targetRef: `n:${b.id}:main`,
      pins: [{ x: 600, y: 500 }, { x: 800, y: 650 }],
      style: { material: "linen", thickness: 3, slack: 0.1,
        pattern: "continuous", ends: "standard" }
    }
  });
  assert.notEqual(result, false);
  const newPins = Object.keys(layout.system.pins ?? {}).filter(id => !pinsBefore.includes(id));
  const newLinks = Object.keys(layout.system.pinLinks ?? {}).filter(id => !linksBefore.includes(id));
  assert.equal(newPins.length, 2, "the path created both free pins");
  assert.equal(newLinks.length, 3, "the note-pin-free-free-note path creates one link per span");
  assert.equal(await command(), true);
  assert.deepEqual(Object.keys(layout.system.pins ?? {}).filter(id => !pinsBefore.includes(id)), []);
  assert.deepEqual(Object.keys(layout.system.pinLinks ?? {}).filter(id => !linksBefore.includes(id)), []);
  assert.equal(await command("redo"), true);
  assert.equal(Object.keys(layout.system.pins ?? {}).filter(id => !pinsBefore.includes(id)).length, 2);
  assert.equal(Object.keys(layout.system.pinLinks ?? {}).filter(id => !linksBefore.includes(id)).length, 3);
  assert.equal(await command(), true, "leave the test history clean after the second undo");
});

test("a single-card move captures only layout, not every note model", async () => {
  const { withSharedCanvasHistory } = await import("../scripts/socket/canvas-history.mjs");
  const makeMoveNote = async index => {
    const page = await JournalEntryPage.create({
      name: `move-${index}`,
      type: "fvtt-journalinator.note",
      system: {
        schemaVersion: 2, body: `# Note ${index}\n\nBody`, revision: 0, layout: "plain",
        skin: resolveSkin({}), authorId: gm.id, createdAt: 1, updatedAt: 1,
        attachment: { mainPinEnabled: true, mainSnapRadius: 1, minorSnapRadius: 1, pinStyle: "default" },
        links: []
      }
    }, { parent: containers.shared });
    const system = page.system;
    page.system = {
      ...system,
      toObject() {
        noteReads += 1;
        const { toObject: _ignored, ...data } = this;
        return structuredClone(data);
      }
    };
    await layout.update({ [`system.cards.${page.id}`]: {
      x: 40 + index * 10, y: 40, rotation: 0, anchors: { main: { kind: "main", x: 0.5, y: 0 } }
    } });
    return page;
  };
  let noteReads = 0;
  const notes = [];
  for (let index = 0; index < 100; index += 1) notes.push(await makeMoveNote(index));
  noteReads = 0;
  const target = notes[0];
  const initialX = layout.system.cards[target.id].x;
  const result = await withSharedCanvasHistory(
    { type: "moveCard", noteId: target.id },
    gm.id,
    async () => {
      await layout.update({ [`system.cards.${target.id}.x`]: initialX + 100 });
      return { type: "writeApplied" };
    },
    { acknowledge: () => {}, notify: () => {} }
  );
  assert.ok(result);
  assert.equal(noteReads, 0,
    "a layout-only move does not call toObject() for unrelated note models");
  assert.equal(await command(), true);
  assert.equal(layout.system.cards[target.id].x, initialX,
    "the scoped delta still replays the moved card");
});
