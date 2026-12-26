import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { applyDirectSharedBackground } from "../scripts/appearance/direct-background.mjs";
import { applyDirectNoteAppearance } from "../scripts/appearance/direct-shared.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";

const MODULE_ID = "fvtt-journalinator";
const gm = makeUser("GMappearance0001", { isGM: true, name: "GM" });
const player = makeUser("PlayerAppear0001", { name: "Player" });
const env = installFoundry({ user: gm, users: [gm, player] });
const containers = await makeContainers(env);
await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", true);
assert.equal((await reconcileDirectPermissions()).ok, true);
const socket = await import("../scripts/socket.mjs");
socket.registerSocket();

const layoutPage = containers.shared.pages.get(containers.ids.layoutPage);
const literal = value => ({ type: "literal", value });
const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const backgroundTarget = { kind: "shared-background" };
const backgroundPatch = color => ({
  set: { background: { color: literal(color) } }, unset: []
});
const colorChange = color => ({
  patch: { set: { background: { color: literal(color) } }, unset: [] },
  isGM: true,
  isBoundLayoutPage: page => page === layoutPage,
  actorId: gm.id
});

function setUser(user) { game.user = user; }

async function createNote() {
  setUser(gm);
  return socket.requestEditReply({
    type: "createNote", body: "# Appearance", layout: "plain", skin: SKIN, x: 10, y: 20
  });
}

async function leaseFor(noteId, session = "appearance-tab", user = gm) {
  setUser(user);
  const reply = await socket.requestEditReply({
    type: "beginNoteEdit", noteId, clientSessionId: session
  });
  assert.equal(reply.type, "noteEditGranted");
  return reply.lease;
}

test("shared background writes are locally GM-only, revisioned and preserve layout data", async () => {
  const before = structuredClone(layoutPage.system);
  const first = await applyDirectSharedBackground(layoutPage, {
    ...colorChange("#314a46"), target: backgroundTarget, expectedRevision: 0,
    requestId: "BackgroundWrite01"
  });
  assert.equal(first.ok, true);
  assert.equal(first.changed, true);
  assert.equal(first.revision, 1);
  assert.equal(layoutPage.system.appearance.revision, 1);
  assert.deepEqual(layoutPage.system.appearance.values.background.color, literal("#314a46"));
  assert.deepEqual(layoutPage.system.cards, before.cards);
  assert.deepEqual(layoutPage.system.pins, before.pins);

  const stale = await applyDirectSharedBackground(layoutPage, {
    ...colorChange("#000000"), target: backgroundTarget, expectedRevision: 0,
    requestId: "BackgroundStale001"
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, "staleRevision");
  assert.deepEqual(layoutPage.system.appearance.values.background.color, literal("#314a46"));

  const denied = await applyDirectSharedBackground(layoutPage, {
    target: backgroundTarget, patch: backgroundPatch("#ffffff"), expectedRevision: 1,
    isGM: false, isBoundLayoutPage: page => page === layoutPage, actorId: player.id,
    requestId: "BackgroundDenied01"
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, "forbidden");
});

test("shared background request ids are idempotent without a second revision", async () => {
  const revision = layoutPage.system.appearance.revision;
  const firstName = "BackgroundRepeat01";
  const first = await applyDirectSharedBackground(layoutPage, {
    ...colorChange("#202020"), target: backgroundTarget, expectedRevision: revision,
    requestId: firstName
  });
  assert.equal(first.ok, true);
  assert.equal(first.changed, true);
  const nextRevision = layoutPage.system.appearance.revision;
  const replay = await applyDirectSharedBackground(layoutPage, {
    ...colorChange("#202020"), target: backgroundTarget, expectedRevision: 0,
    requestId: firstName
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.changed, false);
  assert.equal(replay.revision, nextRevision);
  assert.equal(layoutPage.system.appearance.revision, nextRevision);
});

test("shared note appearance persists without touching body revision and requires a live direct lease", async () => {
  const created = await createNote();
  assert.equal(created.type, "noteCreated");
  const page = containers.shared.pages.get(created.noteId);
  const body = page.system.body;
  const revision = page.system.revision;

  const written = await applyDirectNoteAppearance(page, {
    target: { kind: "note", board: "shared", noteId: created.noteId },
    expectedRevision: 0,
    patch: { set: { note: { rendererId: "journalinator:plain" } }, unset: [] },
    actorId: gm.id,
    requestId: "NoteAppearance01"
  });
  assert.equal(written.ok, true);
  assert.equal(written.revision, 1);
  assert.equal(page.system.appearance.values.note.rendererId, "journalinator:plain");
  assert.equal(page.system.body, body);
  assert.equal(page.system.revision, revision);

  setUser(gm);
  const missingLease = await socket.requestEditReply({
    type: "saveNoteAppearance", noteId: created.noteId, layout: "plain", skin: SKIN
  });
  assert.equal(missingLease.type, "noteAppearanceRejected");
  assert.equal(missingLease.reason, "leaseLost");

  const lease = await leaseFor(created.noteId);
  const applied = await socket.requestEditReply({
    type: "saveNoteAppearance", noteId: created.noteId, lease,
    layout: "profile", skin: { ...SKIN, paper: "parchment" }
  });
  assert.equal(applied.type, "noteAppearanceAck");
  assert.equal(page.system.layout, "profile");
  assert.equal(page.system.skin.paper, "parchment");
  assert.equal(page.system.revision, revision);

  setUser(player);
  const wrongUser = await socket.requestEditReply({
    type: "saveNoteAppearance", noteId: created.noteId, lease, layout: "plain", skin: SKIN
  });
  assert.equal(wrongUser.type, "noteAppearanceRejected");
  assert.equal(wrongUser.reason, "leaseLost");
});

test("direct GM background writes work offline while player publication is refused", async () => {
  const original = gm.active;
  gm.active = false;
  try {
    assert.equal(game.users.activeGM, null);
    const before = layoutPage.system.appearance.revision;
    const reply = await applyDirectSharedBackground(layoutPage, {
      ...colorChange("#404040"), target: backgroundTarget, expectedRevision: before,
      requestId: "BackgroundOffline1"
    });
    assert.equal(reply.ok, true);
    assert.equal(reply.revision, before + 1);
    assert.equal(layoutPage.system.appearance.values.background.color.value, "#404040");

    const current = layoutPage.system.appearance.revision;
    const denied = await applyDirectSharedBackground(layoutPage, {
      target: backgroundTarget, patch: backgroundPatch("#555555"), expectedRevision: current,
      isGM: false, isBoundLayoutPage: page => page === layoutPage, actorId: player.id,
      requestId: "BackgroundOffline2"
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.reason, "forbidden");
    assert.equal(layoutPage.system.appearance.revision, current, "player writes emit nothing");
  } finally {
    gm.active = original;
  }
});

test("a failed persistence returns storage-failed and leaves no success", async () => {
  const revision = layoutPage.system.appearance.revision;
  const original = layoutPage.update;
  layoutPage.update = async () => { throw new Error("disk full"); };
  const originalError = console.error;
  console.error = () => {};
  try {
    const reply = await applyDirectSharedBackground(layoutPage, {
      ...colorChange("#606060"), target: backgroundTarget, expectedRevision: revision,
      requestId: "BackgroundFailure1"
    });
    assert.equal(reply.ok, false);
    assert.equal(reply.reason, "storage-failed");
  } finally {
    layoutPage.update = original;
    console.error = originalError;
  }
  assert.equal(layoutPage.system.appearance.revision, revision);
});

test("incompatible shared data rejects appearance writes", async () => {
  const created = await createNote();
  const page = containers.shared.pages.get(created.noteId);
  const lease = await leaseFor(created.noteId, "appearance-legacy-tab");
  const before = structuredClone(layoutPage.system);
  const legacy = await JournalEntryPage.create({
    name: "legacy", type: `${MODULE_ID}.note`, system: { schemaVersion: 1, body: "legacy" }
  }, { parent: containers.shared });
  try {
    setUser(gm);
    const reply = await socket.requestEditReply({
      type: "saveNoteAppearance", noteId: created.noteId, lease,
      layout: "profile", skin: { ...SKIN, paper: "parchment" }
    });
    assert.equal(reply.type, "writeRejected");
    assert.equal(reply.reason, "incompatible");
    assert.equal(page.system.layout, "plain", "the refused write leaves the note unchanged");
    assert.deepEqual(layoutPage.system, before);
  } finally {
    await legacy.delete();
  }
});
