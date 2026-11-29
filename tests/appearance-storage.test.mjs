import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const MODULE_ID = "fvtt-journalinator";
const gm = makeUser("GMappearance0001", { isGM: true, name: "GM" });
const player = makeUser("PlayerAppear0001", { name: "Player" });
const env = installFoundry({ user: gm, users: [gm, player] });
const containers = await makeContainers(env);
const socket = await import("../scripts/socket.mjs");
const edit = await import("../scripts/edit-session.mjs");
socket.registerSocket();
edit.startEditResync();

const layoutPage = containers.shared.pages.get(containers.ids.layoutPage);
const literal = value => ({ type: "literal", value });

function setUser(user) { game.user = user; }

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
  await new Promise(resolve => setTimeout(resolve, 20));
  const replies = env.socketLog.slice(replyStart).map(entry => entry.message)
    .filter(item => item.forUserId === user.id);
  setUser(user);
  for (const reply of replies) env.deliver(reply, gm.id);
  const result = await promise;
  return result;
}

async function createNote() {
  return gmRequest({
    type: "createNote", body: "# Appearance", layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    x: 10, y: 20
  });
}

async function leaseFor(noteId, session = "appearance-tab") {
  const reply = await gmRequest({ type: "beginNoteEdit", noteId, clientSessionId: session });
  assert.equal(reply.type, "noteEditGranted");
  return reply.lease;
}

test("shared background write is GM-only, revisioned and preserves body data", async () => {
  const target = { kind: "shared-background" };
  const before = JSON.parse(JSON.stringify(layoutPage.system));
  const first = await gmRequest({
    type: "applyAppearance", target, expectedRevision: 0,
    patch: { set: { background: { color: literal("#314a46") } }, unset: [] }
  });
  assert.equal(first.type, "appearanceApplied");
  assert.equal(first.changed, true);
  assert.equal(first.revision, 1);
  assert.equal(layoutPage.system.appearance.revision, 1);
  assert.deepEqual(layoutPage.system.appearance.values.background.color, literal("#314a46"));
  assert.deepEqual(layoutPage.system.cards, before.cards);

  const stale = await gmRequest({
    type: "applyAppearance", target, expectedRevision: 0,
    patch: { set: { background: { color: literal("#000000") } }, unset: [] }
  });
  assert.equal(stale.type, "appearanceRejected");
  assert.equal(stale.reason, "staleRevision");
  assert.deepEqual(layoutPage.system.appearance.values.background.color, literal("#314a46"));

  const denied = await playerRequest(player, {
    type: "applyAppearance", target, expectedRevision: 1,
    patch: { set: { background: { color: literal("#ffffff") } }, unset: [] }
  });
  assert.equal(denied.type, "appearanceRejected");
  assert.equal(denied.reason, "forbidden");
});

test("shared background request ids are idempotent without a second revision", async () => {
  const target = { kind: "shared-background" };
  const read = layoutPage.system.appearance.revision;
  const message = {
    type: "applyAppearance", requestId: "repeat-appearance-1", target,
    expectedRevision: read,
    patch: { set: { background: { lighting: { enabled: false } } }, unset: [] }
  };
  const first = await gmRequest(message);
  assert.equal(first.type, "appearanceApplied");
  assert.equal(first.changed, true);
  const revision = layoutPage.system.appearance.revision;
  const replay = await gmRequest({ ...message, expectedRevision: 0 });
  assert.equal(replay.type, "appearanceApplied");
  assert.equal(replay.replayed, true);
  assert.equal(replay.changed, false);
  assert.equal(layoutPage.system.appearance.revision, revision);
});

test("shared note appearance requires an existing sender-owned lease and never touches body revision", async () => {
  const created = await createNote();
  assert.equal(created.type, "noteCreated");
  const page = containers.shared.pages.get(created.noteId);
  const body = page.system.body;
  const revision = page.system.revision;
  const lease = await leaseFor(created.noteId);
  const target = { kind: "note", board: "shared", noteId: created.noteId };
  const applied = await gmRequest({
    type: "applyAppearance", target, expectedRevision: 0, lease,
    patch: { set: { note: { rendererId: "journalinator:plain" } }, unset: [] }
  });
  assert.equal(applied.type, "appearanceApplied");
  assert.equal(applied.revision, 1);
  assert.equal(page.system.appearance.values.note.rendererId, "journalinator:plain");
  assert.equal(page.system.body, body);
  assert.equal(page.system.revision, revision);

  const missingLease = await gmRequest({
    type: "applyAppearance", target, expectedRevision: 1,
    patch: { set: { note: { rendererId: "journalinator:auto" } }, unset: [] }
  });
  assert.equal(missingLease.type, "appearanceRejected");
  assert.equal(missingLease.reason, "leaseLost");

  const wrongUser = await playerRequest(player, {
    type: "applyAppearance", target, expectedRevision: 1, lease,
    patch: { set: { note: { rendererId: "journalinator:auto" } }, unset: [] }
  });
  assert.equal(wrongUser.type, "appearanceRejected");
  assert.equal(wrongUser.reason, "leaseLost");
});

test("no active GM returns no-active-gm without waiting for the socket timeout", async () => {
  const original = gm.active;
  gm.active = false;
  try {
    const reply = await gmRequest({
      type: "applyAppearance", target: { kind: "shared-background" }, expectedRevision: 0,
      patch: { set: {}, unset: [] }
    }, { timeoutMs: 50 });
    assert.equal(reply.type, "appearanceRejected");
    assert.equal(reply.reason, "noActiveGM");
  } finally {
    gm.active = original;
  }
});

test("a failed persistence returns storage-failed and emits no success", async () => {
  const target = { kind: "shared-background" };
  const revision = layoutPage.system.appearance.revision;
  const original = layoutPage.update;
  layoutPage.update = async () => { throw new Error("disk full"); };
  const originalError = console.error;
  console.error = () => {};
  try {
    const reply = await gmRequest({
      type: "applyAppearance", target, expectedRevision: revision,
      patch: { set: { background: { lighting: { highlight: false } } }, unset: [] }
    });
    assert.equal(reply.type, "appearanceRejected");
    assert.equal(reply.reason, "storage-failed");
  } finally {
    layoutPage.update = original;
    console.error = originalError;
  }
  assert.equal(layoutPage.system.appearance.revision, revision);
});

test("incompatible shared data rejects appearance writes", async () => {
  const target = { kind: "shared-background" };
  const revision = layoutPage.system.appearance.revision;
  const marker = { schemaVersion: 1, body: "legacy" };
  const page = await JournalEntryPage.create({
    name: "legacy", type: `${MODULE_ID}.note`, system: marker
  }, { parent: containers.shared });
  try {
    const reply = await gmRequest({
      type: "applyAppearance", target, expectedRevision: revision,
      patch: { set: { background: { lighting: { enabled: true } } }, unset: [] }
    });
    assert.equal(reply.type, "appearanceRejected");
    assert.equal(reply.reason, "incompatible");
  } finally {
    await page.delete();
  }
});
