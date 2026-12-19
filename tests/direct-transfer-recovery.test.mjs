import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser, JournalEntryPage } from "./fake-foundry.mjs";
import {
  privateStore, startPrivateTransferExpiry
} from "../scripts/store/private-store.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT } from "../scripts/store/write-mode.mjs";
import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import {
  MAX_PENDING_PER_SENDER, MAX_PENDING_TRANSFERS, TRANSFER_TTL_MS
} from "../scripts/store/private-store/transfers.mjs";
import {
  directOfferHandle, readDirectOutbox
} from "../scripts/store/private-store/direct-transfers.mjs";
import { expiredOwnOfferIds } from "../scripts/store/private-store/direct-maintenance.mjs";

let socket = null;
const FLAG = "directTransferOutbox";
const MODULE_ID_VALUE = MODULE_ID;
const SKIN = {
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
};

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

async function setupDirect(extraUsers = []) {
  const gm = makeUser("RecoveryGM000001", { isGM: true, name: "GM" });
  const alice = makeUser("RecoveryAlice001", { name: "Alice" });
  const bob = makeUser("RecoveryBob00001", { name: "Bob" });
  const carol = makeUser("RecoveryCarol01", { name: "Carol" });
  const outsider = makeUser("RecoveryOutsid1", { role: 0, name: "Outsider" });
  const extras = extraUsers.map((name, index) => makeUser(
    `Recovery${name}${String(index).padStart(2, "0")}`.slice(0, 16), { name }));
  const env = installFoundry({ user: gm, users: [gm, alice, bob, carol, outsider, ...extras] });
  const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
  containers.private.ownership = { default: 0 };
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
  assert.equal((await reconcileDirectPermissions()).ok, true);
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

function privateNotes(user) {
  return Object.values(privateStore.read(workspacePage(user)).notes);
}

function trackWrites(container) {
  let count = 0;
  const restore = [];
  for (const page of container.pages.values()) {
    restore.push(wrapMethod(page, "update", original => async (...args) => {
      count += 1;
      return original(...args);
    }));
  }
  if (typeof container.update === "function") {
    restore.push(wrapMethod(container, "update", original => async (...args) => {
      count += 1;
      return original(...args);
    }));
  }
  return { get count() { return count; }, restore() { for (const fn of restore) fn(); } };
}

async function sendPrivate(from, to, noteId, operationId) {
  game.user = from;
  const reply = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: to.id, noteIds: [noteId], operationId
  });
  assert.equal(reply.type, "privateTransferApplied");
  return reply;
}

async function waitFor(check, timeout = 2500) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await check()) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}

function setOfferTime(page, operationId, at) {
  return page.update({
    [`flags.${MODULE_ID}.${FLAG}.offers.${operationId}.createdAt`]: at,
    [`flags.${MODULE_ID}.${FLAG}.offers.${operationId}.transfer.createdAt`]: at
  });
}

test("owner maintenance repairs a missing accepted acknowledgement without importing again or touching notes", async () => {
  const { alice, bob, containers } = await setupDirect();
  const noteId = await seedPrivateNote(alice, "# Receipt Recovery\n\nImported once");
  await sendPrivate(alice, bob, noteId, "RecoveryRepair1");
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
  assert.deepEqual(privateStore.directInbox().map(entry => entry.id), [item.id]);

  // Notes may be deliberately removed after the committed receipt; the receipt still wins.
  const workspace = workspacePage(bob);
  const status = privateStore.inspectWorkspace(workspace);
  for (const [id, note] of Object.entries(status.workspace.notes)) {
    if (note.body === "# Receipt Recovery\n\nImported once") {
      delete status.workspace.notes[id];
      delete status.workspace.layout.cards[id];
    }
  }
  await privateStore.save(workspace, status.workspace, status.rev, { local: true });
  assert.equal(privateNotes(bob).length, 0);
  const workspaceWrites = trackWrites({ pages: new Map([[workspace.id, workspace]]) });
  const privateWrites = trackWrites(containers.private);
  let result;
  try {
    result = await privateStore.maintainDirectTransfers();
  } finally {
    workspaceWrites.restore();
    privateWrites.restore();
  }
  assert.equal(workspaceWrites.count, 0, "repair never writes the workspace");
  assert.equal(privateWrites.count, 1, "repair writes only the local outbox acknowledgement");
  assert.deepEqual(result.repaired, [item.id]);
  assert.equal(outboxState(bob).decisions[item.id]?.decision, "accepted");
  assert.equal(outboxState(bob).decisions[item.id]?.fingerprint, item.fingerprint);
  assert.equal(privateNotes(bob).length, 0, "repair does not import again");
  assert.deepEqual(privateStore.directInbox(), []);
  assert.equal(Object.hasOwn(result, "alreadyAccepted"), false);
  assert.equal(Object.hasOwn(result, "count"), false);

  // A delayed accept retry after the repaired acknowledgement is idempotent and never imports.
  const delayedRetry = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
  });
  assert.equal(delayedRetry.type, "privateTransferApplied");
  assert.equal(delayedRetry.action, "accepted");
  assert.equal(delayedRetry.alreadyAccepted, true);
  assert.equal(privateNotes(bob).length, 0);
  assert.equal(outboxState(bob).decisions[item.id]?.decision, "accepted");

  // Notes that merely match an offer body are not consent. Only the durable receipt counts.
  const secondSource = await seedPrivateNote(alice, "# No Receipt\n\nNot accepted", { x: 520 });
  await sendPrivate(alice, bob, secondSource, "RecoveryNoReceipt1");
  game.user = bob;
  const pending = privateStore.directInbox()[0];
  await seedPrivateNote(bob, "# No Receipt\n\nNot accepted", { x: 180, y: 420 });
  await seedPrivateNote(bob, "# No Receipt\n\nNot accepted", { x: 680, y: 420 });
  const noConsent = await privateStore.maintainDirectTransfers();
  assert.deepEqual(noConsent.repaired, []);
  assert.equal(outboxState(bob).decisions[pending.id], undefined);
  assert.equal(privateStore.directInbox().length, 1);
});

test("owner startup maintenance runs without a GM and duplicate start calls share one timer", async () => {
  const { alice, bob } = await setupDirect();
  const noteId = await seedPrivateNote(alice, "# Startup Recovery\n\nNo GM needed");
  await sendPrivate(alice, bob, noteId, "StartupRecovery1");
  game.user = bob;
  const item = privateStore.directInbox()[0];
  const bobOutbox = outboxPage(bob);
  const restoreAckFail = wrapMethod(bobOutbox, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes("decisions"))) {
      throw new Error("ack interrupted before startup");
    }
    return original(changes, options);
  });
  try {
    await socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
    });
  } finally { restoreAckFail(); }
  assert.equal(game.users.activeGM, null);
  let calls = 0;
  const restoreCount = wrapMethod(privateStore, "maintainDirectTransfers", original => (...args) => {
    calls += 1;
    return original(...args);
  });
  const timer = startPrivateTransferExpiry({ intervalMs: 60_000 });
  const again = startPrivateTransferExpiry({ intervalMs: 60_000 });
  try {
    assert.equal(timer, again);
    assert.equal(timer.hasRef?.(), false);
    assert.equal(await waitFor(() => outboxState(bob).decisions[item.id]?.decision === "accepted"), true);
    assert.equal(calls, 1, "duplicate start calls do not create another sweep");
  } finally {
    clearInterval(timer);
    restoreCount();
  }
  assert.equal(Object.values(privateNotes(bob)).filter(note =>
    note.body === "# Startup Recovery\n\nNo GM needed").length, 1);
});

test("maintenance fails closed on conflicts, changed offers, reassignment and revoked grants", async () => {
  const { alice, bob, carol } = await setupDirect();
  const first = await seedPrivateNote(alice, "# Conflict\n\nDeclined evidence");
  await sendPrivate(alice, bob, first, "ConflictOffer01");
  game.user = bob;
  const conflictItem = privateStore.directInbox()[0];
  const restoreAckFail = wrapMethod(outboxPage(bob), "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes("decisions"))) {
      throw new Error("ack failed before conflict");
    }
    return original(changes, options);
  });
  try {
    await socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: conflictItem.id, fingerprint: conflictItem.fingerprint
    });
  } finally { restoreAckFail(); }
  // Conflicting terminal decision written directly: repair must not overwrite it.
  await outboxPage(bob).update({
    [`flags.${MODULE_ID}.${FLAG}.decisions.${conflictItem.id}`]: {
      version: 1, senderId: alice.id, offerId: "ConflictOffer01",
      fingerprint: conflictItem.fingerprint, decision: "declined", at: Date.now()
    }
  });
  const conflicted = await privateStore.maintainDirectTransfers();
  assert.equal(outboxState(bob).decisions[conflictItem.id]?.decision, "declined");
  assert.ok(conflicted.conflicts.length > 0);

  // A changed offer no longer matches its receipt fingerprint and is not acknowledged.
  const second = await seedPrivateNote(alice, "# Changed\n\nOriginal body", { x: 520 });
  await sendPrivate(alice, bob, second, "ChangedOffer001");
  game.user = bob;
  const changedItem = privateStore.directInbox()[0];
  const restoreChangedFail = wrapMethod(outboxPage(bob), "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes("decisions"))) {
      throw new Error("ack failed before change");
    }
    return original(changes, options);
  });
  try {
    await socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: changedItem.id, fingerprint: changedItem.fingerprint
    });
  } finally { restoreChangedFail(); }
  const senderOutbox = outboxPage(alice);
  const offer = outboxState(alice).offers.ChangedOffer001;
  await senderOutbox.update({
    [`flags.${MODULE_ID}.${FLAG}.offers.ChangedOffer001.transfer.notes`]:
      offer.transfer.notes.map(entry => ({
        ...entry, note: { ...entry.note, body: "# Changed\n\nChanged body" }
      }))
  });
  await privateStore.maintainDirectTransfers();
  assert.equal(outboxState(bob).decisions[changedItem.id], undefined);
  assert.deepEqual(privateStore.directInbox().map(entry => entry.id), [changedItem.id],
    "the changed offer stays visible to its recipient");

  // A damaged grant revokes authority to repair or prune anything from this actor.
  const third = await seedPrivateNote(alice, "# Revoked\n\nNo authority", { x: 720 });
  await sendPrivate(alice, bob, third, "RevokedOffer001");
  game.user = bob;
  const revokedItem = privateStore.directInbox()[0];
  const restoreRevokedFail = wrapMethod(outboxPage(bob), "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes("decisions"))) {
      throw new Error("ack failed before revoke");
    }
    return original(changes, options);
  });
  try {
    await socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: revokedItem.id, fingerprint: revokedItem.fingerprint
    });
  } finally { restoreRevokedFail(); }
  const bobOutbox = outboxPage(bob);
  const originalOwnership = structuredClone(bobOutbox.ownership);
  const originalReady = bobOutbox.flags[MODULE_ID].privateOutbox.ready;
  await bobOutbox.update({
    ownership: { default: 0, [bob.id]: 2, [alice.id]: 2, [carol.id]: 2 }
  }, { recursive: false });
  const writes = trackWrites({ pages: new Map([[bobOutbox.id, bobOutbox]]) });
  try { await privateStore.maintainDirectTransfers(); } finally { writes.restore(); }
  assert.equal(writes.count, 0);
  assert.equal(outboxState(bob).decisions[revokedItem.id], undefined);
  await bobOutbox.update({ ownership: originalOwnership }, { recursive: false });
  bobOutbox.flags[MODULE_ID].privateOutbox.ready = originalReady;

  // Workspace reassignment/orphaning also fails closed until the bound active workspace exists.
  const bobWorkspace = workspacePage(bob);
  const originalState = bobWorkspace.flags[MODULE_ID].private.state;
  await bobWorkspace.update({ [`flags.${MODULE_ID}.private.state`]: "orphaned" });
  const orphanedWrites = trackWrites({ pages: new Map([[bobOutbox.id, bobOutbox], [bobWorkspace.id, bobWorkspace]]) });
  try { await privateStore.maintainDirectTransfers(); } finally { orphanedWrites.restore(); }
  assert.equal(orphanedWrites.count, 0);
  await bobWorkspace.update({ [`flags.${MODULE_ID}.private.state`]: originalState });
  const repaired = await privateStore.maintainDirectTransfers();
  assert.ok(repaired.repaired.includes(revokedItem.id));
  assert.equal(outboxState(bob).decisions[revokedItem.id]?.decision, "accepted");
});

test("maintenance physically prunes own expired offers and decisions narrowly, preserves live records and rejects expired retries", async () => {
  const { alice, bob, carol } = await setupDirect();
  const source = await seedPrivateNote(alice, "# Expiry Source\n\nBounded lifetime");
  const otherSource = await seedPrivateNote(alice, "# Other Source\n\nSecond note", { x: 520 });
  const carolSource = await seedPrivateNote(carol, "# Carol Source\n\nThird note", { x: 520 });
  await sendPrivate(alice, bob, source, "ExpiredOffer001");
  await sendPrivate(alice, bob, source, "FutureOffer0001");
  await sendPrivate(alice, bob, source, "SkewOffer000001");
  await sendPrivate(alice, bob, source, "FreshOffer00001");
  await sendPrivate(alice, carol, otherSource, "CarolExpired001");
  await sendPrivate(alice, bob, otherSource, "DeclineLive0001");
  await sendPrivate(carol, bob, carolSource, "DeclineGone0001");
  const aliceOutbox = outboxPage(alice);
  const carolOutbox = outboxPage(carol);
  const bobOutbox = outboxPage(bob);
  const now = Date.now();
  const old = now - TRANSFER_TTL_MS - 60_000;
  await setOfferTime(aliceOutbox, "ExpiredOffer001", old);
  await setOfferTime(aliceOutbox, "FutureOffer0001", now + 365 * 24 * 60 * 60 * 1000);
  await setOfferTime(aliceOutbox, "SkewOffer000001", now + 60_000);
  await setOfferTime(aliceOutbox, "CarolExpired001", old);
  // A foreign-owned record and an unrelated flag in Alice's outbox are not Alice's to delete.
  const foreignSource = structuredClone(outboxState(alice).offers.ExpiredOffer001);
  await aliceOutbox.update({
    [`flags.${MODULE_ID}.${FLAG}.offers.ForeignRecord01`]: {
      ...foreignSource,
      id: "ForeignRecord01",
      senderId: carol.id,
      transfer: { ...foreignSource.transfer, fromUserId: carol.id }
    },
    [`flags.${MODULE_ID}.foreignKept`]: "keep-me"
  });

  // Bob declines the live and gone offers so their decisions can be aged independently.
  game.user = bob;
  const declineLive = privateStore.directInbox().find(item =>
    item.operationId === "DeclineLive0001");
  const declineGone = privateStore.directInbox().find(item =>
    item.operationId === "DeclineGone0001");
  assert.ok(declineLive && declineGone);
  await socket.requestEditReply({
    type: "declinePrivateTransfer", transferId: declineLive.id,
    fingerprint: declineLive.fingerprint
  });
  await socket.requestEditReply({
    type: "declinePrivateTransfer", transferId: declineGone.id,
    fingerprint: declineGone.fingerprint
  });
  await bobOutbox.update({
    [`flags.${MODULE_ID}.${FLAG}.decisions.${declineLive.id}.at`]: old,
    [`flags.${MODULE_ID}.${FLAG}.decisions.${declineGone.id}.at`]: old
  });
  // The declined "gone" offer is expired on its sender side; the live one stays unexpired.
  await setOfferTime(carolOutbox, "DeclineGone0001", old);
  // A far-future decision timestamp must not make a decision immortal.
  await bobOutbox.update({
    [`flags.${MODULE_ID}.${FLAG}.decisions.${directOfferHandle("FakeSender000001", "GhostOffer00001")}`]: {
      version: 1, senderId: "FakeSender000001", offerId: "GhostOffer00001",
      fingerprint: "b".repeat(64), decision: "declined",
      at: now + 365 * 24 * 60 * 60 * 1000
    }
  });

  // Retrying an already-expired offer that is still stored must not report success.
  game.user = alice;
  const expiredRetry = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [source],
    operationId: "ExpiredOffer001"
  });
  assert.equal(expiredRetry.type, "privateTransferRejected");
  assert.equal(expiredRetry.reason, "stale");
  assert.ok(outboxState(alice).offers.ExpiredOffer001);

  const pruned = await privateStore.maintainDirectTransfers();
  assert.equal(pruned.prunedOffers, 3);
  const offers = outboxState(alice).offers;
  assert.equal(offers.ExpiredOffer001, undefined);
  assert.equal(offers.FutureOffer0001, undefined);
  assert.equal(offers.CarolExpired001, undefined);
  assert.ok(offers.SkewOffer000001, "small future clock skew stays valid");
  assert.ok(offers.FreshOffer00001);
  assert.ok(offers.DeclineLive0001);
  assert.ok(offers.ForeignRecord01, "another sender's record is never deleted");
  assert.equal(aliceOutbox.flags[MODULE_ID].foreignKept, "keep-me");
  assert.equal(aliceOutbox.flags[MODULE_ID].privateOutbox.ready, true);

  game.user = carol;
  const carolPruned = await privateStore.maintainDirectTransfers();
  assert.equal(carolPruned.prunedOffers, 1);
  assert.equal(outboxState(carol).offers.DeclineGone0001, undefined);

  game.user = bob;
  const bobPruned = await privateStore.maintainDirectTransfers();
  assert.equal(bobPruned.prunedDecisions, 2);
  const decisions = outboxState(bob).decisions;
  assert.ok(decisions[declineLive.id], "a decision for a live offer is retained for retries");
  assert.equal(decisions[declineGone.id], undefined);
  assert.equal(decisions[directOfferHandle("FakeSender000001", "GhostOffer00001")], undefined);
  assert.equal(decisions[declineLive.id]?.decision, "declined");
  assert.equal(bobOutbox.flags[MODULE_ID].privateOutbox.ready, true);

  // Repeated maintenance is a safe no-op.
  const noOp = trackWrites({
    pages: new Map([[aliceOutbox.id, aliceOutbox], [bobOutbox.id, bobOutbox],
      [carolOutbox.id, carolOutbox]])
  });
  try {
    await privateStore.maintainDirectTransfers();
    game.user = alice;
    await privateStore.maintainDirectTransfers();
  } finally { noOp.restore(); }
  assert.equal(noOp.count, 0);
});

test("maintenance verifies interrupted cleanup and never reports success when deletion did not land", async () => {
  const { alice, bob } = await setupDirect();
  const source = await seedPrivateNote(alice, "# Cleanup\n\nInterrupted prune");
  await sendPrivate(alice, bob, source, "PruneApply0001");
  await sendPrivate(alice, bob, source, "PruneFailed001");
  const aliceOutbox = outboxPage(alice);
  const old = Date.now() - TRANSFER_TTL_MS - 60_000;
  await setOfferTime(aliceOutbox, "PruneApply0001", old);

  game.user = alice;
  const restoreLostAck = wrapMethod(aliceOutbox, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes("PruneApply0001"))) {
      await original(changes, options);
      throw new Error("prune acknowledgement lost");
    }
    return original(changes, options);
  });
  let appliedResult;
  try { appliedResult = await privateStore.maintainDirectTransfers(); } finally { restoreLostAck(); }
  assert.equal(appliedResult.prunedOffers, 1);
  assert.equal(outboxState(alice).offers.PruneApply0001, undefined);
  assert.ok(outboxState(alice).offers.PruneFailed001,
    "unexpired records stay when only one deletion was attempted");

  await setOfferTime(aliceOutbox, "PruneFailed001", old);
  const restoreNoApply = wrapMethod(aliceOutbox, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes("PruneFailed001"))) return aliceOutbox;
    return original(changes, options);
  });
  try {
    await assert.rejects(() => privateStore.maintainDirectTransfers(), /prune/i);
  } finally { restoreNoApply(); }
  assert.ok(outboxState(alice).offers.PruneFailed001);
  assert.equal((await privateStore.maintainDirectTransfers()).prunedOffers, 1);
  assert.equal(outboxState(alice).offers.PruneFailed001, undefined);
});

test("persistence-boundary cap race keeps concurrent sends at the last slot within the limit", async () => {
  const { alice, bob } = await setupDirect();
  const source = await seedPrivateNote(alice, "# Boundary Cap\n\nOne offer slot");
  for (let index = 0; index < MAX_PENDING_PER_SENDER - 1; index++) {
    await sendPrivate(alice, bob, source, `BoundaryCap000${index}`);
  }
  game.user = alice;
  const replies = await Promise.all([
    socket.requestEditReply({
      type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [source],
      operationId: "BoundaryCapLast1"
    }),
    socket.requestEditReply({
      type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [source],
      operationId: "BoundaryCapLast2"
    })
  ]);
  assert.equal(replies.filter(reply => reply.type === "privateTransferApplied").length, 1);
  const rejected = replies.find(reply => reply.type === "privateTransferRejected");
  assert.equal(rejected.reason, "senderInboxFull");
  assert.equal(Object.keys(outboxState(alice).offers).length, MAX_PENDING_PER_SENDER);
  assert.equal(MAX_PENDING_TRANSFERS > MAX_PENDING_PER_SENDER, true);
});

test("recipient cap boundary counts every sender's fresh pending offers", async () => {
  const { alice, bob, carol, extras } = await setupDirect(["Delta", "Echo", "Foxtrot"]);
  const [delta, echo, foxtrot] = extras;
  const senders = [
    [alice, 4], [carol, 4], [delta, 4], [echo, 4], [foxtrot, 3]
  ];
  for (const [sender, count] of senders) {
    const source = sender === alice
      ? await seedPrivateNote(alice, "# Total Cap Alice\n\nAlice slot")
      : await seedPrivateNote(sender, `# Total Cap ${sender.name}\n\nSlot`);
    for (let index = 0; index < count; index++) {
      await sendPrivate(sender, bob, source, `TotalCap${sender.name}${index}`.slice(0, 64));
    }
  }
  const totalBefore = senders.reduce((sum, [, count]) => sum + count, 0);
  assert.equal(totalBefore, MAX_PENDING_TRANSFERS - 1);
  const aliceSource = await seedPrivateNote(alice, "# Total Cap Last Alice\n\nLast slot", {
    x: 620
  });
  const carolSource = await seedPrivateNote(carol, "# Total Cap Last Carol\n\nLast slot", {
    x: 620
  });
  game.user = alice;
  const lastSlot = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [aliceSource],
    operationId: "TotalCapLastAlice1"
  });
  assert.equal(lastSlot.type, "privateTransferApplied");
  game.user = carol;
  const overCap = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [carolSource],
    operationId: "TotalCapLastCarol1"
  });
  assert.equal(overCap.type, "privateTransferRejected");
  assert.equal(overCap.reason, "inboxFull");
  let total = 0;
  for (const [sender] of senders) {
    game.user = sender;
    total += Object.values(outboxState(sender).offers).filter(offer =>
      offer.recipientId === bob.id).length;
  }
  assert.equal(total, MAX_PENDING_TRANSFERS);
});

test("maintenance and decision retries share the decision turn without duplicate imports", async () => {
  const { alice, bob } = await setupDirect();
  const source = await seedPrivateNote(alice, "# Decision Race\n\nOne import only");
  await sendPrivate(alice, bob, source, "MaintenanceRace1");
  game.user = bob;
  const item = privateStore.directInbox()[0];
  const restoreAckFail = wrapMethod(outboxPage(bob), "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes("decisions"))) {
      throw new Error("ack failed before race");
    }
    return original(changes, options);
  });
  try {
    await socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
    });
  } finally { restoreAckFail(); }
  const [maintained, retried] = await Promise.all([
    privateStore.maintainDirectTransfers(),
    socket.requestEditReply({
      type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
    })
  ]);
  assert.equal(retried.type, "privateTransferApplied");
  assert.equal(retried.action, "accepted");
  assert.equal(retried.alreadyAccepted, true);
  assert.ok(maintained.repaired.length <= 1);
  assert.equal(outboxState(bob).decisions[item.id]?.decision, "accepted");
  assert.equal(Object.values(privateNotes(bob)).filter(note =>
    note.body === "# Decision Race\n\nOne import only").length, 1);
  assert.deepEqual(privateStore.directInbox(), []);
});

test("same-operation races and repeated same-key mutations leave one verified offer", async () => {
  const { alice, bob, carol } = await setupDirect();
  const source = await seedPrivateNote(alice, "# Same Operation\n\nRace");
  game.user = alice;
  const raceKey = "SameOperation001";
  const replies = await Promise.all([
    socket.requestEditReply({
      type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [source], operationId: raceKey
    }),
    socket.requestEditReply({
      type: "sendPrivateTransfer", toUserId: carol.id, noteIds: [source],
      operationId: raceKey
    })
  ]);
  assert.equal(replies.filter(reply => reply.type === "privateTransferApplied").length, 1);
  assert.equal(replies.filter(reply => reply.type === "privateTransferRejected").length, 1);
  const winner = replies.find(reply => reply.type === "privateTransferApplied");
  assert.equal(outboxState(alice).offers[raceKey].recipientId, winner.toUserId);
  assert.equal(Object.keys(outboxState(alice).offers).filter(id => id === raceKey).length, 1);

  const first = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: winner.toUserId, noteIds: [source],
    operationId: "RepeatSameKey001"
  });
  assert.equal(first.type, "privateTransferApplied");
  const updates = trackWrites({ pages: new Map([[outboxPage(alice).id, outboxPage(alice)]]) });
  let retried;
  try {
    retried = await socket.requestEditReply({
      type: "sendPrivateTransfer", toUserId: winner.toUserId, noteIds: [source],
      operationId: "RepeatSameKey001"
    });
  } finally { updates.restore(); }
  assert.equal(retried.type, "privateTransferApplied");
  assert.equal(updates.count, 0);
});

test("replay after deletion cannot reopen a previously decided offer as new", async () => {
  const { alice, bob } = await setupDirect();
  const source = await seedPrivateNote(alice, "# Decided Replay\n\nOne decision");
  await sendPrivate(alice, bob, source, "DecidedReplay01");
  game.user = bob;
  const item = privateStore.directInbox()[0];
  const declined = await socket.requestEditReply({
    type: "declinePrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
  });
  assert.equal(declined.action, "declined");
  assert.equal(outboxState(bob).decisions[item.id]?.decision, "declined");

  game.user = alice;
  const aliceOutbox = outboxPage(alice);
  await aliceOutbox.update({
    [`flags.${MODULE_ID}.${FLAG}.offers.-=DecidedReplay01`]: null
  });
  assert.equal(outboxState(alice).offers.DecidedReplay01, undefined);
  const replay = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: bob.id, noteIds: [source],
    operationId: "DecidedReplay01"
  });
  assert.equal(replay.type, "privateTransferRejected");
  assert.equal(replay.reason, "stale");
  assert.equal(outboxState(alice).offers.DecidedReplay01, undefined);
  game.user = bob;
  assert.deepEqual(privateStore.directInbox(), [],
    "the previously decided offer is not reopened");
});

test("maintenance uses fresh snapshots rather than stale cached outbox records", async () => {
  const { alice, bob, containers } = await setupDirect();
  const source = await seedPrivateNote(alice, "# Fresh Maintenance\n\nSnapshot source");
  await sendPrivate(alice, bob, source, "FreshMaint0001");
  const aliceOutbox = outboxPage(alice);
  const old = Date.now() - TRANSFER_TTL_MS - 60_000;
  const restoreDatabase = useDetachedDatabase(containers, (id, live, snapshot) => {
    if (id === aliceOutbox.id && snapshot.flags[MODULE_ID]?.[FLAG]?.offers?.FreshMaint0001) {
      // Cached page still says the offer is fresh; the fresh database snapshot is expired.
      const fresh = { ...snapshot, flags: structuredClone(snapshot.flags) };
      fresh.flags[MODULE_ID][FLAG].offers.FreshMaint0001.createdAt = old;
      fresh.flags[MODULE_ID][FLAG].offers.FreshMaint0001.transfer.createdAt = old;
      return [fresh];
    }
    return [snapshot];
  });
  try {
    game.user = alice;
    const result = await privateStore.maintainDirectTransfers();
    assert.equal(result.prunedOffers, 1);
    assert.equal(outboxState(alice).offers.FreshMaint0001, undefined);
  } finally {
    restoreDatabase();
  }
});

test("expiry pruning cheaply skips still-fresh records and still validates expired candidates", async () => {
  const actorId = "ActorProxy000001";
  const now = Date.now();
  let touched = 0;
  const fresh = {
    version: 1, id: "FreshProxy000001", senderId: actorId, recipientId: "RecipProxy000001",
    sourceKind: "private", sourcePageId: "SourcePage000001", sourceIds: ["note"],
    createdAt: now,
    get transfer() {
      touched += 1;
      throw new Error("fresh offer expiry check must not fully validate the payload");
    }
  };
  assert.deepEqual(expiredOwnOfferIds({
    actorId,
    offers: { FreshProxy000001: fresh },
    now,
    sharedId: null,
    workspacePageId: "SourcePage000001"
  }), []);
  assert.equal(touched, 0);

  const old = now - TRANSFER_TTL_MS - 60_000;
  const expiredMalformed = {
    version: 1, id: "ExpiredBad000001", senderId: actorId, recipientId: "RecipProxy000001",
    sourceKind: "private", sourcePageId: "SourcePage000001", sourceIds: ["note"],
    createdAt: old,
    get transfer() {
      touched += 1;
      return {};
    }
  };
  assert.deepEqual(expiredOwnOfferIds({
    actorId,
    offers: { ExpiredBad000001: expiredMalformed },
    now,
    sharedId: null,
    workspacePageId: "SourcePage000001"
  }), []);
  assert.equal(touched, 1, "expired candidates still undergo full validation");
});
