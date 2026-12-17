import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hooks, JournalEntryPage, installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { getLayout } from "../scripts/layouts/registry.mjs";
import { originFromBox } from "../scripts/sizing/geometry.mjs";
import { tiltForSkin } from "../scripts/skins/registry.mjs";

const MODULE_ID = "fvtt-journalinator";
const NOTE_TYPE = `${MODULE_ID}.note`;

const gm = makeUser("GMuser0000000001", { isGM: true, name: "GM" });
const player = makeUser("Player0000000001", { name: "Player One" });
const player2 = makeUser("Player0000000002", { name: "Player Two" });
const env = installFoundry({ user: gm, users: [gm, player, player2] });
const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
const socket = await import("../scripts/socket.mjs");
const edit = await import("../scripts/edit-session.mjs");

socket.registerSocket();
edit.startEditResync();

const layoutPage = containers.shared.pages.get(containers.ids.layoutPage);
const skin = () => ({
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
});

function initialOrigin(x, y, layout, rotation) {
  const definition = getLayout(layout);
  return originFromBox({
    x, y, w: definition.widths[0], h: definition.minHeight ?? 120
  }, rotation);
}

function setUser(user) {
  game.user = user;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(check, timeoutMs = 1000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) return false;
    await sleep(5);
  }
  return true;
}

/** Failure paths intentionally log; keep the test output readable. */
async function quietErrors(fn) {
  const original = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = original;
  }
}

function notes() {
  return containers.shared.pages.filter(page => page.type === NOTE_TYPE);
}

test("malformed socket payloads are ignored instead of aborting the listener", () => {
  setUser(gm);
  assert.doesNotThrow(() => env.deliver(null, player.id));
  assert.doesNotThrow(() => env.deliver({}, player.id));
  assert.doesNotThrow(() => env.deliver({ type: 42 }, player.id));
});

async function gmRequest(message, options = { timeoutMs: 2000 }) {
  setUser(gm);
  return socket.requestEditReply(message, options);
}

async function playerRequest(user, message, { timeoutMs = 2000 } = {}) {
  setUser(user);
  const start = env.socketLog.length;
  const promise = socket.requestEditReply(message, { timeoutMs });
  const sent = env.socketLog.slice(start).map(entry => entry.message)
    .find(item => item.type === message.type);
  assert.ok(sent, `expected ${message.type} to be emitted`);

  setUser(gm);
  const replyStart = env.socketLog.length;
  env.deliver(sent, user.id);
  await waitFor(() => env.socketLog.slice(replyStart)
    .some(entry => entry.message.forUserId === user.id));

  const replies = env.socketLog.slice(replyStart).map(entry => entry.message)
    .filter(item => item.forUserId === user.id);
  setUser(user);
  for (const reply of replies) env.deliver(reply, gm.id);
  const result = await promise;
  return { result, replies, sent };
}

async function createNote(fields = {}) {
  return gmRequest({
    type: "createNote",
    body: "",
    layout: "plain",
    skin: skin(),
    x: 10,
    y: 20,
    ...fields
  });
}

/** A page shaped like the unsupported pre-v2 storage the clean-break guard must reject. */
async function createLegacyNote() {
  return JournalEntryPage.create({
    name: "legacy-note",
    type: NOTE_TYPE,
    system: { schemaVersion: 1, body: "legacy body", revision: 0 }
  }, { parent: containers.shared });
}

async function beginAsGM(noteId, session = "gm-tab") {
  return { result: await gmRequest({ type: "beginNoteEdit", noteId, clientSessionId: session }) };
}

test("createNote writes a v2 page, stable name, duplicate bodies and a sized card", async () => {
  const first = await createNote({ body: "# Same", x: 40, y: 50, requestEdit: true });
  const second = await createNote({ body: "# Same", x: 0, y: 0 });
  assert.equal(first.type, "noteCreated");
  assert.equal(second.type, "noteCreated");
  assert.notEqual(first.noteId, second.noteId);

  const page = containers.shared.pages.get(first.noteId);
  assert.equal(page.name, `jn-note-${first.noteId}`);
  assert.notEqual(second.noteId, first.noteId);
  assert.equal(page.system.schemaVersion, 2);
  assert.equal(page.system.body, "# Same");
  assert.equal(page.system.revision, 0);
  assert.equal(page.system.authorId, gm.id);
  assert.deepEqual(page.system.links, []);
  assert.equal(page.system.lastSave, null);
  assert.deepEqual(page.system.attachment, {
    mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
  });

  const card = layoutPage.system.cards[first.noteId];
  assert.deepEqual(card.sizing, { mode: "auto", width: null, minHeight: null });
  assert.deepEqual(card.autoSizeOrigin, initialOrigin(40, 50, page.system.layout, card.rotation));
  assert.equal(card.rotation, tiltForSkin(page.system.skin));
  assert.deepEqual(card.ports, ["right"]);
  assert.deepEqual(card.anchors.main, { kind: "main", x: 0.5, y: 0, createdBy: gm.id });

  assert.ok(first.lease);
  assert.equal(first.lease.userId, gm.id);
  assert.ok(first.expiresAt > Date.now());
  assert.equal(edit.leaseFor(first.noteId).leaseToken, first.lease.leaseToken);

  // A creator can render the note from the reply alone, before any document sync.
  assert.equal(first.authorId, gm.id);
  assert.equal(first.createdAt, page.system.createdAt);
  assert.equal(first.updatedAt, page.system.updatedAt);
  assert.deepEqual(first.attachment, page.system.attachment);
  assert.deepEqual(first.links, []);
  assert.equal(first.deleted, false);
  assert.equal(first.lastSave, null);

  const profile = await createNote({ layout: "profile", x: 100, y: 10 });
  const profileCard = layoutPage.system.cards[profile.noteId];
  assert.deepEqual(profileCard.autoSizeOrigin, initialOrigin(100, 10, "profile", profileCard.rotation));
});

test("a failed card write retains a receipt-bearing page for recovery", async () => {
  const before = notes().length;
  const original = layoutPage.update;
  layoutPage.update = async () => { throw new Error("card failure"); };
  try {
    const result = await quietErrors(() => createNote({ body: "orphan" }));
    assert.equal(result.type, "noteCreateRejected");
    assert.equal(result.reason, "invalid");
  } finally {
    layoutPage.update = original;
  }
  assert.equal(notes().length, before + 1);
  const pending = notes().find(page => page.system.body === "orphan");
  assert.ok(pending.flags?.[MODULE_ID]?.creationRequest?.id);
  assert.equal(layoutPage.system.cards[pending.id], undefined);
  await pending.delete();
});

test("begin grants one session and denies another user or another tab", async () => {
  const created = await createNote({ body: "begin" });
  const { result: granted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "player-tab-1"
  });
  assert.equal(granted.type, "noteEditGranted");
  assert.equal(granted.lease.userId, player.id);
  assert.equal(granted.revision, 0);
  assert.equal(granted.body, "begin");

  const { result: secondTab } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "player-tab-2"
  });
  assert.equal(secondTab.type, "noteEditDenied");
  assert.equal(secondTab.reason, "locked");
  assert.equal(secondTab.holder.userId, player.id);

  const { result: otherUser } = await playerRequest(player2, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "other-tab"
  });
  assert.equal(otherUser.type, "noteEditDenied");
  assert.equal(otherUser.reason, "locked");
});

test("heartbeat acknowledges a live lease and rejects an old token without rebroadcasting it", async () => {
  const created = await createNote({ body: "heartbeat" });
  const { result: granted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "beat-tab"
  });
  const { result: ack } = await playerRequest(player, {
    type: "noteEditHeartbeat", noteId: created.noteId, lease: granted.lease
  });
  assert.equal(ack.type, "noteEditHeartbeatAck");
  assert.equal(ack.leaseToken, granted.lease.leaseToken);
  assert.equal(ack.gmEpoch, edit.authorityEpoch());
  assert.ok(ack.expiresAt > Date.now());

  const oldLease = { ...granted.lease };
  await gmRequest({ type: "forceUnlockNote", noteId: created.noteId });
  setUser(gm);
  const logStart = env.socketLog.length;
  env.deliver({
    type: "noteEditHeartbeat", requestId: "old-beat", noteId: created.noteId, lease: oldLease
  }, player.id);
  await waitFor(() => env.socketLog.slice(logStart)
    .some(entry => entry.message.type === "noteEditHeartbeatRejected"));
  const replies = env.socketLog.slice(logStart);
  const rejected = replies.find(entry => entry.message.type === "noteEditHeartbeatRejected");
  assert.equal(rejected.message.leaseToken, oldLease.leaseToken);
  assert.deepEqual(rejected.options.recipients, [player.id]);
  assert.equal(replies.some(entry => entry.message.type === "noteEditRevoked"), false);
});

test("preview relays once per increasing sequence and never writes the note", async () => {
  const created = await createNote({ body: "preview" });
  const granted = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "preview-tab"
  });
  const lease = granted.result.lease;
  const page = containers.shared.pages.get(created.noteId);
  const revision = page.system.revision;

  setUser(gm);
  let mark = env.socketLog.length;
  env.deliver({
    type: "previewNoteBody", noteId: created.noteId, lease, sequence: 1, body: "live text"
  }, player.id);
  await waitFor(() => env.socketLog.slice(mark)
    .some(entry => entry.message.type === "notePreview"));
  const preview = env.socketLog.slice(mark).map(entry => entry.message)
    .find(item => item.type === "notePreview");
  assert.equal(preview.body, "live text");
  assert.equal(preview.sequence, 1);
  assert.equal(preview.userId, player.id);
  assert.equal(preview.leaseToken, lease.leaseToken);
  const options = env.socketLog.slice(mark)
    .find(entry => entry.message.type === "notePreview").options;
  assert.equal(options.recipients.includes(player.id), false);
  assert.equal(options.recipients.includes(gm.id), true);
  assert.equal(edit.getAuthorityPreview(created.noteId).body, "live text");

  mark = env.socketLog.length;
  env.deliver({
    type: "previewNoteBody", noteId: created.noteId, lease, sequence: 1, body: "stale"
  }, player.id);
  await sleep(20);
  assert.equal(env.socketLog.slice(mark).some(entry => entry.message.type === "notePreview"), false);

  mark = env.socketLog.length;
  env.deliver({
    type: "previewNoteBody", noteId: created.noteId, lease, sequence: 0, body: "older"
  }, player.id);
  await sleep(20);
  assert.equal(env.socketLog.slice(mark).some(entry => entry.message.type === "notePreview"), false);

  assert.equal(page.system.revision, revision);
  assert.equal(page.system.body, "preview");
  assert.equal(edit.getAuthorityPreview(created.noteId).sequence, 1);
});

test("body save acknowledges, no-ops, retries, rejects stale and oversize bodies", async () => {
  const created = await createNote({ body: "start" });
  const { result: granted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "save-tab"
  });
  const lease = granted.lease;
  const page = containers.shared.pages.get(created.noteId);

  let saves = 0;
  const savedHook = Hooks.on("journalinatorNoteSaved", () => { saves++; });
  const body = "edited body";
  const first = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease, sequence: 1,
    baseRevision: 0, body
  });
  assert.equal(first.result.type, "noteSaveAck");
  assert.equal(first.result.revision, 1);
  assert.equal(first.result.sequence, 1);
  assert.equal(first.result.bodyHash, socket.noteBodyHash(body));
  assert.equal(first.result.receipt.requestId, first.sent.requestId);
  assert.equal(page.system.body, body);
  assert.equal(page.system.revision, 1);
  assert.equal(page.system.lastSave.requestId, first.sent.requestId);
  assert.equal(saves, 1);

  const retry = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease, sequence: 1,
    baseRevision: 0, body, requestId: first.sent.requestId
  });
  assert.equal(retry.result.type, "noteSaveAck");
  assert.equal(retry.result.revision, 1);
  assert.equal(saves, 1);

  const noOp = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease, sequence: 2,
    baseRevision: 1, body
  });
  assert.equal(noOp.result.type, "noteSaveAck");
  assert.equal(noOp.result.revision, 1);
  assert.equal(page.system.lastSave.requestId, first.sent.requestId);
  assert.equal(saves, 1);

  const stale = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease, sequence: 3,
    baseRevision: 0, body: "stale write"
  });
  assert.equal(stale.result.type, "noteSaveRejected");
  assert.equal(stale.result.reason, "staleRevision");
  assert.equal(stale.result.revision, 1);
  assert.equal(page.system.body, body);

  const oversize = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease, sequence: 3,
    baseRevision: 1, body: "x".repeat(200001)
  });
  assert.equal(oversize.result.type, "noteSaveRejected");
  assert.equal(oversize.result.reason, "tooLarge");
  assert.equal(page.system.revision, 1);
  Hooks.off("journalinatorNoteSaved", savedHook);
});

test("a re-begun session receives lastSave and the server rejects a lower sequence", async () => {
  const created = await createNote({ body: "start" });
  const { result: granted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "seq-tab"
  });
  assert.equal(granted.type, "noteEditGranted");

  const first = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: granted.lease,
    sequence: 1, baseRevision: 0, body: "one"
  });
  assert.equal(first.result.type, "noteSaveAck");

  const second = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: granted.lease,
    sequence: 2, baseRevision: 1, body: "two"
  });
  assert.equal(second.result.type, "noteSaveAck");

  const ended = await playerRequest(player, {
    type: "endNoteEdit", noteId: created.noteId, lease: granted.lease,
    sequence: 3, baseRevision: 2
  });
  assert.equal(ended.result.type, "noteEditEnded");

  const { result: again } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "seq-tab"
  });
  assert.equal(again.type, "noteEditGranted");
  assert.equal(again.lastSave.sequence, 2, "the grant carries the persisted receipt");

  const lower = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: again.lease,
    sequence: 1, baseRevision: 2, body: "again"
  });
  assert.equal(lower.result.type, "noteSaveRejected");
  assert.equal(lower.result.reason, "sequenceOutOfOrder");

  const higher = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: again.lease,
    sequence: 3, baseRevision: 2, body: "again"
  });
  assert.equal(higher.result.type, "noteSaveAck");
  await playerRequest(player, {
    type: "endNoteEdit", noteId: created.noteId, lease: again.lease,
    sequence: 4, baseRevision: 3
  });
});

test("an old token is rejected after force, expiry or an authority epoch change", async () => {
  const created = await createNote({ body: "tokens" });
  const { result: granted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "token-tab"
  });
  const oldLease = granted.lease;

  const forced = await gmRequest({ type: "forceUnlockNote", noteId: created.noteId });
  assert.equal(forced.type, "noteEditForced");
  assert.equal(forced.previousLease.userId, player.id);

  const afterForce = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: oldLease, sequence: 1,
    baseRevision: 0, body: "after force"
  });
  assert.equal(afterForce.result.type, "noteSaveRejected");
  assert.equal(afterForce.result.reason, "leaseLost");

  const { result: expiredGrant } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "token-tab"
  });
  edit.expireLeases(Date.now() + edit.LEASE_MS + 1);
  const afterExpiry = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: expiredGrant.lease, sequence: 1,
    baseRevision: 0, body: "after expiry"
  });
  assert.equal(afterExpiry.result.type, "noteSaveRejected");
  assert.equal(afterExpiry.result.reason, "leaseLost");

  const { result: regranted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "token-tab"
  });
  edit.initializeAuthority();
  const afterFailover = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: regranted.lease, sequence: 1,
    baseRevision: 0, body: "after failover"
  });
  assert.equal(afterFailover.result.type, "noteSaveRejected");
  assert.equal(afterFailover.result.reason, "leaseLost");
});

test("end flushes the body, releases after the save, and revokes before replying", async () => {
  const created = await createNote({ body: "end start" });
  const { result: granted } = await beginAsGM(created.noteId, "end-tab");
  const page = containers.shared.pages.get(created.noteId);

  setUser(gm);
  const mark = env.socketLog.length;
  const ended = await gmRequest({
    type: "endNoteEdit", noteId: created.noteId, lease: granted.lease,
    sequence: 1, baseRevision: 0, body: "end body"
  });
  assert.equal(ended.type, "noteEditEnded");
  assert.equal(ended.saved, true);
  assert.equal(ended.released, true);
  assert.equal(ended.revision, 1);
  assert.equal(page.system.body, "end body");
  assert.equal(edit.leaseFor(created.noteId), null);

  const logged = env.socketLog.slice(mark).map(entry => entry.message);
  const revokedAt = logged.findIndex(item => item.type === "noteEditRevoked"
    && item.reason === "ended");
  const leaseAt = logged.findIndex(item => item.type === "noteEditLeaseChanged"
    && item.lease === null);
  assert.ok(revokedAt >= 0);
  assert.ok(leaseAt > revokedAt);
  assert.equal(logged.some(item => item.type === "noteSaveAck"), false,
    "the end reply is the only acknowledgement");
});

test("a failed end flush releases the current lease but keeps the failure visible", async () => {
  const created = await createNote({ body: "release" });
  const { result: granted } = await beginAsGM(created.noteId, "release-tab");
  const page = containers.shared.pages.get(created.noteId);
  const original = page.update;
  page.update = async () => { throw new Error("save failure"); };
  let result;
  try {
    result = await quietErrors(() => gmRequest({
      type: "endNoteEdit", noteId: created.noteId, lease: granted.lease,
      sequence: 1, baseRevision: 0, body: "never saved"
    }));
  } finally {
    page.update = original;
  }
  assert.equal(result.type, "noteSaveRejected", "the save failure stays visible");
  assert.equal(result.released, true);
  assert.equal(edit.leaseFor(created.noteId), null,
    "an authenticated close cannot leave the note locked after a failed flush");
  assert.equal(edit.isNoteLocked(created.noteId), false);
});

test("an end-with-body request requires explicit sequence and base revision", async () => {
  const created = await createNote({ body: "explicit close" });
  const { result: granted } = await beginAsGM(created.noteId, "explicit-close-tab");
  const missing = await gmRequest({
    type: "endNoteEdit", noteId: created.noteId, lease: granted.lease, body: "changed"
  });
  assert.equal(missing.type, "noteSaveRejected");
  assert.equal(missing.reason, "invalid");
  assert.equal(missing.released, true);
  assert.equal(edit.leaseFor(created.noteId), null, "the current authenticated close releases the lease");
});

test("a stale close cannot release the current editor's lease", async () => {
  const created = await createNote({ body: "stale close" });
  const { result: current } = await beginAsGM(created.noteId, "current-close-tab");
  const staleLease = { ...current.lease, leaseToken: "old-close-token" };
  const result = await gmRequest({
    type: "endNoteEdit", noteId: created.noteId, lease: staleLease,
    sequence: 0, baseRevision: 0, body: "stale body"
  });
  assert.equal(result.type, "noteEditEnded");
  assert.equal(result.released, false);
  assert.equal(edit.leaseFor(created.noteId)?.leaseToken, current.lease.leaseToken);
  await gmRequest({ type: "endNoteEdit", noteId: created.noteId, lease: current.lease });
});

test("appearance saves without touching the body revision and rejects an invalid skin", async () => {
  const created = await createNote({ body: "appearance" });
  const { result: granted } = await beginAsGM(created.noteId, "appearance-tab");
  const page = containers.shared.pages.get(created.noteId);
  const revision = page.system.revision;
  const nextSkin = {
    paper: "parchment", font: "serif", torn: true,
    backgroundImage: "assets/stylized/cork.svg", tiltSeed: 12
  };
  const ack = await gmRequest({
    type: "saveNoteAppearance", noteId: created.noteId, lease: granted.lease,
    layout: "profile", skin: nextSkin
  });
  assert.equal(ack.type, "noteAppearanceAck");
  assert.equal(page.system.layout, "profile");
  assert.equal(page.system.skin.paper, "parchment");
  assert.equal(page.system.skin.font, "serif");
  assert.equal(page.system.revision, revision);
  assert.equal(page.system.body, "appearance");

  const bad = await gmRequest({
    type: "saveNoteAppearance", noteId: created.noteId, lease: granted.lease,
    layout: "profile", skin: { ...nextSkin, paper: "neon" }
  });
  assert.equal(bad.type, "noteAppearanceRejected");
  assert.equal(bad.reason, "invalid");
  assert.equal(page.system.skin.paper, "parchment");
});

test("a body save never rewrites links and [[x]] never creates a note", async () => {
  const created = await createNote({ body: "links" });
  const page = containers.shared.pages.get(created.noteId);
  const link = {
    id: "Link000000000001",
    targetId: player.id,
    label: "", direction: "one", color: "", lineStyle: "solid",
    origin: "drawn", edited: false, createdBy: gm.id
  };
  await page.update({ "system.links": [link] });
  const before = JSON.stringify(page.system.links);
  const count = notes().length;

  const { result: granted } = await beginAsGM(created.noteId, "links-tab");
  const saved = await gmRequest({
    type: "saveNoteBody", noteId: created.noteId, lease: granted.lease, sequence: 1,
    baseRevision: 0, body: "See [[Another Note]] and [[Literal Text]]."
  });
  assert.equal(saved.type, "noteSaveAck");
  assert.equal(JSON.stringify(page.system.links), before);
  assert.equal(notes().length, count);
  assert.equal(page.system.body.includes("[[Another Note]]"), true);
});

test("a state request returns revision, lease and the live preview", async () => {
  const created = await createNote({ body: "state" });
  const { result: granted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "state-tab"
  });
  setUser(gm);
  env.deliver({
    type: "previewNoteBody", noteId: created.noteId, lease: granted.lease,
    sequence: 1, body: "state preview"
  }, player.id);
  await waitFor(() => edit.getAuthorityPreview(created.noteId)?.body === "state preview");

  const { result: state } = await playerRequest(player, {
    type: "requestNoteEditState", noteId: created.noteId
  });
  assert.equal(state.type, "noteEditState");
  assert.equal(state.gmEpoch, edit.authorityEpoch());
  const entry = state.notes.find(note => note.noteId === created.noteId);
  assert.equal(entry.revision, 0);
  assert.equal(entry.deleted, false);
  assert.equal(entry.body, "state",
    "a single-note state request carries the authoritative body with its revision");
  assert.equal(entry.layout, "plain");
  assert.equal(entry.lease.userId, player.id);
  assert.equal(entry.preview.body, "state preview");
  assert.equal(edit.hasEditor(created.noteId), true);
  assert.equal(edit.getNotePreview(created.noteId).body, "state preview");

  await playerRequest(player, {
    type: "endNoteEdit", noteId: created.noteId, lease: granted.lease
  });
});

test("edit hooks fire exactly once per accepted event", async () => {
  const events = [];
  const beganId = Hooks.on("journalinatorNoteEditBegan", payload => events.push(["began", payload]));
  const savedId = Hooks.on("journalinatorNoteSaved", payload => events.push(["saved", payload]));
  const endedId = Hooks.on("journalinatorNoteEditEnded", payload => events.push(["ended", payload]));
  const forcedId = Hooks.on("journalinatorNoteForceUnlocked", payload => events.push(["forced", payload]));

  const created = await createNote({ body: "hook start" });
  const { result: granted } = await beginAsGM(created.noteId, "hook-tab");
  assert.equal(events.filter(event => event[0] === "began").length, 1,
    "a plain create does not begin an edit; the grant fires once");

  const ack = await gmRequest({
    type: "saveNoteBody", noteId: created.noteId, lease: granted.lease,
    sequence: 1, baseRevision: 0, body: "hook body"
  });
  assert.equal(ack.type, "noteSaveAck");
  assert.equal(events.filter(event => event[0] === "saved").length, 1);

  const retry = await gmRequest({
    type: "saveNoteBody", noteId: created.noteId, lease: granted.lease,
    sequence: 1, baseRevision: 0, body: "hook body", requestId: ack.requestId
  });
  assert.equal(retry.type, "noteSaveAck");
  assert.equal(events.filter(event => event[0] === "saved").length, 1);

  await gmRequest({ type: "endNoteEdit", noteId: created.noteId, lease: granted.lease });
  assert.equal(events.filter(event => event[0] === "ended").length, 1);

  const second = await createNote({ body: "force me", requestEdit: true });
  await gmRequest({ type: "forceUnlockNote", noteId: second.noteId });
  assert.equal(events.filter(event => event[0] === "forced").length, 1);

  Hooks.off("journalinatorNoteEditBegan", beganId);
  Hooks.off("journalinatorNoteSaved", savedId);
  Hooks.off("journalinatorNoteEditEnded", endedId);
  Hooks.off("journalinatorNoteForceUnlocked", forcedId);
});

test("a stale heartbeat does not clear a newer lease held by another session", async () => {
  const created = await createNote({ body: "stale heartbeat" });
  const noteId = created.noteId;

  const { result: first } = await playerRequest(player, {
    type: "beginNoteEdit", noteId, clientSessionId: "stale-tab-a"
  });
  assert.equal(first.type, "noteEditGranted");
  const oldLease = first.lease;

  await gmRequest({ type: "forceUnlockNote", noteId });

  const { result: second } = await playerRequest(player2, {
    type: "beginNoteEdit", noteId, clientSessionId: "fresh-tab-b"
  });
  assert.equal(second.type, "noteEditGranted");
  assert.equal(edit.leaseFor(noteId).clientSessionId, "fresh-tab-b");
  assert.equal(edit.getNoteEditor(noteId).clientSessionId, "fresh-tab-b");

  setUser(gm);
  const mark = env.socketLog.length;
  env.deliver({
    type: "noteEditHeartbeat", requestId: "stale-beat", noteId, lease: oldLease
  }, player.id);
  await sleep(20);

  // Authority and the GM's own mirror still hold B; the stale A heartbeat changed nothing.
  const snapshot = edit.authoritySnapshot(noteId);
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].lease.clientSessionId, "fresh-tab-b");
  assert.equal(edit.getNoteEditor(noteId).clientSessionId, "fresh-tab-b");
  const messages = env.socketLog.slice(mark).map(entry => entry.message);
  assert.equal(messages.some(item => item.type === "noteEditRevoked"), false);
  assert.equal(messages.some(item => item.type === "noteEditLeaseChanged" && item.lease === null), false);
});

test("incompatible legacy data makes every shared note write read-only", async () => {
  const current = await createNote({ body: "current world" });
  assert.equal(current.type, "noteCreated");
  const noteId = current.noteId;
  const legacy = await createLegacyNote();
  const legacyBefore = JSON.stringify(legacy.system);
  const countBefore = notes().length;

  const blockedCreate = await createNote({ body: "blocked create" });
  assert.equal(blockedCreate.type, "noteCreateRejected");
  assert.equal(blockedCreate.reason, "incompatible");

  const { result: blockedBegin } = await playerRequest(player, {
    type: "beginNoteEdit", noteId, clientSessionId: "legacy-tab"
  });
  assert.equal(blockedBegin.type, "noteEditDenied");
  assert.equal(blockedBegin.reason, "incompatible");

  const { result: blockedSave } = await playerRequest(player2, {
    type: "saveNoteBody", noteId, lease: null, sequence: 1, baseRevision: 0, body: "blocked"
  });
  assert.equal(blockedSave.type, "noteSaveRejected");
  assert.equal(blockedSave.reason, "incompatible");

  const blockedAppearance = await gmRequest({
    type: "saveNoteAppearance", noteId, lease: null, layout: "plain", skin: skin()
  });
  assert.equal(blockedAppearance.type, "noteAppearanceRejected");
  assert.equal(blockedAppearance.reason, "incompatible");

  setUser(gm);
  const mark = env.socketLog.length;
  env.deliver({
    type: "pasteNote", body: "blocked paste", layout: "plain", skin: skin(), x: 0, y: 0
  }, player.id);
  await waitFor(() => env.socketLog.slice(mark)
    .some(entry => entry.message.type === "writeRejected"));
  assert.equal(notes().length, countBefore, "paste must not create a page");
  assert.equal(JSON.stringify(legacy.system), legacyBefore, "legacy data stays byte-identical");

  await legacy.delete();
  const after = await createNote({ body: "after legacy" });
  assert.equal(after.type, "noteCreated");
  const granted = await gmRequest({
    type: "beginNoteEdit", noteId: after.noteId, clientSessionId: "post-legacy-tab"
  });
  assert.equal(granted.type, "noteEditGranted");
  const saved = await gmRequest({
    type: "saveNoteBody", noteId: after.noteId, lease: granted.lease,
    sequence: 1, baseRevision: 0, body: "current world works"
  });
  assert.equal(saved.type, "noteSaveAck");
});

test("noteCreated carries enough state for a non-GM creator to render at once", async () => {
  const { result } = await playerRequest(player, {
    type: "createNote", body: "player note", layout: "plain", skin: skin(), x: 5, y: 6
  });
  assert.equal(result.type, "noteCreated");
  const page = containers.shared.pages.get(result.noteId);
  assert.equal(result.authorId, player.id);
  assert.equal(result.createdAt, page.system.createdAt);
  assert.equal(result.updatedAt, page.system.updatedAt);
  assert.deepEqual(result.attachment, page.system.attachment);
  assert.deepEqual(result.links, []);
  assert.equal(result.deleted, false);
  assert.equal(result.lastSave, null);
  assert.equal("lease" in result, false);
});

test("journalinatorNoteCreated fires once per create and paste, never on a failed card", async () => {
  const events = [];
  const hookId = Hooks.on("journalinatorNoteCreated", payload => events.push(payload));

  const created = await createNote({ body: "hook create" });
  assert.equal(created.type, "noteCreated");
  const createEvents = events.filter(event => event.noteId === created.noteId);
  assert.equal(createEvents.length, 1);
  assert.equal(createEvents[0].source, "create");
  assert.equal(createEvents[0].authorId, gm.id);
  assert.equal(createEvents[0].body, "hook create");
  assert.equal(createEvents[0].previousBody, "");
  assert.equal(createEvents[0].layout, "plain");
  assert.deepEqual(createEvents[0].skin, created.skin);
  assert.equal(createEvents[0].revision, 0);
  assert.equal(createEvents[0].createdAt, created.createdAt);

  setUser(gm);
  env.deliver({
    type: "pasteNote", body: "hook paste", layout: "plain", skin: skin(), x: 0, y: 0
  }, player.id);
  assert.equal(await waitFor(() => events.some(event => event.source === "paste")), true);
  const pasteEvents = events.filter(event => event.source === "paste");
  assert.equal(pasteEvents.length, 1);
  assert.equal(pasteEvents[0].authorId, player.id);
  assert.equal(pasteEvents[0].body, "hook paste");
  assert.equal(pasteEvents[0].previousBody, "");
  assert.equal(pasteEvents[0].revision, 0);

  const before = events.length;
  const original = layoutPage.update;
  layoutPage.update = async () => { throw new Error("card failure"); };
  try {
    const failed = await quietErrors(() => createNote({ body: "hook failure" }));
    assert.equal(failed.type, "noteCreateRejected");
  } finally {
    layoutPage.update = original;
  }
  assert.equal(events.length, before);

  Hooks.off("journalinatorNoteCreated", hookId);
});

test("R2: shared create/save persist structure-aware template metadata and never add it to old notes", async () => {
  const PROFILE = "# Your cool title\n\n![](image-link-here)\n\n## Your cool annotation";
  const template = { id: "profile", slots: { title: true, image: true, annotation: true } };
  const created = await createNote({
    body: PROFILE, layout: "profile", template, requestEdit: true, clientSessionId: "tmpl-tab"
  });
  assert.equal(created.type, "noteCreated");
  assert.deepEqual(created.template, template, "noteCreated carries the seeded metadata");
  const page = containers.shared.pages.get(created.noteId);
  assert.deepEqual(page.system.template, template);

  const grant = await beginAsGM(created.noteId, "tmpl-tab");
  const broken = "# Your cool title\n\n![](image-link-here)\n\nextra\n\n## Your cool annotation";
  const saved = await gmRequest({
    type: "saveNoteBody",
    noteId: created.noteId,
    lease: grant.result.lease,
    sequence: 1,
    baseRevision: grant.result.revision,
    body: broken,
    geometry: null,
    eventIds: [],
    template
  });
  assert.equal(saved.type, "noteSaveAck");
  assert.equal(page.system.body, broken, "source text is preserved");
  assert.deepEqual(page.system.template, {
    id: "profile", slots: { title: true, image: true, annotation: false }
  }, "metadata agrees with the parsed structure after the save");

  // An existing note without metadata can never gain placeholders from a body write.
  const plain = await createNote({ body: "# Plain\n\nBody" });
  const plainGrant = await beginAsGM(plain.noteId, "plain-tab");
  const plainSaved = await gmRequest({
    type: "saveNoteBody",
    noteId: plain.noteId,
    lease: plainGrant.result.lease,
    sequence: 1,
    baseRevision: plainGrant.result.revision,
    body: PROFILE,
    geometry: null,
    eventIds: [],
    template
  });
  assert.equal(plainSaved.type, "noteSaveAck");
  const plainPage = containers.shared.pages.get(plain.noteId);
  assert.equal(plainPage.system.template, null);
  assert.equal(plainPage.system.body, PROFILE);
});

test("a lease cannot save another note's body, appearance or end its edit", async () => {
  const a = await createNote({ body: "A original" });
  const b = await createNote({ body: "B original" });
  const { result: grantA } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: a.noteId, clientSessionId: "cross-note-a"
  });
  const { result: grantB } = await playerRequest(player2, {
    type: "beginNoteEdit", noteId: b.noteId, clientSessionId: "cross-note-b"
  });
  const pageA = containers.shared.pages.get(a.noteId);
  const pageB = containers.shared.pages.get(b.noteId);
  const leaseA = grantA.lease;
  const originalB = JSON.stringify(pageB.system);
  const distinctSkin = {
    paper: "cream", font: "serif", torn: true, backgroundImage: null, tiltSeed: 4
  };
  let savedHooks = 0;
  let endedHooks = 0;
  const savedHook = Hooks.on("journalinatorNoteSaved", () => { savedHooks++; });
  const endedHook = Hooks.on("journalinatorNoteEditEnded", () => { endedHooks++; });

  const bodyAttack = await playerRequest(player, {
    type: "saveNoteBody", noteId: b.noteId, lease: leaseA,
    sequence: 1, baseRevision: 0, body: "overwritten through A's lease"
  });
  assert.equal(bodyAttack.result.type, "noteSaveRejected");
  assert.equal(bodyAttack.result.reason, "leaseLost");
  assert.equal(JSON.stringify(pageB.system), originalB, "B's whole system is untouched");
  assert.equal(edit.leaseFor(b.noteId).leaseToken, grantB.lease.leaseToken,
    "B's authority lease is untouched");

  const appearanceAttack = await playerRequest(player, {
    type: "saveNoteAppearance", noteId: b.noteId, lease: leaseA,
    layout: "profile", skin: distinctSkin
  });
  assert.equal(appearanceAttack.result.type, "noteAppearanceRejected");
  assert.equal(appearanceAttack.result.reason, "leaseLost");
  assert.equal(JSON.stringify(pageB.system), originalB, "B's layout and skin are untouched");
  assert.equal(edit.leaseFor(b.noteId).leaseToken, grantB.lease.leaseToken);

  const logStart = env.socketLog.length;
  const endAttack = await playerRequest(player, {
    type: "endNoteEdit", noteId: b.noteId, lease: leaseA
  });
  assert.equal(endAttack.result.type, "noteEditEnded");
  assert.equal(endAttack.result.noteId, b.noteId);
  assert.equal(endAttack.result.released, false);
  assert.equal(edit.leaseFor(a.noteId).leaseToken, leaseA.leaseToken,
    "the lease's own note is not released by a cross-note end");
  assert.equal(edit.leaseFor(b.noteId).leaseToken, grantB.lease.leaseToken,
    "B's lease survives a cross-note end");
  const broadcasts = env.socketLog.slice(logStart).map(entry => entry.message);
  assert.equal(broadcasts.some(message => message.noteId === b.noteId
    && message.type === "noteEditRevoked"), false,
  "a cross-note end emits no revoked broadcast for B");
  assert.equal(broadcasts.some(message => message.noteId === b.noteId
    && message.type === "noteEditLeaseChanged"), false,
  "a cross-note end does not clear B's client lock mirror");
  assert.equal(broadcasts.some(message => message.noteId === a.noteId), false,
    "a rejected cross-note end broadcasts nothing for the lease's own note either");
  assert.equal(savedHooks, 0, "no note-saved hook fired for the attacks");
  assert.equal(endedHooks, 0, "no note-edit-ended hook fired for the attack");

  // The same lease still saves and ends its own note normally.
  const ownSave = await playerRequest(player, {
    type: "saveNoteBody", noteId: a.noteId, lease: leaseA,
    sequence: 1, baseRevision: 0, body: "A edited"
  });
  assert.equal(ownSave.result.type, "noteSaveAck");
  assert.equal(pageA.system.body, "A edited");
  const ownAppearance = await playerRequest(player, {
    type: "saveNoteAppearance", noteId: a.noteId, lease: leaseA,
    layout: "profile", skin: skin()
  });
  assert.equal(ownAppearance.result.type, "noteAppearanceAck");
  const ownEnd = await playerRequest(player, {
    type: "endNoteEdit", noteId: a.noteId, lease: leaseA
  });
  assert.equal(ownEnd.result.type, "noteEditEnded");
  assert.equal(ownEnd.result.released, true);
  assert.equal(edit.leaseFor(a.noteId), null);
  await playerRequest(player2, { type: "endNoteEdit", noteId: b.noteId, lease: grantB.lease });
  Hooks.off("journalinatorNoteSaved", savedHook);
  Hooks.off("journalinatorNoteEditEnded", endedHook);
});

test("a short lease seeds from the last autosave sequence and rejects changed-body reuse", async () => {
  const created = await createNote({ body: "task list" });
  const { result: granted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "task-seq-tab"
  });
  const first = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: granted.lease,
    sequence: 1, baseRevision: 0, body: "auto one"
  });
  assert.equal(first.result.type, "noteSaveAck");
  const second = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: granted.lease,
    sequence: 2, baseRevision: 1, body: "auto two"
  });
  assert.equal(second.result.type, "noteSaveAck");
  await playerRequest(player, { type: "endNoteEdit", noteId: created.noteId, lease: granted.lease });

  const { result: regrant } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "task-seq-tab"
  });
  assert.equal(regrant.lastSave.sequence, 2);
  const toggled = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: regrant.lease,
    sequence: edit.nextSaveSequence(regrant), baseRevision: regrant.revision,
    body: "- [x] task list"
  });
  assert.equal(toggled.result.type, "noteSaveAck");
  assert.equal(toggled.result.sequence, 3);

  // Reusing the newly accepted sequence with different content is not a retry.
  const reused = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: regrant.lease,
    sequence: 3, baseRevision: toggled.result.revision, body: "different body"
  });
  assert.equal(reused.result.type, "noteSaveRejected");
  assert.equal(reused.result.reason, "sequenceOutOfOrder");
  assert.equal(containers.shared.pages.get(created.noteId).system.body, "- [x] task list");
  await playerRequest(player, { type: "endNoteEdit", noteId: created.noteId, lease: regrant.lease });
});

test("a no-op ack advances the sequence high-water mark for changed content", async () => {
  const created = await createNote({ body: "same" });
  const { result: granted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "noop-seq-tab"
  });
  const first = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: granted.lease,
    sequence: 1, baseRevision: 0, body: "changed once"
  });
  assert.equal(first.result.type, "noteSaveAck");

  const noop = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: granted.lease,
    sequence: 2, baseRevision: 1, body: "changed once"
  });
  assert.equal(noop.result.type, "noteSaveAck");
  assert.equal(noop.result.revision, 1, "a no-op does not create a revision");

  const replayNoop = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: granted.lease,
    sequence: 2, baseRevision: 1, body: "changed once",
    requestId: noop.sent.requestId
  });
  assert.equal(replayNoop.result.type, "noteSaveAck");
  assert.equal(replayNoop.result.revision, 1);

  const hijack = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: granted.lease,
    sequence: 2, baseRevision: 1, body: "overwritten at a reused sequence"
  });
  assert.equal(hijack.result.type, "noteSaveRejected");
  assert.equal(hijack.result.reason, "sequenceOutOfOrder");
  assert.equal(containers.shared.pages.get(created.noteId).system.body, "changed once");

  const next = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: granted.lease,
    sequence: 3, baseRevision: 1, body: "next body"
  });
  assert.equal(next.result.type, "noteSaveAck");
  await playerRequest(player, { type: "endNoteEdit", noteId: created.noteId, lease: granted.lease });
});

test("a no-op end flush raises the grant high-water mark for the next short-lease write", async () => {
  const created = await createNote({ body: "unchanged" });
  const { result: granted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "noop-end-tab"
  });
  const first = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: granted.lease,
    sequence: 1, baseRevision: 0, body: "unchanged"
  });
  assert.equal(first.result.type, "noteSaveAck", "the unchanged body is a no-op ack");
  assert.equal(containers.shared.pages.get(created.noteId).system.lastSave, null,
    "a no-op ack does not persist a receipt");

  const ended = await playerRequest(player, {
    type: "endNoteEdit", noteId: created.noteId, lease: granted.lease,
    sequence: 2, baseRevision: 0, body: "unchanged"
  });
  assert.equal(ended.result.type, "noteEditEnded");

  const { result: regrant } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "noop-end-tab"
  });
  assert.equal(regrant.lastSave, null);
  assert.equal(regrant.lastSequence, 2, "the authority exposes the no-op high-water mark");
  assert.equal(edit.nextSaveSequence(regrant), 3);

  const toggled = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: regrant.lease,
    sequence: edit.nextSaveSequence(regrant), baseRevision: regrant.revision,
    body: "- [x] after a no-op end"
  });
  assert.equal(toggled.result.type, "noteSaveAck");
  assert.equal(containers.shared.pages.get(created.noteId).system.body, "- [x] after a no-op end");
  await playerRequest(player, { type: "endNoteEdit", noteId: created.noteId, lease: regrant.lease });
});

test("shared empty trash removes pins, pin links, stamps and links into deleted notes", async () => {
  const target = await createNote({ body: "permanent target", x: 10, y: 10 });
  const survivor = await createNote({ body: "survivor", x: 400, y: 10 });
  const layoutPage = containers.shared.pages.get(containers.ids.layoutPage);
  await layoutPage.update({
    "system.pins.attachedPin": { noteId: target.noteId, x: 0.5, y: 0.5, isDefault: false },
    "system.pins.freePin": { noteId: "", x: 800, y: 400, isDefault: false },
    "system.pinLinks.pinEdge": {
      source: `n:${target.noteId}:main`, target: "p:freePin",
      color: "#6b5137", material: "thread", thickness: 1, slack: 1,
      pattern: "solid", ends: "none"
    },
    [`system.labels.permanentStamp`]: {
      text: "", x: 0, y: 0, size: 14, color: "#53936b", stamp: "compass",
      noteId: target.noteId, corner: "top-left"
    }
  });
  const survivorPage = containers.shared.pages.get(survivor.noteId);
  await survivorPage.update({
    "system.links": [{
      id: "SurvivorLink0001", targetId: target.noteId,
      sourceAnchorId: "main", targetAnchorId: "main", direction: "one",
      routeAnchors: [{ noteId: target.noteId, anchorId: "main" }]
    }]
  });

  setUser(gm);
  await socket.requestWrite({ type: "deleteNote", noteId: target.noteId });
  assert.ok(layoutPage.system.pins.attachedPin, "soft delete keeps the attached pin");
  assert.ok(layoutPage.system.pinLinks.pinEdge, "soft delete keeps the pin link");

  setUser(gm);
  await socket.requestWrite({ type: "emptyTrash" });
  assert.equal(containers.shared.pages.get(target.noteId), undefined);
  assert.equal(layoutPage.system.pins.attachedPin, undefined);
  assert.ok(layoutPage.system.pins.freePin, "unrelated free pins remain");
  assert.equal(layoutPage.system.pinLinks.pinEdge, undefined);
  assert.equal(layoutPage.system.labels.permanentStamp, undefined);
  assert.equal(containers.shared.pages.get(survivor.noteId).system.links.length, 0,
    "surviving links into the permanently deleted note are removed");
});

test("shared appearance apply accepts an explicit null revision as unconditional", async () => {
  const created = await createNote({ body: "appearance null" });
  const { result: granted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "null-revision-tab"
  });
  const applied = await playerRequest(player, {
    type: "applyAppearance",
    target: { kind: "note", board: "shared", noteId: created.noteId },
    expectedRevision: null,
    lease: granted.lease,
    patch: { set: { note: { rendererId: "journalinator:plain" } }, unset: [] }
  });
  assert.equal(applied.result.type, "appearanceApplied", applied.result.reason);
  assert.equal(applied.result.changed, true);
  await playerRequest(player, { type: "endNoteEdit", noteId: created.noteId, lease: granted.lease });
});

test("a failed delete restores the note, its card and route owners before acknowledging", async () => {
  const owner = await createNote({ body: "route owner", x: 10, y: 10 });
  const target = await createNote({ body: "delete target", x: 300, y: 10 });
  const ownerPage = containers.shared.pages.get(owner.noteId);
  await ownerPage.update({
    "system.links": [{
      id: "RouteOwnerLink001", targetId: target.noteId,
      sourceAnchorId: "main", targetAnchorId: "main",
      routeAnchors: [{ noteId: target.noteId, anchorId: "main" }]
    }]
  });
  const targetPage = containers.shared.pages.get(target.noteId);
  const beforeLinks = structuredClone(ownerPage.system.links);
  const beforeCard = structuredClone(layoutPage.system.cards[target.noteId]);
  const acks = [];
  const hook = Hooks.on("journalinatorWriteApplied", message => {
    if (message.kind === "delete") acks.push(message);
  });
  const original = targetPage.update;
  let calls = 0;
  targetPage.update = async changes => {
    calls++;
    if (calls === 1) throw new Error("deleted marker write failed");
    return original.call(targetPage, changes);
  };
  try {
    await quietErrors(() => socket.requestWrite({ type: "deleteNote", noteId: target.noteId }));
  } finally {
    targetPage.update = original;
    Hooks.off("journalinatorWriteApplied", hook);
  }
  assert.equal(calls, 2, "one failed page write plus one rollback write");
  assert.equal(targetPage.system.deleted, null, "the note is not left trashed");
  assert.deepEqual(ownerPage.system.links, beforeLinks, "route waypoints are restored");
  assert.deepEqual(layoutPage.system.cards[target.noteId], beforeCard,
    "the removed card is restored by the transaction");
  assert.equal(acks.length, 0, "no delete acknowledgement is emitted before all writes land");
});

test("a failed restore leaves the note in the trash instead of showing a cardless note", async () => {
  const created = await createNote({ body: "restore failure" });
  setUser(gm);
  await socket.requestWrite({ type: "deleteNote", noteId: created.noteId });
  const page = containers.shared.pages.get(created.noteId);
  assert.ok(page.system.deleted);
  const original = layoutPage.update;
  layoutPage.update = async () => { throw new Error("card restore failed"); };
  try {
    await quietErrors(() => socket.requestWrite({ type: "restoreNote", noteId: created.noteId }));
  } finally {
    layoutPage.update = original;
  }
  assert.ok(page.system.deleted, "the page stays trashed when its card cannot be restored");
  assert.equal(layoutPage.system.cards[created.noteId], undefined);
});

test("a failed body write rolls geometry back and keeps the lease", async () => {
  const created = await createNote({ body: "geometry rollback", x: 100, y: 100 });
  const { result: granted } = await beginAsGM(created.noteId, "geometry-rollback-tab");
  const page = containers.shared.pages.get(created.noteId);
  const beforeCard = structuredClone(layoutPage.system.cards[created.noteId]);
  const original = page.update;
  page.update = async changes => {
    if (Object.hasOwn(changes, "system.body")) throw new Error("body write failed");
    return original.call(page, changes);
  };
  let result;
  try {
    result = await quietErrors(() => gmRequest({
      type: "saveNoteBody", noteId: created.noteId, lease: granted.lease,
      sequence: 1, baseRevision: 0, body: "new body",
      geometry: { x: 800, y: 900 }
    }));
  } finally {
    page.update = original;
  }
  assert.equal(result.type, "noteSaveRejected");
  assert.equal(page.system.body, "geometry rollback");
  assert.deepEqual(layoutPage.system.cards[created.noteId], beforeCard,
    "geometry written before the failed body update is rolled back");
  assert.equal(edit.leaseFor(created.noteId)?.leaseToken, granted.lease.leaseToken,
    "a failed save keeps the current lease");
  await gmRequest({ type: "endNoteEdit", noteId: created.noteId, lease: granted.lease });
});

test("a failed heartbeat gets a correlated rejection and leaves a newer lease intact", async () => {
  const created = await createNote({ body: "heartbeat rejection" });
  const { result: granted } = await beginAsGM(created.noteId, "heartbeat-tab");
  const before = env.socketLog.length;
  const stale = await gmRequest({
    type: "noteEditHeartbeat", lease: { ...granted.lease, leaseToken: "stale-token" }
  });
  assert.equal(stale.type, "noteEditHeartbeatRejected");
  assert.equal(stale.leaseToken, "stale-token");
  assert.equal(edit.leaseFor(created.noteId).leaseToken, granted.lease.leaseToken,
    "the newer authoritative lease survives a stale heartbeat");
  assert.equal(env.socketLog.slice(before).some(entry =>
    entry.message.type === "noteEditRevoked" || entry.message.type === "noteEditLeaseChanged"),
  false, "a stale token is not broadcast as an authority transition");

  const ack = await gmRequest({ type: "noteEditHeartbeat", lease: granted.lease });
  assert.equal(ack.type, "noteEditHeartbeatAck");
  await gmRequest({ type: "endNoteEdit", noteId: created.noteId, lease: granted.lease });
});

test("a delete reports success only after the applied acknowledgement", async () => {
  const created = await createNote({ body: "confirmed delete" });
  setUser(gm);
  const acks = [];
  const hook = Hooks.on("journalinatorWriteApplied", message => {
    if (message.kind === "delete" || message.kind === "applied") acks.push(message);
  });
  let applied;
  try {
    applied = await socket.requestWriteApplied({
      type: "deleteNote", noteId: created.noteId
    }, { timeoutMs: 3000 });
  } finally {
    Hooks.off("journalinatorWriteApplied", hook);
  }
  assert.equal(applied, true);
  assert.ok(containers.shared.pages.get(created.noteId).system.deleted);
  assert.equal(acks.filter(message => message.kind === "delete").length, 1);
  const committed = acks.find(message => message.kind === "applied");
  assert.ok(committed?.requestId, "the committed acknowledgement is correlated to the request");
});

test("a write that applies nothing is not reported as success", async () => {
  setUser(gm);
  const applied = await socket.requestWriteApplied({
    type: "deleteNote", noteId: "MissingNote000001"
  }, { timeoutMs: 40 });
  assert.equal(applied, false);
});

test("a repeated create request returns the first note instead of creating twice", async () => {
  setUser(gm);
  const before = notes().length;
  const message = {
    type: "createNote", requestId: "repeat-create-request",
    body: "# Once", layout: "plain", skin: skin(), x: 30, y: 30
  };
  const first = await socket.requestEditReply(message);
  const second = await socket.requestEditReply(message);
  assert.equal(first.type, "noteCreated");
  assert.equal(second.noteId, first.noteId);
  assert.equal(notes().length, before + 1, "the duplicate request does not allocate a second page");
});

test("the legacy paste resolves only after creating its note and the read-only router rejects a delete", async () => {
  setUser(gm);
  const before = notes().length;
  const pasted = await socket.requestWriteApplied({
    type: "pasteNote", body: "# Confirmed legacy paste", layout: "plain",
    skin: skin(), x: 30, y: 30
  });
  assert.equal(pasted, true);
  assert.equal(notes().length, before + 1);
  const page = notes().find(note => note.system.body === "# Confirmed legacy paste");
  await page.update({ "system.schemaVersion": 1 });
  try {
    assert.equal(await socket.requestWriteApplied({ type: "deleteNote", noteId: page.id }), false);
    assert.equal(Boolean(page.system.deleted), false);
  } finally {
    await page.update({ "system.schemaVersion": 2 });
  }
});

test("a new authority can replay a committed creation from its stored receipt", async () => {
  setUser(gm);
  const { handleCreateNote } = await import("../scripts/socket/handlers/edit-session.mjs");
  const input = {
    type: "createNote", requestId: "persisted-creation-replay",
    body: "# Persisted command", layout: "plain", skin: skin(), x: 10, y: 10
  };
  const initial = await handleCreateNote(containers.shared, input, player.id);
  edit.initializeAuthority();
  const afterHandover = await handleCreateNote(containers.shared, input, player.id);
  assert.equal(initial.type, "noteCreated");
  assert.equal(afterHandover.noteId, initial.noteId);
  assert.equal(notes().filter(note => note.system.body === input.body).length, 1);
});
