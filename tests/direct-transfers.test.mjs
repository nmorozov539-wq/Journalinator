import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { installFoundry, JournalEntryPage, makeContainers, makeUser } from "./fake-foundry.mjs";
import { MAX_ACCEPTED_TRANSFERS, privateStore } from "../scripts/store/private-store.mjs";
import {
  reconcileDirectPermissions, revokeDirectPermissions
} from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID } from "../scripts/store/write-mode.mjs";
import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { MAX_PENDING_PER_SENDER } from "../scripts/store/private-store/transfers.mjs";
import {
  directOfferFingerprint, directOfferHandle, readDirectOutbox
} from "../scripts/store/private-store/direct-transfers.mjs";
import { scanFreshDirectOffers } from "../scripts/store/private-store/direct-maintenance.mjs";
import { stableStringify } from "../scripts/clipboard-model.mjs";
import { placeNewMember, containsCorkPoint } from "../scripts/visual-boards.mjs";
import { originFromBox } from "../scripts/sizing/geometry.mjs";
import { rotatedCardBounds, boundsOverlap } from "../scripts/private-transfer.mjs";

let socket = null;
const SKIN = {
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
};
const FLAG = "directTransferOutbox";

function wrapMethod(target, name, factory) {
  const hadOwn = Object.hasOwn(target, name);
  const previous = target[name];
  target[name] = factory(previous.bind(target));
  return () => {
    if (hadOwn) target[name] = previous;
    else delete target[name];
  };
}

function outboxPage(user) {
  const binding = privateStore.provisioningRegistry()[user.id];
  return binding?.outboxPageId
    ? game.journal.get(game.settings.get(MODULE_ID, "containerIds").private)
      ?.pages?.get?.(binding.outboxPageId) ?? null
    : null;
}

function workspacePage(user) {
  return privateStore.activeFor(user.id);
}

function outboxState(user) {
  return readDirectOutbox(outboxPage(user));
}

function detachedSnapshot(live) {
  return {
    id: live.id,
    _id: live._id,
    name: live.name,
    type: live.type,
    parent: live.parent,
    ownership: structuredClone(live.ownership),
    flags: structuredClone(live.flags),
    system: structuredClone(live.system ?? {}),
    async update() {
      throw new TypeError("Cannot read properties of undefined (reading 'get')");
    }
  };
}

function useDetachedDatabase(containers, intercept = null) {
  const original = JournalEntryPage.database;
  JournalEntryPage.database = {
    async get(_DocumentClass, { query } = {}) {
      const id = query?._id;
      const all = [
        containers.private, containers.shared, containers.history
      ].flatMap(container => [...(container?.pages?.values?.() ?? [])]);
      const live = containers.private.pages.get(id)
        ?? all.find(page => page.id === id) ?? null;
      if (!live) return [];
      const snapshot = detachedSnapshot(live);
      return intercept ? await intercept(id, live, snapshot) : [snapshot];
    }
  };
  return () => {
    if (original === undefined) delete JournalEntryPage.database;
    else JournalEntryPage.database = original;
  };
}

async function setupDirect(extraUsers = [], { enableConsent = true } = {}) {
  const gm = makeUser("DirectXferGM000001", { isGM: true, name: "GM" });
  const alice = makeUser("DirectXferAlice01", { name: "Alice" });
  const bob = makeUser("DirectXferBob0001", { name: "Bob" });
  const carol = makeUser("DirectXferCarol1", { name: "Carol" });
  const outsider = makeUser("DirectXferOutsider", { role: 0, name: "Outsider" });
  const extras = extraUsers.map((name, index) => makeUser(
    `DirectX${name}${String(index).padStart(2, "0")}`.slice(0, 16), { name }));
  const env = installFoundry({
    user: gm, users: [gm, alice, bob, carol, outsider, ...extras]
  });
  const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
  containers.private.ownership = { default: 0 };
  if (enableConsent) {
    await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", true);
    assert.equal((await reconcileDirectPermissions()).ok, true);
  } else {
    await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", false);
  }
  assert.deepEqual((await privateStore.provisionEligible()).failures, []);
  for (const user of [alice, bob, carol, ...extras]) {
    const page = privateStore.activeFor(user.id);
    const status = privateStore.inspectWorkspace(page);
    status.workspace.layout.subBoards = structuredClone(TEST_SUB_BOARDS);
    await privateStore.save(page, status.workspace, status.rev);
  }
  if (!socket) socket = await import("../scripts/socket.mjs");
  gm.active = false;
  return { gm, alice, bob, carol, outsider, extras, env, containers };
}

async function setWorkspaceBoards(user, subBoards) {
  game.user = user;
  const page = workspacePage(user);
  const status = privateStore.inspectWorkspace(page);
  status.workspace.layout.subBoards = structuredClone(subBoards);
  await privateStore.save(page, status.workspace, status.rev);
}

async function seedPrivateNote(user, body, { x = 320, y = 240, noteId } = {}) {
  game.user = user;
  const page = workspacePage(user);
  const status = privateStore.inspectWorkspace(page);
  const made = privateStore.makeNote({
    body,
    ...(noteId ? { noteId } : {}),
    x,
    y,
    cards: status.workspace.layout.cards,
    subBoards: status.workspace.layout.subBoards
  });
  status.workspace.notes[made.note.id] = made.note;
  status.workspace.layout.cards[made.note.id] = made.card;
  await privateStore.save(page, status.workspace, status.rev, { local: true });
  return made.note.id;
}

async function seedSharedNote(user, body, { x = 320, y = 240 } = {}) {
  game.user = user;
  const reply = await socket.requestEditReply({
    type: "createNote", body, layout: "plain", skin: SKIN, x, y
  });
  assert.equal(reply.type, "noteCreated");
  return reply.noteId;
}

function privateNotes(user) {
  return Object.values(privateStore.read(workspacePage(user)).notes);
}

function sharedBody(containers, body) {
  return [...containers.shared.pages.values()].find(page =>
    page.type === `${MODULE_ID}.note` && page.system.body === body);
}

test("direct fingerprint is a canonical SHA-256 over the full offer including sender and recipient", async () => {
  const { alice, bob } = await setupDirect();
  const sourceId = await seedPrivateNote(alice, "# Fingerprint body");
  game.user = alice;
  const sent = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
    operationId: "FingerprintOffer01"
  });
  assert.equal(sent.type, "privateTransferApplied");
  const offer = outboxState(alice).offers.FingerprintOffer01;
  const expected = createHash("sha256").update(stableStringify(offer)).digest("hex");
  assert.equal(directOfferFingerprint(offer), expected);
  assert.match(expected, /^[a-f0-9]{64}$/);
  assert.equal(Object.hasOwn(sent, "offer"), false);
  assert.equal(Object.hasOwn(sent, "fingerprint"), false);
  assert.equal(JSON.stringify(sent).includes("# Fingerprint body"), false);
});

test("direct shared offer with GM offline rebuilds from live source and recipient alone accepts once", async () => {
  const { alice, bob, carol, env, containers } = await setupDirect();
  bob.active = false;
  const sourceId = await seedSharedNote(alice, "# Direct Shared\n\nLive shared body");
  const sourceBefore = JSON.stringify(containers.shared.pages.get(sourceId).system);
  const aliceOutbox = outboxPage(alice);
  await aliceOutbox.update({ system: { kept: "unrelated" } });
  game.user = alice;
  const sent = await socket.requestEditReply({
    type: "sendSharedToPrivate",
    toUserId: bob.id,
    noteIds: [sourceId],
    operationId: "DirectSharedOffer01",
    // A caller-supplied payload must never be trusted or copied into the offer.
    transfer: { transferVersion: 2, notes: [{ note: { id: "forged", body: "FORGED" } }] }
  });
  assert.equal(sent.type, "privateTransferApplied");
  assert.equal(sent.kind, "privateTransfer");
  assert.equal(sent.action, "sent");
  assert.equal(sent.operationId, "DirectSharedOffer01");
  assert.equal(sent.count, 1);
  assert.equal(JSON.stringify(sent).includes("Direct Shared"), false,
    "transport replies carry no offer contents");
  assert.equal(env.socketLog.length, 0, "GM-less direct transfer sends no socket relay");
  const state = outboxState(alice);
  assert.equal(state.ok, true);
  assert.equal(state.offers.DirectSharedOffer01.version, 1);
  assert.equal(state.offers.DirectSharedOffer01.senderId, alice.id);
  assert.equal(state.offers.DirectSharedOffer01.recipientId, bob.id);
  assert.equal(state.offers.DirectSharedOffer01.sourceKind, "shared");
  assert.deepEqual(state.offers.DirectSharedOffer01.sourceIds, [sourceId]);
  assert.equal(state.offers.DirectSharedOffer01.transfer.notes[0].note.body,
    "# Direct Shared\n\nLive shared body");
  assert.equal(state.offers.DirectSharedOffer01.transfer.notes[0].note.id, sourceId);
  assert.equal(JSON.stringify(state.offers).includes("FORGED"), false);
  assert.equal(aliceOutbox.system.kept, "unrelated");

  // A second, concurrent offer is keyed separately and does not replace the first.
  const second = await seedSharedNote(alice, "# Second Shared\n\nSecond body", { x: 520, y: 240 });
  const sentTwo = await socket.requestEditReply({
    type: "sendSharedToPrivate", toUserId: carol.id, noteIds: [second],
    operationId: "DirectSharedOffer02"
  });
  assert.equal(sentTwo.type, "privateTransferApplied");
  assert.deepEqual(Object.keys(outboxState(alice).offers).sort(),
    ["DirectSharedOffer01", "DirectSharedOffer02"]);
  assert.equal(aliceOutbox.system.kept, "unrelated");

  // Pending offer remains visible after a reload-like user switch and is payload-free.
  game.user = bob;
  let inbox = privateStore.directInbox();
  assert.equal(inbox.length, 1);
  const item = inbox[0];
  assert.equal(item.fromUserId, alice.id);
  assert.equal(item.senderId, alice.id);
  assert.equal(item.count, 1);
  assert.deepEqual(item.titles, ["Direct Shared"]);
  assert.match(item.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(item).includes("Live shared body"), false);
  assert.deepEqual(privateStore.directInbox(alice.id), [],
    "only the current viewer can list their inbox");

  // A third party cannot accept or decline Bob's offer, even with the displayed token.
  game.user = carol;
  const spoofAccept = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint,
    toUserId: bob.id
  });
  assert.equal(spoofAccept.type, "privateTransferRejected");
  assert.equal(privateNotes(bob).length > 0, false, "Carol cannot write Bob's workspace");
  assert.equal(privateStore.directInbox().length, 1, "Carol sees Carol's own offer only");
  assert.ok(outboxState(alice).offers.DirectSharedOffer01);

  game.user = bob;
  inbox = privateStore.directInbox();
  assert.equal(inbox.length, 1);
  const accepted = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: inbox[0].id,
    fingerprint: inbox[0].fingerprint
  });
  assert.equal(accepted.type, "privateTransferApplied");
  assert.equal(accepted.action, "accepted");
  assert.equal(accepted.operationId, "DirectSharedOffer01");
  assert.equal(accepted.count, 1);
  const copy = Object.values(privateNotes(bob))
    .find(note => note.body === "# Direct Shared\n\nLive shared body");
  assert.ok(copy);
  assert.equal(copy.authorId, alice.id, "sent shared copies keep the original author");
  assert.notEqual(copy.id, sourceId);
  assert.ok(privateStore.read(workspacePage(bob)).layout.cards[copy.id].boardId);
  assert.equal(JSON.stringify(containers.shared.pages.get(sourceId).system), sourceBefore);
  assert.deepEqual(privateStore.directInbox(), [], "accepted offer never returns after reload");

  // Sender retry is a durable identity and never creates a second offer or replaces the snapshot.
  await game.journal.get(game.settings.get(MODULE_ID, "containerIds").shared)
    .pages.get(sourceId).update({ "system.body": "# Edited after send" });
  game.user = alice;
  const retried = await socket.requestEditReply({
    type: "sendSharedToPrivate", toUserId: bob.id, noteIds: [sourceId],
    operationId: "DirectSharedOffer01"
  });
  assert.equal(retried.type, "privateTransferApplied");
  assert.equal(retried.action, "sent");
  const afterRetry = outboxState(alice);
  assert.equal(Object.keys(afterRetry.offers).filter(id => id === "DirectSharedOffer01").length, 1);
  assert.equal(afterRetry.offers.DirectSharedOffer01.transfer.notes[0].note.body,
    "# Direct Shared\n\nLive shared body");
  game.user = bob;
  assert.deepEqual(privateStore.directInbox(), []);
  assert.equal(Object.values(privateNotes(bob))
    .filter(note => note.body === "# Direct Shared\n\nLive shared body").length, 1);
  game.user = alice;
  const outstanding = privateStore.directOutstandingOffers();
  assert.deepEqual(outstanding.map(item => item.operationId), ["DirectSharedOffer02"],
    "accepted offer is no longer outstanding; Carol's offer still is");
  assert.equal(JSON.stringify(outstanding).includes("Live shared body"), false);
});

test("direct private offers keep sender-scoped identities, collide harmlessly and hide declines", async () => {
  const { alice, bob, carol } = await setupDirect();
  const aliceNote = await seedPrivateNote(alice, "# Alice Private\n\nPrivate body");
  const carolNote = await seedPrivateNote(carol, "# Carol Private\n\nCarol body");
  const operationId = "SharedNameOffer1";

  game.user = alice;
  const aliceSent = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [aliceNote], operationId
  });
  assert.equal(aliceSent.action, "sent");
  game.user = carol;
  const carolSent = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [carolNote], operationId
  });
  assert.equal(carolSent.action, "sent");

  game.user = bob;
  const inbox = privateStore.directInbox();
  assert.equal(inbox.length, 2);
  const aliceItem = inbox.find(item => item.senderId === alice.id);
  const carolItem = inbox.find(item => item.senderId === carol.id);
  assert.ok(aliceItem && carolItem);
  assert.notEqual(aliceItem.id, carolItem.id);
  assert.notEqual(aliceItem.fingerprint, carolItem.fingerprint);
  assert.deepEqual(privateStore.directOutstandingOffers(), []);
  game.user = alice;
  assert.equal(privateStore.directOutstandingOffers().length, 1);
  game.user = carol;
  assert.equal(privateStore.directOutstandingOffers().length, 1);

  // Wrong or missing fingerprint never acts on a changed/undisplayed offer.
  game.user = bob;
  const wrongToken = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: aliceItem.id, fingerprint: "0".repeat(64)
  });
  assert.equal(wrongToken.type, "privateTransferRejected");
  assert.equal(privateNotes(bob).length, 0);

  const declined = await socket.requestEditReply({
    type: "declinePrivateTransfer", transferId: aliceItem.id,
    fingerprint: aliceItem.fingerprint
  });
  assert.equal(declined.type, "privateTransferApplied");
  assert.equal(declined.action, "declined");
  assert.equal(declined.operationId, operationId);
  assert.equal(declined.count, 1);
  assert.equal(privateNotes(bob).length, 0, "decline imports nothing");
  const bobDecision = outboxState(bob).decisions[aliceItem.id];
  assert.equal(bobDecision.decision, "declined");
  assert.equal(bobDecision.senderId, alice.id);
  assert.equal(bobDecision.fingerprint, aliceItem.fingerprint);
  assert.equal(JSON.stringify(bobDecision).includes("Private body"), false);

  // Reload and a sender payload change must never expose the declined offer again.
  game.user = alice;
  const offer = outboxState(alice).offers[operationId];
  assert.ok(offer);
  await outboxPage(alice).update({
    [`flags.${MODULE_ID}.${FLAG}.offers.${operationId}.transfer.notes`]:
      offer.transfer.notes.map(entry => ({
        ...entry, note: { ...entry.note, body: "changed after decline" }
      }))
  });
  game.user = bob;
  assert.deepEqual(privateStore.directInbox().map(item => item.senderId), [carol.id]);
  const acceptDeclined = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: aliceItem.id,
    fingerprint: aliceItem.fingerprint
  });
  assert.equal(acceptDeclined.type, "privateTransferRejected");
  assert.equal(privateNotes(bob).length, 0);

  // The other sender's colliding operationId is unaffected and accepts independently.
  const accepted = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: carolItem.id,
    fingerprint: carolItem.fingerprint
  });
  assert.equal(accepted.type, "privateTransferApplied");
  assert.equal(accepted.action, "accepted");
  assert.equal(accepted.operationId, operationId);
  const copy = Object.values(privateNotes(bob))
    .find(note => note.body === "# Carol Private\n\nCarol body");
  assert.ok(copy);
  assert.equal(copy.authorId, carol.id, "sent private copies keep the original author");
  assert.equal(Object.values(privateNotes(bob))
    .some(note => note.body === "# Alice Private\n\nPrivate body"), false);
  assert.deepEqual(privateStore.directInbox(), []);

  // Sender retries keep their original snapshots even after the source changed.
  game.user = carol;
  const carolPage = workspacePage(carol);
  const status = privateStore.inspectWorkspace(carolPage);
  status.workspace.notes[carolNote].body = "changed after accept";
  await privateStore.save(carolPage, status.workspace, status.rev, { local: true });
  const retried = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [carolNote], operationId
  });
  assert.equal(retried.type, "privateTransferApplied");
  assert.equal(outboxState(carol).offers[operationId].transfer.notes[0].note.body,
    "# Carol Private\n\nCarol body");
  game.user = bob;
  assert.deepEqual(privateStore.directInbox(), []);
  assert.equal(Object.values(privateNotes(bob))
    .filter(note => note.body === "# Carol Private\n\nCarol body").length, 1);
});

test("send retries survive uncertain outbox writes and never replace or duplicate an offer", async () => {
  const { alice, bob } = await setupDirect();
  const sourceId = await seedPrivateNote(alice, "# Retry Private\n\nOriginal snapshot");
  game.user = alice;
  const aliceOutbox = outboxPage(alice);
  const request = {
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
    operationId: "PersistentOffer01"
  };
  const restoreFail = wrapMethod(aliceOutbox, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes("PersistentOffer01"))) {
      throw new Error("persistent outbox write failure");
    }
    return original(changes, options);
  });
  try {
    const first = await socket.requestEditReply(request);
    const second = await socket.requestEditReply(request);
    assert.equal(first.type, "privateTransferRejected");
    assert.equal(second.type, "privateTransferRejected");
    assert.equal(outboxState(alice).offers.PersistentOffer01, undefined);
  } finally { restoreFail(); }
  const restored = await socket.requestEditReply(request);
  assert.equal(restored.type, "privateTransferApplied");
  assert.equal(outboxState(alice).offers.PersistentOffer01.transfer.notes[0].note.body,
    "# Retry Private\n\nOriginal snapshot");

  const anotherId = "UncertainOffer001";
  const restoreLostAck = wrapMethod(aliceOutbox, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes(anotherId))) {
      await original(changes, options);
      throw new Error("outbox acknowledgement lost");
    }
    return original(changes, options);
  });
  try {
    const uncertain = await socket.requestEditReply({
      type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
      operationId: anotherId
    });
    assert.equal(uncertain.type, "privateTransferApplied",
      "persistence is verified before reporting success");
    assert.ok(outboxState(alice).offers[anotherId]);
  } finally { restoreLostAck(); }

  const repeated = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
    operationId: anotherId
  });
  assert.equal(repeated.type, "privateTransferApplied");
  assert.equal(Object.keys(outboxState(alice).offers).filter(id => id === anotherId).length, 1);
  // Reusing an operationId for another recipient/source binding is refused, never overwritten.
  const reused = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
    operationId: "PersistentOffer01"
  });
  assert.equal(reused.type, "privateTransferApplied");
  const otherSource = await seedPrivateNote(alice, "# Second source", { x: 620, y: 240 });
  const rebound = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [otherSource],
    operationId: "PersistentOffer01"
  });
  assert.equal(rebound.type, "privateTransferRejected");
  assert.equal(outboxState(alice).offers.PersistentOffer01.transfer.notes[0].note.id, sourceId);
});

test("accept survives decision-write interruption, deletion and missing destinations without duplicate imports", async () => {
  const { alice, bob } = await setupDirect();
  const sourceId = await seedPrivateNote(alice, "# Accept Failure\n\nCopy once");
  game.user = alice;
  const sent = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
    operationId: "AcceptFailure001"
  });
  assert.equal(sent.action, "sent");
  game.user = bob;
  const item = privateStore.directInbox()[0];

  // Decision acknowledgement fails after the workspace receipt + copy committed.
  const bobOutbox = outboxPage(bob);
  const restoreAckFail = wrapMethod(bobOutbox, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes("decisions"))) {
      throw new Error("decision ack unavailable");
    }
    return original(changes, options);
  });
  let first;
  try {
    first = await socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
    });
  } finally { restoreAckFail(); }
  assert.equal(first.type, "privateTransferRejected");
  const afterFailure = privateNotes(bob);
  assert.equal(Object.values(afterFailure)
    .filter(note => note.body === "# Accept Failure\n\nCopy once").length, 1);
  assert.ok(privateStore.acceptedTransfers(workspacePage(bob)).includes(item.fingerprint));
  assert.deepEqual(privateStore.directInbox().map(entry => entry.id), [item.id],
    "offer stays pending until its terminal ack is persisted");

  // Deliberate deletion after the committed receipt must not re-import on retry.
  const status = privateStore.inspectWorkspace(workspacePage(bob));
  for (const [id, note] of Object.entries(status.workspace.notes)) {
    if (note.body === "# Accept Failure\n\nCopy once") {
      delete status.workspace.notes[id];
      delete status.workspace.layout.cards[id];
    }
  }
  await privateStore.save(workspacePage(bob), status.workspace, status.rev, { local: true });
  const accepted = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
  });
  assert.equal(accepted.type, "privateTransferApplied");
  assert.equal(accepted.action, "accepted");
  assert.equal(accepted.alreadyAccepted, true);
  assert.equal(Object.values(privateNotes(bob))
    .some(note => note.body === "# Accept Failure\n\nCopy once"), false,
  "the durable receipt is authoritative after deletion");
  assert.deepEqual(privateStore.directInbox(), []);

  // A second offer with no valid destination board stays pending and is recoverable.
  const sourceTwo = await seedPrivateNote(alice, "# No Destination\n\nNeeds a board",
    { x: 520, y: 240 });
  game.user = alice;
  const sentTwo = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceTwo],
    operationId: "NoDestination001"
  });
  assert.equal(sentTwo.action, "sent");
  game.user = bob;
  const bobPage = workspacePage(bob);
  const saved = privateStore.inspectWorkspace(bobPage);
  const boardsBefore = structuredClone(saved.workspace.layout.subBoards);
  saved.workspace.layout.subBoards = {};
  await privateStore.save(bobPage, saved.workspace, saved.rev, { local: true });
  const noDestinationItem = privateStore.directInbox()[0];
  const refused = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: noDestinationItem.id,
    fingerprint: noDestinationItem.fingerprint
  });
  assert.equal(refused.type, "privateTransferRejected");
  assert.equal(refused.reason, "noDestination");
  assert.equal(privateStore.acceptedTransfers(workspacePage(bob)).includes(noDestinationItem.fingerprint),
    false);
  assert.deepEqual(privateStore.directInbox().map(entry => entry.id), [noDestinationItem.id]);
  assert.equal(outboxState(bob).decisions[noDestinationItem.id], undefined);

  const restored = privateStore.inspectWorkspace(bobPage);
  restored.workspace.layout.subBoards = boardsBefore;
  await privateStore.save(bobPage, restored.workspace, restored.rev, { local: true });
  const recovered = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: noDestinationItem.id,
    fingerprint: noDestinationItem.fingerprint
  });
  assert.equal(recovered.type, "privateTransferApplied");
  assert.equal(recovered.action, "accepted");
  assert.equal(Object.values(privateNotes(bob))
    .filter(note => note.body === "# No Destination\n\nNeeds a board").length, 1);
  assert.deepEqual(privateStore.directInbox(), []);

  // Workspace save interruption before it lands leaves the offer pending and retryable once.
  const sourceThree = await seedPrivateNote(alice, "# Workspace Failure\n\nRetry save",
    { x: 720, y: 240 });
  game.user = alice;
  await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceThree],
    operationId: "WorkspaceFails01"
  });
  game.user = bob;
  const thirdItem = privateStore.directInbox()[0];
  const restoreWorkspaceFail = wrapMethod(workspacePage(bob), "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes(".workspace"))) {
      throw new Error("workspace write unavailable");
    }
    return original(changes, options);
  });
  let failed;
  try {
    failed = await socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: thirdItem.id,
      fingerprint: thirdItem.fingerprint
    });
  } finally { restoreWorkspaceFail(); }
  assert.equal(failed.type, "privateTransferRejected");
  assert.equal(outboxState(bob).decisions[thirdItem.id], undefined);
  assert.deepEqual(privateStore.directInbox().map(entry => entry.id), [thirdItem.id]);
  const thirdAccepted = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: thirdItem.id,
    fingerprint: thirdItem.fingerprint
  });
  assert.equal(thirdAccepted.type, "privateTransferApplied");
  assert.equal(Object.values(privateNotes(bob))
    .filter(note => note.body === "# Workspace Failure\n\nRetry save").length, 1);

  // An acknowledgement applied before its error is verified and retried once.
  const sourceFour = await seedPrivateNote(alice, "# Applied Ack\n\nCommitted once",
    { x: 820, y: 240 });
  game.user = alice;
  await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceFour],
    operationId: "AppliedAck00001"
  });
  game.user = bob;
  const fourthItem = privateStore.directInbox()[0];
  const restoreAppliedThrow = wrapMethod(bobOutbox, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes("decisions"))) {
      await original(changes, options);
      throw new Error("decision ack acknowledgement lost");
    }
    return original(changes, options);
  });
  let appliedAck;
  try {
    appliedAck = await socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: fourthItem.id,
      fingerprint: fourthItem.fingerprint
    });
  } finally { restoreAppliedThrow(); }
  assert.equal(appliedAck.type, "privateTransferApplied");
  assert.equal(appliedAck.action, "accepted");
  assert.equal(Object.values(privateNotes(bob))
    .filter(note => note.body === "# Applied Ack\n\nCommitted once").length, 1);
  assert.deepEqual(privateStore.directInbox(), []);
});

test("direct transfer refuses spoofed actors, stale tokens, tampered ids, expired offers, caps and ownership damage", async () => {
  const { alice, bob, outsider } = await setupDirect();
  const aliceNote = await seedPrivateNote(alice, "# Integrity\n\nOriginal");
  game.user = alice;
  const spoofed = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [aliceNote],
    operationId: "SpoofedOffer001", fromUserId: bob.id
  });
  assert.equal(spoofed.type, "privateTransferRejected");
  assert.equal(spoofed.reason, "forbidden");
  assert.equal(outboxState(alice).offers?.SpoofedOffer001, undefined);
  const selfSend = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: alice.id, noteIds: [aliceNote],
    operationId: "SelfOffer000001"
  });
  assert.equal(selfSend.type, "privateTransferRejected");
  assert.equal(selfSend.reason, "self");

  const sent = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [aliceNote],
    operationId: "IntegrityOffer01"
  });
  assert.equal(sent.action, "sent");
  const aliceOutbox = outboxPage(alice);
  // A malformed sibling record is isolated; the valid offer still lists.
  await aliceOutbox.update({
    [`flags.${MODULE_ID}.${FLAG}.offers.badrecord000001`]: {
      version: 1, id: "badrecord000001", senderId: alice.id, recipientId: bob.id,
      sourceKind: "private", sourcePageId: "unsafe.id", sourceIds: ["__proto__"],
      createdAt: Date.now(), transfer: {}
    }
  });

  game.user = bob;
  let inbox = privateStore.directInbox();
  assert.equal(inbox.length, 1);
  const item = inbox[0];

  // Stale expected token after sender-edited payload is refused.
  const originalNotes = structuredClone(
    outboxState(alice).offers.IntegrityOffer01.transfer.notes);
  const tamperedNotes = structuredClone(originalNotes);
  tamperedNotes[0].note.body = "# Integrity\n\nTampered";
  await aliceOutbox.update({
    [`flags.${MODULE_ID}.${FLAG}.offers.IntegrityOffer01.transfer.notes`]: tamperedNotes
  });
  const changed = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
  });
  assert.equal(changed.type, "privateTransferRejected");
  assert.equal(privateNotes(bob).length, 0);
  assert.deepEqual(privateStore.directInbox().map(entry => entry.id), [item.id]);
  const refreshed = privateStore.directInbox()[0];
  assert.notEqual(refreshed.fingerprint, item.fingerprint);
  assert.equal(JSON.stringify(refreshed).includes("Tampered"), false);
  // Restore the original offered snapshot before further checks.
  await aliceOutbox.update({
    [`flags.${MODULE_ID}.${FLAG}.offers.IntegrityOffer01.transfer.notes`]: originalNotes
  });
  assert.equal(privateStore.directInbox()[0].fingerprint, item.fingerprint);

  // Expiry hides the offer and refuses decisions.
  const old = Date.now() - 31 * 24 * 60 * 60 * 1000;
  await aliceOutbox.update({
    [`flags.${MODULE_ID}.${FLAG}.offers.IntegrityOffer01.createdAt`]: old,
    [`flags.${MODULE_ID}.${FLAG}.offers.IntegrityOffer01.transfer.createdAt`]: old
  });
  assert.deepEqual(privateStore.directInbox(), []);
  const expiredAccept = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
  });
  assert.equal(expiredAccept.type, "privateTransferRejected");
  assert.equal(Object.values(privateNotes(bob)).length, 0);
  const restoredAt = Date.now();
  await aliceOutbox.update({
    [`flags.${MODULE_ID}.${FLAG}.offers.IntegrityOffer01.createdAt`]: restoredAt,
    [`flags.${MODULE_ID}.${FLAG}.offers.IntegrityOffer01.transfer.createdAt`]: restoredAt
  });

  // Ownership damage on the recipient workspace prevents actions and writes.
  const bobWorkspace = workspacePage(bob);
  const originalOwnership = structuredClone(bobWorkspace.ownership);
  await bobWorkspace.update({
    ownership: { default: 0, [bob.id]: 3, [alice.id]: 2 }
  }, { recursive: false });
  assert.deepEqual(privateStore.directInbox(), []);
  const damagedAccept = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
  });
  assert.equal(damagedAccept.type, "privateTransferRejected");
  assert.equal(Object.values(privateNotes(bob)).length, 0);
  await bobWorkspace.update({ ownership: originalOwnership }, { recursive: false });
  assert.equal(privateStore.directInbox().length, 1);

  // Only participating provisioned active workspaces are valid recipients.
  game.user = alice;
  const missing = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: "MissingUser00001", noteIds: [aliceNote],
    operationId: "MissingTarget001"
  });
  assert.equal(missing.type, "privateTransferRejected");
  assert.equal(missing.reason, "userMissing");
  const ineligible = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: outsider.id, noteIds: [aliceNote],
    operationId: "IneligibleUser01"
  });
  assert.equal(ineligible.type, "privateTransferRejected");
  assert.equal(ineligible.reason, "noDestination");
  assert.equal(outboxState(alice).offers.IneligibleUser01, undefined);

  // Per-sender pending cap is enforced before writing beyond the existing pending offer.
  game.user = alice;
  for (let index = 0; index < MAX_PENDING_PER_SENDER - 1; index++) {
    const reply = await socket.requestEditReply({
      type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [aliceNote],
      operationId: `CapOffer00000${index}`
    });
    assert.equal(reply.type, "privateTransferApplied");
  }
  const overCap = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [aliceNote],
    operationId: "CapOfferTooMany1"
  });
  assert.equal(overCap.type, "privateTransferRejected");
  assert.equal(overCap.reason, "senderInboxFull");
  assert.equal(outboxState(alice).offers.CapOfferTooMany1, undefined);

  // A nonparticipating role-0 user never gets transport access even as viewer.
  game.user = outsider;
  assert.deepEqual(privateStore.directInbox(), []);
});

test("canceled, false-returning, no-op and unapplied workspace writes keep the offer pending", async () => {
  for (const mode of ["null", "false", "noop"]) {
    const { alice, bob } = await setupDirect();
    const sourceId = await seedPrivateNote(alice, `# Cancel ${mode}\n\nPending copy`);
    game.user = alice;
    const sent = await socket.requestEditReply({
      type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
      operationId: `CancelMode0000${mode.slice(0, 1).toUpperCase()}`
    });
    assert.equal(sent.action, "sent");
    game.user = bob;
    const item = privateStore.directInbox()[0];
    const page = workspacePage(bob);
    const restore = wrapMethod(page, "update", original => async (changes, options) => {
      if (Object.keys(changes).some(key => key.includes(".workspace"))) {
        if (mode === "null") return null;
        if (mode === "false") return false;
        return page;
      }
      return original(changes, options);
    });
    let reply;
    try {
      reply = await socket.requestEditReply({
        type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
      });
    } finally { restore(); }
    assert.equal(reply.type, "privateTransferRejected", `${mode} update is not success`);
    assert.equal(outboxState(bob).decisions[item.id], undefined,
      `${mode} update writes no accepted acknowledgement`);
    assert.deepEqual(privateStore.directInbox().map(entry => entry.id), [item.id]);
    assert.equal(privateNotes(bob).length, 0);
    assert.equal(privateStore.acceptedTransfers(workspacePage(bob)).includes(item.fingerprint),
      false);
  }

  // A partial write that leaves a receipt without the imported copy is not verified success.
  const { alice, bob } = await setupDirect();
  const sourceId = await seedPrivateNote(alice, "# Partial Receipt\n\nMissing copy");
  game.user = alice;
  await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
    operationId: "PartialReceipt01"
  });
  game.user = bob;
  const item = privateStore.directInbox()[0];
  const page = workspacePage(bob);
  const restorePartial = wrapMethod(page, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes(".workspace"))) {
      const partial = Object.fromEntries(Object.entries(changes)
        .filter(([key]) => !key.includes(".workspace")));
      await original(partial, options);
      return page;
    }
    return original(changes, options);
  });
  let partialReply;
  try {
    partialReply = await socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
    });
  } finally { restorePartial(); }
  assert.equal(partialReply.type, "privateTransferRejected");
  assert.equal(outboxState(bob).decisions[item.id], undefined);
  assert.equal(privateNotes(bob).length, 0);
  assert.deepEqual(privateStore.directInbox().map(entry => entry.id), [item.id]);
});

test("missing database pages never fall back to stale cached workspace or outbox pages", async () => {
  const { alice, bob, containers } = await setupDirect();
  const sourceId = await seedPrivateNote(alice, "# Missing Fresh\n\nNo stale fallback");
  game.user = alice;
  await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
    operationId: "MissingFresh001"
  });
  game.user = bob;
  const item = privateStore.directInbox()[0];
  const bobPage = workspacePage(bob);
  const originalDatabase = JournalEntryPage.database;
  try {
    JournalEntryPage.database = {
      get: async (_DocumentClass, { query }) => {
        if (query._id === bobPage.id) return [];
        const cached = containers.private.pages.get(query._id);
        return cached ? [cached] : [];
      }
    };
    const missingWorkspace = await socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
    });
    assert.equal(missingWorkspace.type, "privateTransferRejected");
    assert.equal(outboxState(bob).decisions[item.id], undefined);
    assert.equal(privateNotes(bob).length, 0);
    assert.deepEqual(privateStore.directInbox().map(entry => entry.id), [item.id]);
  } finally {
    if (originalDatabase === undefined) delete JournalEntryPage.database;
    else JournalEntryPage.database = originalDatabase;
  }

  const aliceOutbox = outboxPage(alice);
  const secondSource = await seedPrivateNote(alice, "# Missing Outbox\n\nReject", { x: 520 });
  try {
    JournalEntryPage.database = {
      get: async (_DocumentClass, { query }) => {
        if (query._id === aliceOutbox.id) return [];
        const cached = containers.private.pages.get(query._id);
        return cached ? [cached] : [];
      }
    };
    game.user = alice;
    const missingOutbox = await socket.requestEditReply({
      type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [secondSource],
      operationId: "MissingOutbox01"
    });
    assert.equal(missingOutbox.type, "privateTransferRejected");
    assert.equal(outboxState(alice).offers.MissingOutbox01, undefined);
  } finally {
    if (originalDatabase === undefined) delete JournalEntryPage.database;
    else JournalEntryPage.database = originalDatabase;
  }
});

test("same-profile accept and decline serialize through one refreshed decision turn", async () => {
  const { alice, bob } = await setupDirect();
  const sourceId = await seedPrivateNote(alice, "# Decision Race\n\nOne terminal state");
  game.user = alice;
  await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
    operationId: "DecisionRace001"
  });
  game.user = bob;
  const item = privateStore.directInbox()[0];
  const page = workspacePage(bob);
  let releaseGate;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  let enteredResolve;
  const entered = new Promise(resolve => { enteredResolve = resolve; });
  let paused = false;
  const restore = wrapMethod(page, "update", original => async (changes, options) => {
    if (!paused && Object.keys(changes).some(key => key.includes(".workspace"))) {
      paused = true;
      enteredResolve();
      await gate;
    }
    return original(changes, options);
  });
  let acceptReply;
  let declineReply;
  try {
    const acceptPromise = socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
    });
    await entered;
    const declinePromise = socket.requestEditReply({
      type: "declinePrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    releaseGate();
    [acceptReply, declineReply] = await Promise.all([acceptPromise, declinePromise]);
  } finally {
    releaseGate();
    restore();
  }
  assert.equal(acceptReply.type, "privateTransferApplied");
  assert.equal(acceptReply.action, "accepted");
  assert.equal(declineReply.type, "privateTransferRejected");
  const decision = outboxState(bob).decisions[item.id];
  assert.equal(decision?.decision, "accepted");
  assert.equal(Object.values(privateNotes(bob))
    .filter(note => note.body === "# Decision Race\n\nOne terminal state").length, 1);
  assert.deepEqual(privateStore.directInbox(), []);
});

test("interrupted acceptance receipt is authoritative against decline and keeps retry available", async () => {
  const { alice, bob } = await setupDirect();
  const sourceId = await seedPrivateNote(alice, "# Authoritative\n\nReceipt wins");
  game.user = alice;
  await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
    operationId: "Authoritative01"
  });
  game.user = bob;
  const item = privateStore.directInbox()[0];
  const bobOutbox = outboxPage(bob);
  const restoreAckFail = wrapMethod(bobOutbox, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes("decisions"))) {
      throw new Error("terminal acknowledgement interrupted");
    }
    return original(changes, options);
  });
  let interrupted;
  try {
    interrupted = await socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
    });
  } finally { restoreAckFail(); }
  assert.equal(interrupted.type, "privateTransferRejected");
  assert.ok(privateStore.acceptedTransfers(workspacePage(bob)).includes(item.fingerprint));
  assert.equal(outboxState(bob).decisions[item.id], undefined);
  assert.deepEqual(privateStore.directInbox().map(entry => entry.id), [item.id],
    "the UI still sees the pending offer before its acknowledgement");

  const declined = await socket.requestEditReply({
    type: "declinePrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
  });
  assert.equal(declined.type, "privateTransferRejected",
    "decline must never succeed after the import receipt landed");
  const afterDecline = outboxState(bob).decisions[item.id];
  assert.notEqual(afterDecline?.decision, "declined");
  assert.equal(Object.values(privateNotes(bob))
    .filter(note => note.body === "# Authoritative\n\nReceipt wins").length, 1);

  const retried = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
  });
  assert.equal(retried.type, "privateTransferApplied");
  assert.equal(retried.action, "accepted");
  assert.equal(retried.alreadyAccepted, true);
  assert.equal(outboxState(bob).decisions[item.id]?.decision, "accepted");
  assert.equal(Object.values(privateNotes(bob))
    .filter(note => note.body === "# Authoritative\n\nReceipt wins").length, 1);
  assert.deepEqual(privateStore.directInbox(), []);
});

test("live direct receipts survive historical cap rollover and deliberate deletion", async () => {
  const { alice, bob } = await setupDirect();
  const sourceId = await seedPrivateNote(alice, "# Live Receipt\n\nProtected");
  game.user = alice;
  await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
    operationId: "LiveReceipt0001"
  });
  game.user = bob;
  const item = privateStore.directInbox()[0];
  const bobOutbox = outboxPage(bob);
  const restoreAckFail = wrapMethod(bobOutbox, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes("decisions"))) {
      throw new Error("ack interruption leaves live receipt");
    }
    return original(changes, options);
  });
  let interrupted;
  try {
    interrupted = await socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
    });
  } finally { restoreAckFail(); }
  assert.equal(interrupted.type, "privateTransferRejected");
  assert.ok(privateStore.acceptedTransfers(workspacePage(bob)).includes(item.fingerprint));

  // Add more historical receipts than the cap while the offer is still live and undecided.
  for (let index = 0; index < MAX_ACCEPTED_TRANSFERS + 5; index++) {
    const page = workspacePage(bob);
    await privateStore.saveAccepted(page, privateStore.read(page),
      privateStore.flags(page).rev, `historical-receipt-${index}`);
  }
  assert.ok(privateStore.acceptedTransfers(workspacePage(bob)).includes(item.fingerprint),
    "the live direct receipt is not evicted by historical rollover");

  // Deliberately delete the imported copy; the receipt still prevents a duplicate import.
  const page = workspacePage(bob);
  const status = privateStore.inspectWorkspace(page);
  for (const [id, note] of Object.entries(status.workspace.notes)) {
    if (note.body === "# Live Receipt\n\nProtected") {
      delete status.workspace.notes[id];
      delete status.workspace.layout.cards[id];
    }
  }
  await privateStore.save(page, status.workspace, status.rev, { local: true });
  const retried = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
  });
  assert.equal(retried.type, "privateTransferApplied");
  assert.equal(retried.alreadyAccepted, true);
  assert.deepEqual(privateStore.directInbox(), []);
  assert.equal(privateNotes(bob).length, 0,
    "the committed receipt prevents re-import after deletion");
});

test("direct inbox reads receipts from the fresh stored workspace page, not a stale cache", async () => {
  const { alice, bob, containers } = await setupDirect();
  const sourceId = await seedPrivateNote(alice, "# Fresh Receipt\n\nRead stored page");
  game.user = alice;
  await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
    operationId: "FreshReceipt001"
  });
  game.user = bob;
  const item = privateStore.directInbox()[0];
  const bobOutbox = outboxPage(bob);
  const restoreAckFail = wrapMethod(bobOutbox, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes("decisions"))) {
      throw new Error("ack interrupted before fresh retry");
    }
    return original(changes, options);
  });
  let interrupted;
  try {
    interrupted = await socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
    });
  } finally { restoreAckFail(); }
  assert.equal(interrupted.type, "privateTransferRejected");
  const bobPage = workspacePage(bob);
  assert.ok(privateStore.acceptedTransfers(bobPage).includes(item.fingerprint));
  const freshSnapshot = {
    id: bobPage.id, type: bobPage.type, parent: bobPage.parent,
    flags: structuredClone(bobPage.flags), ownership: structuredClone(bobPage.ownership),
    system: bobPage.system, name: bobPage.name
  };
  // Stale cached document loses its receipt while the stored fresh page still has it.
  bobPage.flags[MODULE_ID].private.acceptedTransfers =
    privateStore.acceptedTransfers(bobPage).filter(id => id !== item.fingerprint);
  const originalDatabase = JournalEntryPage.database;
  try {
    JournalEntryPage.database = {
      get: async (_DocumentClass, { query }) => {
        if (query._id === bobPage.id) return [freshSnapshot];
        const cached = containers.private.pages.get(query._id);
        return cached ? [cached] : [];
      }
    };
    const retried = await socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
    });
    assert.equal(retried.type, "privateTransferApplied");
    assert.equal(retried.alreadyAccepted, true);
    assert.equal(Object.values(privateNotes(bob))
      .filter(note => note.body === "# Fresh Receipt\n\nRead stored page").length, 1);
    assert.equal(outboxState(bob).decisions[item.id]?.decision, "accepted");
  } finally {
    if (originalDatabase === undefined) delete JournalEntryPage.database;
    else JournalEntryPage.database = originalDatabase;
  }
});

test("unexpired decisions are not capped away at the old 200 boundary", async () => {
  const { alice, bob, carol } = await setupDirect();
  const aliceNote = await seedPrivateNote(alice, "# Old Cap Alice\n\nStay declined");
  const carolNote = await seedPrivateNote(carol, "# Old Cap Carol\n\nSecond decline");
  game.user = alice;
  await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [aliceNote],
    operationId: "OldCapAlice001"
  });
  game.user = carol;
  await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [carolNote],
    operationId: "OldCapCarol001"
  });
  game.user = bob;
  const inbox = privateStore.directInbox();
  const aliceItem = inbox.find(item => item.senderId === alice.id);
  const carolItem = inbox.find(item => item.senderId === carol.id);
  const declinedAlice = await socket.requestEditReply({
    type: "declinePrivateTransfer", transferId: aliceItem.id,
    fingerprint: aliceItem.fingerprint
  });
  assert.equal(declinedAlice.action, "declined");
  const bobOutbox = outboxPage(bob);
  const fill = structuredClone(readDirectOutbox(bobOutbox).decisions);
  const base = Date.now() + 10_000;
  for (let index = 0; index < 205; index++) {
    const senderId = "FakeSender000001";
    const offerId = `OldCapFake${String(index).padStart(6, "0")}`;
    const handle = directOfferHandle(senderId, offerId);
    fill[handle] = {
      version: 1, senderId, offerId, fingerprint: "a".repeat(64),
      decision: "declined", at: base + index
    };
  }
  await bobOutbox.update({
    [`flags.${MODULE_ID}.${FLAG}.decisions`]: fill
  });
  const declinedCarol = await socket.requestEditReply({
    type: "declinePrivateTransfer", transferId: carolItem.id,
    fingerprint: carolItem.fingerprint
  });
  assert.equal(declinedCarol.action, "declined");
  const decisions = outboxState(bob).decisions;
  assert.equal(decisions[aliceItem.id]?.decision, "declined",
    "an unexpired decision older than the old cap survives newer decisions");
  assert.equal(Object.keys(decisions).length >= 206, true);
  assert.deepEqual(privateStore.directInbox(), [],
    "the declined offer is not resurrected after the old cap boundary");
});

test("detached read-only database snapshots validate fresh state while live bound pages are written", async () => {
  const { alice, bob, containers } = await setupDirect();
  const firstSource = await seedPrivateNote(alice, "# Detached Send\n\nLive update only");
  const secondSource = await seedPrivateNote(alice, "# Detached Decline\n\nSecond copy", {
    x: 520
  });
  const restoreDatabase = useDetachedDatabase(containers);
  try {
    game.user = alice;
    const sent = await socket.requestEditReply({
      type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [firstSource],
      operationId: "DetachedSend001"
    });
    assert.equal(sent.type, "privateTransferApplied",
      "send uses the live bound outbox page for update after fresh validation");
    assert.equal(sent.action, "sent");
    assert.ok(outboxState(alice).offers.DetachedSend001);

    game.user = bob;
    const item = privateStore.directInbox()[0];
    const accepted = await socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
    });
    assert.equal(accepted.type, "privateTransferApplied",
      "accept updates the live workspace and live outbox pages");
    assert.equal(accepted.action, "accepted");
    assert.equal(Object.values(privateNotes(bob))
      .filter(note => note.body === "# Detached Send\n\nLive update only").length, 1);
    assert.equal(outboxState(bob).decisions[item.id]?.decision, "accepted");
    assert.deepEqual(privateStore.directInbox(), []);

    game.user = alice;
    const secondSent = await socket.requestEditReply({
      type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [secondSource],
      operationId: "DetachedDecline1"
    });
    assert.equal(secondSent.type, "privateTransferApplied");
    game.user = bob;
    const secondItem = privateStore.directInbox()[0];
    const declined = await socket.requestEditReply({
      type: "declinePrivateTransfer", transferId: secondItem.id,
      fingerprint: secondItem.fingerprint
    });
    assert.equal(declined.type, "privateTransferApplied",
      "decline updates the live outbox page");
    assert.equal(declined.action, "declined");
    assert.equal(outboxState(bob).decisions[secondItem.id]?.decision, "declined");
    assert.equal(Object.values(privateNotes(bob))
      .some(note => note.body === "# Detached Decline\n\nSecond copy"), false);
    assert.deepEqual(privateStore.directInbox(), []);
  } finally {
    restoreDatabase();
  }
});

test("direct updates fail closed when the live binding no longer matches the fresh snapshot", async () => {
  const { alice, bob, containers } = await setupDirect();
  const sourceId = await seedPrivateNote(alice, "# Live Binding\n\nFail closed");
  const aliceOutbox = outboxPage(alice);
  const originalOutboxOwnership = structuredClone(aliceOutbox.ownership);
  let outboxCalls = 0;
  const restoreDatabase = useDetachedDatabase(containers, (id, live, snapshot) => {
    if (id === aliceOutbox.id && ++outboxCalls === 2) {
      // The fresh validation snapshot still looks valid, but the live embedded page is no
      // longer the bound owner-only outbox after the snapshot was prepared.
      live.ownership = { ...live.ownership, [bob.id]: 3 };
    }
    return [snapshot];
  });
  try {
    game.user = alice;
    const reply = await socket.requestEditReply({
      type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
      operationId: "LiveBinding001"
    });
    assert.equal(reply.type, "privateTransferRejected");
    assert.equal(reply.reason, "stale");
    assert.equal(outboxState(alice).offers.LiveBinding001, undefined);
  } finally {
    restoreDatabase();
    aliceOutbox.ownership = originalOutboxOwnership;
  }

  const workspace = workspacePage(bob);
  const originalWorkspaceOwnership = structuredClone(workspace.ownership);
  const second = await seedPrivateNote(alice, "# Workspace Binding\n\nFail closed", { x: 520 });
  game.user = alice;
  const secondSent = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [second],
    operationId: "WorkspaceBind001"
  });
  assert.equal(secondSent.type, "privateTransferApplied");
  game.user = bob;
  const item = privateStore.directInbox()[0];
  let workspaceCalls = 0;
  const restoreWorkspaceDatabase = useDetachedDatabase(containers, (id, live, snapshot) => {
    if (id === workspace.id && ++workspaceCalls === 3) {
      live.ownership = { ...live.ownership, [alice.id]: 2 };
    }
    return [snapshot];
  });
  try {
    const reply = await socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
    });
    assert.equal(reply.type, "privateTransferRejected");
    assert.equal(outboxState(bob).decisions[item.id], undefined);
    assert.equal(Object.values(privateNotes(bob))
      .some(note => note.body === "# Workspace Binding\n\nFail closed"), false);
    assert.ok(outboxState(alice).offers.WorkspaceBind001);
  } finally {
    restoreWorkspaceDatabase();
    workspace.ownership = originalWorkspaceOwnership;
  }
  assert.deepEqual(privateStore.directInbox().map(entry => entry.id), [item.id]);
});

test("far shared and private offers accept onto a crowded recipient cork without duplicates", async () => {
  const { alice, bob, containers } = await setupDirect();
  const normalBoard = { x: 0, y: 0, width: 1200, height: 900, name: "Recipient Board" };
  await setWorkspaceBoards(alice, {
    far: { x: -9000, y: -9000, width: 1200, height: 900, name: "Far Private" }
  });
  const privateId = await seedPrivateNote(alice, "# Far Private Copy\n\nNegative coordinates",
    { x: -8500, y: -8400 });
  {
    const page = workspacePage(alice);
    const status = privateStore.inspectWorkspace(page);
    const sourceCard = status.workspace.layout.cards[privateId];
    sourceCard.sizing = { mode: "manual", width: 260, minHeight: 120 };
    sourceCard.rotation = 60;
    sourceCard.autoSizeOrigin = { x: sourceCard.x + 170, y: sourceCard.y + 55 };
    await privateStore.save(page, status.workspace, status.rev);
  }

  game.user = alice;
  const sharedId = await seedSharedNote(alice, "# Far Shared Copy\n\nBoard centre",
    { x: 6500, y: 6300 });
  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  const sharedCard = layout.system.cards[sharedId];
  await layout.update({
    [`system.cards.${sharedId}.sizing`]: { mode: "manual", width: 280, minHeight: 140 },
    [`system.cards.${sharedId}.rotation`]: -30,
    [`system.cards.${sharedId}.autoSizeOrigin`]:
      originFromBox({ x: sharedCard.x, y: sharedCard.y, w: 280, h: 140 }, -30)
  });

  await setWorkspaceBoards(bob, { normal: normalBoard });
  await seedPrivateNote(bob, "# Existing One", { x: 360, y: 400 });
  await seedPrivateNote(bob, "# Existing Two", { x: 700, y: 380 });
  const before = privateStore.read(workspacePage(bob));
  const existingCards = structuredClone(before.layout.cards);
  assert.equal(Object.keys(existingCards).length, 2);
  const sharedBefore = JSON.stringify(containers.shared.pages.get(sharedId).system);

  game.user = alice;
  const sentPrivate = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [privateId],
    operationId: "FarPrivateOffer1"
  });
  assert.equal(sentPrivate.type, "privateTransferApplied");
  const sentShared = await socket.requestEditReply({
    type: "sendSharedToPrivate", toUserId: bob.id, noteIds: [sharedId],
    operationId: "FarSharedOffer01"
  });
  assert.equal(sentShared.type, "privateTransferApplied");

  game.user = bob;
  const inbox = privateStore.directInbox();
  assert.equal(inbox.length, 2);
  const decisions = inbox.map(item => ({ id: item.id, fingerprint: item.fingerprint }));
  for (const item of decisions) {
    const accepted = await socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
    });
    assert.equal(accepted.type, "privateTransferApplied");
    assert.equal(accepted.action, "accepted");
    assert.equal(accepted.count, 1);
  }
  const after = privateStore.read(workspacePage(bob));
  const copies = Object.values(after.notes).filter(entry =>
    entry.body === "# Far Private Copy\n\nNegative coordinates"
    || entry.body === "# Far Shared Copy\n\nBoard centre");
  assert.equal(copies.length, 2);
  assert.equal(Object.values(after.notes)
    .filter(entry => entry.body === "# Existing One" || entry.body === "# Existing Two").length, 2);
  for (const copy of copies) {
    const card = after.layout.cards[copy.id];
    assert.equal(card.boardId, "normal");
    assert.equal(placeNewMember(after.layout.subBoards, card, "cards", card.boardId), "normal");
    assert.equal(containsCorkPoint(normalBoard, card.autoSizeOrigin), true);
    for (const [existingId, existingCard] of Object.entries(existingCards)) {
      assert.deepEqual(after.layout.cards[existingId], existingCard,
        "existing cards never move during acceptance");
      assert.equal(boundsOverlap(
        rotatedCardBounds(card, after.notes[copy.id]),
        rotatedCardBounds(existingCard, after.notes[existingId])
      ), false);
    }
  }
  for (let first = 0; first < copies.length; first++) {
    for (let second = first + 1; second < copies.length; second++) {
      assert.equal(boundsOverlap(
        rotatedCardBounds(after.layout.cards[copies[first].id], copies[first]),
        rotatedCardBounds(after.layout.cards[copies[second].id], copies[second])
      ), false, "fallback imports do not overlap each other");
    }
  }
  const privateCopy = copies.find(entry => entry.body.includes("Far Private"));
  const privateCard = after.layout.cards[privateCopy.id];
  assert.equal(privateCard.rotation, 60);
  assert.ok(Math.abs((privateCard.autoSizeOrigin.x - privateCard.x) - 170) < 1e-6);
  assert.ok(Math.abs((privateCard.autoSizeOrigin.y - privateCard.y) - 55) < 1e-6);
  const sharedCopy = copies.find(entry => entry.body.includes("Far Shared"));
  assert.equal(after.layout.cards[sharedCopy.id].rotation, -30);
  assert.equal(JSON.stringify(containers.shared.pages.get(sharedId).system), sharedBefore);
  assert.deepEqual(privateStore.directInbox(), []);

  // Repeating the accepted decision never imports a duplicate copy.
  for (const item of decisions) {
    const repeated = await socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
    });
    assert.equal(repeated.type, "privateTransferApplied");
    assert.equal(repeated.alreadyAccepted, true);
  }
  assert.equal(Object.values(privateStore.read(workspacePage(bob)).notes)
    .filter(entry => entry.body === "# Far Private Copy\n\nNegative coordinates").length, 1);
  assert.equal(Object.values(privateStore.read(workspacePage(bob)).notes)
    .filter(entry => entry.body === "# Far Shared Copy\n\nBoard centre").length, 1);

  // No board leaves the offer pending; restoring the board retries once.
  game.user = alice;
  const retryShared = await seedSharedNote(alice, "# Empty Boards Offer\n\nRetryable",
    { x: 6200, y: 6100 });
  const sentRetry = await socket.requestEditReply({
    type: "sendSharedToPrivate", toUserId: bob.id, noteIds: [retryShared],
    operationId: "EmptyBoardsOffer1"
  });
  assert.equal(sentRetry.type, "privateTransferApplied");
  await setWorkspaceBoards(bob, {});
  game.user = bob;
  const retryItem = privateStore.directInbox()[0];
  const refused = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: retryItem.id,
    fingerprint: retryItem.fingerprint
  });
  assert.equal(refused.type, "privateTransferRejected");
  assert.equal(refused.reason, "noDestination");
  assert.equal(privateStore.acceptedTransfers(workspacePage(bob)).includes(retryItem.fingerprint),
    false);
  assert.deepEqual(privateStore.directInbox().map(entry => entry.id), [retryItem.id]);
  assert.equal(outboxState(bob).decisions[retryItem.id], undefined);

  await setWorkspaceBoards(bob, { normal: normalBoard });
  const recovered = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: retryItem.id,
    fingerprint: retryItem.fingerprint
  });
  assert.equal(recovered.type, "privateTransferApplied");
  assert.equal(recovered.action, "accepted");
  assert.equal(Object.values(privateStore.read(workspacePage(bob)).notes)
    .filter(entry => entry.body === "# Empty Boards Offer\n\nRetryable").length, 1);
  const recoveredAgain = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: retryItem.id,
    fingerprint: retryItem.fingerprint
  });
  assert.equal(recoveredAgain.alreadyAccepted, true);
  assert.equal(Object.values(privateStore.read(workspacePage(bob)).notes)
    .filter(entry => entry.body === "# Empty Boards Offer\n\nRetryable").length, 1);
  const finalWorkspace = privateStore.read(workspacePage(bob));
  for (const [existingId, existingCard] of Object.entries(existingCards)) {
    assert.deepEqual(finalWorkspace.layout.cards[existingId], existingCard);
  }
});

test("fresh direct scan reads validated outboxes in bounded parallel and preserves sender order", async () => {
  const { alice, bob, carol, extras, containers } = await setupDirect(["Delta"]);
  const [delta] = extras;
  for (const [sender, operationId] of [
    [alice, "ScanOrderAlice1"], [carol, "ScanOrderCarol1"], [delta, "ScanOrderDelta1"]
  ]) {
    const noteId = await seedPrivateNote(sender, `# Scan order ${sender.name}\n\nBody`);
    game.user = sender;
    const sent = await socket.requestEditReply({
      type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [noteId], operationId
    });
    assert.equal(sent.type, "privateTransferApplied");
  }
  const gates = new Map();
  const started = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const delivery = {
    outbox: userId => privateStore.directOutbox(userId),
    trustedOutbox: userId => privateStore.trustedOutbox(userId),
    freshOutboxPage: async (descriptor, userId) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      started.push(userId);
      await new Promise(resolve => gates.set(userId, resolve));
      inFlight -= 1;
      return containers.private.pages.get(descriptor.outboxPageId) ?? null;
    }
  };
  const pending = scanFreshDirectOffers({
    senderIds: [delta.id, carol.id, alice.id],
    recipientId: bob.id,
    now: Date.now(),
    sharedId: containers.ids.shared,
    delivery
  });
  assert.deepEqual(started.slice().sort(),
    [alice.id, bob.id, carol.id, delta.id].sort(),
    "validated outboxes are requested together instead of one at a time");
  for (const userId of [alice.id, carol.id, delta.id, bob.id]) gates.get(userId)?.();
  const result = await pending;
  assert.equal(result.incomplete, false);
  assert.equal(maxInFlight > 1 && maxInFlight <= 4, true,
    "fresh scan concurrency is parallel and bounded");
  assert.deepEqual(result.offers.map(item => item.senderId),
    [delta.id, carol.id, alice.id],
    "result ordering follows the requested sender order, not read completion order");
});

test("direct send scans only validated outboxes with bounded parallel round trips and refuses partial scans", async () => {
  const { alice, bob, carol, extras, containers } = await setupDirect(
    ["Delta", "Echo", "Foxtrot", "Golf", "Hotel", "India"]);
  const sourceId = await seedPrivateNote(alice, "# Bounded Scan\n\nRound trips");
  const participants = [alice, bob, carol, ...extras];
  const outboxIds = new Set(participants.map(user => outboxPage(user).id));
  let inFlight = 0;
  let maxInFlight = 0;
  const readIds = [];
  const restoreReads = useDetachedDatabase(containers, async (id, live, snapshot) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    readIds.push(id);
    await Promise.resolve();
    inFlight -= 1;
    return [snapshot];
  });
  let sent;
  try {
    game.user = alice;
    sent = await socket.requestEditReply({
      type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
      operationId: "BoundedScan001"
    });
  } finally {
    restoreReads();
  }
  assert.equal(sent.type, "privateTransferApplied");
  assert.ok(outboxState(alice).offers.BoundedScan001);
  assert.equal(readIds.every(id => outboxIds.has(id)), true,
    "the send scan never fetches workspace pages");
  assert.equal(readIds.length >= 6 + extras.length, true,
    "all validated participating outboxes and the recipient are read");
  assert.equal(maxInFlight > 1 && maxInFlight <= 4, true,
    "remote outbox snapshots use small bounded parallel reads");

  const failedIds = [];
  const restoreUnavailable = useDetachedDatabase(containers, async (id, live, snapshot) => {
    failedIds.push(id);
    await Promise.resolve();
    if (id === outboxPage(carol).id) throw new Error("sender outbox unavailable");
    return [snapshot];
  });
  let refused;
  try {
    game.user = alice;
    refused = await socket.requestEditReply({
      type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
      operationId: "UnavailableSender1"
    });
  } finally {
    restoreUnavailable();
  }
  assert.equal(refused.type, "privateTransferRejected");
  assert.equal(refused.reason, "stale");
  assert.equal(outboxState(alice).offers.UnavailableSender1, undefined);
  assert.equal(failedIds.includes(outboxPage(extras[0]).id), true,
    "one unavailable sender does not abort reads for its peers");
  assert.equal(failedIds.includes(outboxPage(extras[extras.length - 1]).id), true);
});

test("inbox sender index fails closed instead of using a partial scan after an exception", async () => {
  const { alice, bob } = await setupDirect();
  const sourceId = await seedPrivateNote(alice, "# Partial index\n\nMust not leak");
  game.user = alice;
  const sent = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
    operationId: "PartialIndex001"
  });
  assert.equal(sent.type, "privateTransferApplied");
  game.user = bob;
  assert.equal(privateStore.directInbox().length, 1);

  const senderPage = workspacePage(alice);
  let calls = 0;
  const restorePages = wrapMethod(privateStore, "pages", original => function (...args) {
    calls += 1;
    if (calls === 1) return original(...args);
    return (function* partialPageScan() {
      yield senderPage;
      throw new Error("private page scan interrupted");
    })();
  });
  let inbox;
  try {
    inbox = privateStore.directInbox();
  } finally {
    restorePages();
  }
  assert.deepEqual(inbox, [],
    "a failed scan returns no sender entries rather than the already-yielded prefix");
  assert.equal(privateStore.directInbox().length, 1, "healthy reads resume after the exception");
});

test("private transfers route before shared consent/context gates while shared actions stay gated", async () => {
  const { gm, alice, bob, carol } = await setupDirect([], { enableConsent: false });
  assert.notEqual(game.settings.get(MODULE_ID, "allowPlayersEditMainDesk"), true,
    "Main desk editing was never enabled");
  assert.equal(gm.active, false, "GM is offline");

  const sourceId = await seedPrivateNote(alice, "# Never Consented\n\nPrivate send");
  assert.ok(outboxPage(alice));
  game.user = alice;
  const sent = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
    operationId: "NeverConsent001"
  });
  assert.equal(sent.type, "privateTransferApplied");
  assert.equal(sent.action, "sent");
  assert.equal(outboxState(alice).offers.NeverConsent001.recipientId, bob.id);

  game.user = bob;
  const inbox = privateStore.directInbox();
  assert.equal(inbox.length, 1);
  const accepted = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: inbox[0].id,
    fingerprint: inbox[0].fingerprint
  });
  assert.equal(accepted.type, "privateTransferApplied");
  assert.equal(accepted.action, "accepted");
  const delivered = Object.values(privateNotes(bob))
    .find(note => note.body === "# Never Consented\n\nPrivate send");
  assert.ok(delivered, "accepted private transfer imports the note");
  assert.equal(delivered.authorId, alice.id);
  assert.deepEqual(privateStore.directInbox(), []);

  game.user = alice;
  const secondSource = await seedPrivateNote(alice, "# Never Consented Decline\n\nSecond",
    { x: 520 });
  const secondSent = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [secondSource],
    operationId: "NeverConsent002"
  });
  assert.equal(secondSent.type, "privateTransferApplied");
  game.user = bob;
  const secondInbox = privateStore.directInbox();
  assert.equal(secondInbox.length, 1);
  const declined = await socket.requestEditReply({
    type: "declinePrivateTransfer", transferId: secondInbox[0].id,
    fingerprint: secondInbox[0].fingerprint
  });
  assert.equal(declined.type, "privateTransferApplied");
  assert.equal(declined.action, "declined");
  assert.equal(outboxState(bob).decisions[secondInbox[0].id]?.decision, "declined");
  assert.equal(Object.values(privateNotes(bob))
    .some(note => note.body === "# Never Consented Decline\n\nSecond"), false);
  assert.deepEqual(privateStore.directInbox(), []);

  game.user = alice;
  const spoofed = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [sourceId],
    operationId: "SpoofNever000001", fromUserId: bob.id
  });
  assert.equal(spoofed.type, "privateTransferRejected");
  assert.equal(spoofed.reason, "forbidden");
  assert.equal(outboxState(alice).offers.SpoofNever000001, undefined);

  const thirdSource = await seedPrivateNote(alice, "# Never Consented Spoof\n\nThird",
    { x: 620 });
  const thirdSent = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [thirdSource],
    operationId: "NeverConsent003"
  });
  assert.equal(thirdSent.type, "privateTransferApplied");
  game.user = bob;
  const pending = privateStore.directInbox()[0];
  assert.ok(pending);
  game.user = carol;
  for (const type of ["acceptPrivateTransfer", "declinePrivateTransfer"]) {
    const refused = await socket.requestEditReply({
      type, transferId: pending.id, fingerprint: pending.fingerprint,
      toUserId: bob.id
    });
    assert.equal(refused.type, "privateTransferRejected");
    assert.equal(refused.reason, "notYours");
  }
  game.user = bob;
  assert.deepEqual(privateStore.directInbox().map(item => item.id), [pending.id]);
  assert.equal(Object.values(privateNotes(bob))
    .some(note => note.body === "# Never Consented Spoof\n\nThird"), false);

  // Publishing, shared→private and ordinary shared writes remain behind the shared gate.
  game.user = alice;
  const publish = await socket.requestEditReply({
    type: "publishPrivateNotes", noteIds: [sourceId], target: "shared"
  });
  assert.equal(publish.type, "timeout");
  const sharedToPrivate = await socket.requestEditReply({
    type: "sendSharedToPrivate", toUserId: bob.id, noteIds: ["MissingSharedNote"],
    operationId: "NeverShared00001"
  });
  assert.equal(sharedToPrivate.type, "timeout");
  assert.equal(outboxState(alice).offers.NeverShared00001, undefined);
  const create = await socket.requestEditReply({
    type: "createNote", body: "# Blocked without consent", layout: "plain", skin: SKIN,
    x: 100, y: 100
  });
  assert.equal(create.type, "timeout");
  const pin = await socket.requestEditReply({
    type: "boardPinAction", action: { type: "add", x: 200, y: 200 }
  });
  assert.equal(pin.type, "timeout");
});

test("pending private offers remain acceptable and declinable after real shared revocation", async () => {
  const { gm, alice, bob, carol } = await setupDirect();
  const acceptSource = await seedPrivateNote(alice, "# After Revoke Accept\n\nDelivered");
  const declineSource = await seedPrivateNote(alice, "# After Revoke Decline\n\nRefused",
    { x: 520 });
  game.user = alice;
  const sentAccept = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [acceptSource],
    operationId: "RevokeAccept0001"
  });
  assert.equal(sentAccept.type, "privateTransferApplied");
  const sentDecline = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: carol.id, noteIds: [declineSource],
    operationId: "RevokeDecline001"
  });
  assert.equal(sentDecline.type, "privateTransferApplied");

  game.user = gm;
  gm.active = true;
  await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", false);
  const revoked = await revokeDirectPermissions();
  assert.equal(revoked.ok, true);
  assert.equal(revoked.restored, true);
  gm.active = false;

  game.user = alice;
  const blockedCreate = await socket.requestEditReply({
    type: "createNote", body: "# Blocked after revoke", layout: "plain", skin: SKIN,
    x: 100, y: 100
  });
  assert.equal(blockedCreate.type, "timeout");

  game.user = bob;
  const bobInbox = privateStore.directInbox();
  assert.equal(bobInbox.length, 1);
  const acceptItem = bobInbox[0];
  game.user = carol;
  for (const type of ["acceptPrivateTransfer", "declinePrivateTransfer"]) {
    const spoofed = await socket.requestEditReply({
      type, transferId: acceptItem.id, fingerprint: acceptItem.fingerprint,
      toUserId: bob.id
    });
    assert.equal(spoofed.type, "privateTransferRejected");
    assert.equal(spoofed.reason, "notYours");
  }
  game.user = bob;
  assert.deepEqual(privateStore.directInbox().map(item => item.id), [acceptItem.id]);
  assert.equal(Object.values(privateNotes(bob))
    .some(note => note.body === "# After Revoke Accept\n\nDelivered"), false);

  const accepted = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: acceptItem.id,
    fingerprint: acceptItem.fingerprint
  });
  assert.equal(accepted.type, "privateTransferApplied");
  assert.equal(accepted.action, "accepted");
  assert.equal(accepted.count, 1);
  const delivered = Object.values(privateNotes(bob))
    .find(note => note.body === "# After Revoke Accept\n\nDelivered");
  assert.ok(delivered);
  assert.equal(delivered.authorId, alice.id);
  assert.deepEqual(privateStore.directInbox(), []);

  game.user = carol;
  const carolInbox = privateStore.directInbox();
  assert.equal(carolInbox.length, 1);
  const declineItem = carolInbox[0];
  const declined = await socket.requestEditReply({
    type: "declinePrivateTransfer", transferId: declineItem.id,
    fingerprint: declineItem.fingerprint
  });
  assert.equal(declined.type, "privateTransferApplied");
  assert.equal(declined.action, "declined");
  assert.equal(outboxState(carol).decisions[declineItem.id]?.decision, "declined");
  assert.equal(Object.values(privateNotes(carol))
    .some(note => note.body === "# After Revoke Decline\n\nRefused"), false);
  assert.deepEqual(privateStore.directInbox(), []);
});
