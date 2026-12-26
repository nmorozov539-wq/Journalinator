import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hooks, installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const gm = makeUser("GMuser0000000001", { isGM: true, name: "GM" });
const player = makeUser("Player0000000001", { name: "Player One" });
const player2 = makeUser("Player0000000002", { name: "Player Two" });
const player3 = makeUser("Player0000000003", { name: "Player Three" });
const env = installFoundry({ user: gm, users: [gm, player, player2, player3] });
const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);

const socket = await import("../scripts/socket.mjs");
const edit = await import("../scripts/edit-session.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");

socket.registerSocket();

const layoutPage = containers.shared.pages.get(containers.ids.layoutPage);
const skin = () => ({
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
});

function setUser(user) {
  game.user = user;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(check, timeoutMs = 2000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) return false;
    await sleep(5);
  }
  return true;
}

async function createNote(fields = {}) {
  setUser(gm);
  return socket.requestEditReply({
    type: "createNote",
    body: "",
    layout: "plain",
    skin: skin(),
    x: 10,
    y: 20,
    ...fields
  });
}

test("direct group delete retains unrelated route links and soft-deletes the note", async () => {
  const target = await createNote({ body: "route target", x: 10, y: 10 });
  const survivor = await createNote({ body: "route survivor", x: 400, y: 10 });
  assert.equal(target.type, "noteCreated");
  assert.equal(survivor.type, "noteCreated");

  const survivorPage = containers.shared.pages.get(survivor.noteId);
  const targetPage = containers.shared.pages.get(target.noteId);
  await survivorPage.update({
    "system.links": [{
      id: "SurvivorRoute001",
      targetId: target.noteId,
      sourceAnchorId: "main",
      targetAnchorId: "main",
      direction: "one",
      routeAnchors: [{ noteId: target.noteId, anchorId: "main" }]
    }]
  });

  setUser(gm);
  await socket.requestWrite({ type: "deleteNotes", noteIds: [target.noteId], undoId: "SocketDelete0001" });

  assert.ok(targetPage.system.deleted, "the note is soft-deleted");
  assert.equal(survivorPage.system.links.length, 1, "the surviving link is kept");
  assert.deepEqual(
    survivorPage.system.links[0].routeAnchors,
    [{ noteId: target.noteId, anchorId: "main" }],
    "independent writing never rewrites an unrelated whole link array"
  );
});

test("independent requestWrite calls use keyed direct writes rather than a global relay queue", async () => {
  const first = await createNote({ body: "queue first", x: 20, y: 20 });
  const second = await createNote({ body: "queue second", x: 500, y: 20 });
  assert.equal(first.type, "noteCreated");
  assert.equal(second.type, "noteCreated");

  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  let signalFirstStarted;
  const firstStarted = new Promise(resolve => { signalFirstStarted = resolve; });
  const originalUpdate = layoutPage.update;
  let updateCalls = 0;

  layoutPage.update = async function update(changes) {
    updateCalls += 1;
    if (updateCalls === 1) {
      signalFirstStarted();
      await firstGate;
    }
    return originalUpdate.call(this, changes);
  };

  try {
    const firstWrite = socket.requestWrite({
      type: "moveCard", noteId: first.noteId, x: 111, y: 112
    });
    await firstStarted;

    const secondWrite = socket.requestWrite({
      type: "moveCard", noteId: second.noteId, x: 211, y: 212
    });
    await sleep(25);
    assert.ok(updateCalls > 1,
      "the second independent write reaches the layout while the first is still gated");
    assert.equal(layoutPage.system.cards[second.noteId].x, 211,
      "the second write completes independently of the first retired GM queue");

    releaseFirst();
    await Promise.all([firstWrite, secondWrite]);

    assert.equal(layoutPage.system.cards[first.noteId].x, 111);
    assert.equal(layoutPage.system.cards[first.noteId].y, 112);
    assert.equal(layoutPage.system.cards[second.noteId].x, 211);
    assert.equal(layoutPage.system.cards[second.noteId].y, 212);
  } finally {
    releaseFirst();
    layoutPage.update = originalUpdate;
  }
});

test("edit broadcasts from a non-active GM are ignored and relay acks no longer fire hooks", async () => {
  edit.clearEditorState("test-reset");
  const noteId = "ForgedBroadcastNote";

  env.deliver({
    type: "notePreview",
    noteId,
    leaseToken: "forged-token",
    userId: player.id,
    clientSessionId: "forged-tab",
    sequence: 1,
    body: "forged preview"
  }, player.id);
  assert.deepEqual(
    edit.listPreviews().filter(entry => entry.noteId === noteId),
    [],
    "a player cannot install a preview mirror"
  );

  env.deliver({
    type: "noteEditLeaseChanged",
    noteId,
    lease: {
      noteId,
      leaseToken: "forged-token",
      userId: player.id,
      clientSessionId: "forged-tab"
    }
  }, player.id);
  assert.equal(edit.noteIsLocked(noteId), false, "a player cannot install a lease mirror");

  const applied = [];
  const hookId = Hooks.on("journalinatorWriteApplied", message => applied.push(message));
  try {
    env.deliver({ type: "writeApplied", forUserId: gm.id, kind: "forged" }, player.id);
    env.deliver({ type: "writeApplied", forUserId: gm.id, kind: "retired-relay-ack" }, gm.id);
    assert.deepEqual(applied, [], "retired relay acknowledgements never drive direct history hooks");
  } finally {
    Hooks.off("journalinatorWriteApplied", hookId);
  }
});

test("private workspace lifecycle dispatches to the private store", async () => {
  setUser(gm);
  env.deliver({ type: "privateCreate" }, player.id);
  assert.ok(await waitFor(() => privateStore.findActive(player.id)),
    "privateCreate creates the sender's active workspace");
  assert.equal(privateStore.findActive(player.id).flags["fvtt-journalinator"].private.ownerUserId,
    player.id);

  const accepting = await privateStore.createFor(player2);
  await privateStore.detach(accepting);
  await privateStore.assign(accepting, player2.id);
  assert.equal(privateStore.state(accepting), "pending");

  env.deliver({ type: "privateAccept" }, player2.id);
  assert.ok(await waitFor(() => privateStore.findActive(player2.id)?.id === accepting.id),
    "privateAccept activates the pending workspace");

  const declining = await privateStore.createFor(player3);
  await privateStore.detach(declining);
  await privateStore.assign(declining, player3.id);
  assert.equal(privateStore.state(declining), "pending");

  env.deliver({ type: "privateDecline" }, player3.id);
  assert.ok(await waitFor(() => privateStore.state(declining) === "orphaned"),
    "privateDecline returns the workspace to the orphan pool");
  assert.equal(privateStore.findPending(player3.id), null);
  assert.equal(privateStore.ownerId(declining), null);
});
