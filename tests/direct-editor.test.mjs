import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT } from "../scripts/store/write-mode.mjs";
import {
  handleDirectBegin, handleDirectEnd, handleDirectHeartbeat, handleDirectSave,
  resetDirectEditorForTests, setDirectSaveSettleMsForTests
} from "../scripts/socket/direct-editor.mjs";

const gm = makeUser("EditorGM00000001", { isGM: true, name: "GM" });
const alice = makeUser("EditorAlice00001", { name: "Alice" });
const bob = makeUser("EditorBob0000001", { name: "Bob" });
const env = installFoundry({ user: gm, users: [gm, alice, bob] });
const containers = await makeContainers(env);
await reconcileDirectPermissions();
resetDirectEditorForTests();
setDirectSaveSettleMsForTests(0);

const noteSkin = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const page = await JournalEntryPage.create({
  name: "editor-note",
  type: `${MODULE_ID}.note`,
  system: {
    schemaVersion: 2, body: "base", revision: 0, layout: "plain", skin: noteSkin,
    attachment: { mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default" },
    links: [], authorId: alice.id, createdAt: Date.now(), updatedAt: Date.now(), deleted: null
  }
}, { parent: containers.shared });
const shared = containers.shared;

function begin(session, userId = alice.id) {
  return handleDirectBegin(shared, {
    noteId: page.id,
    clientSessionId: session
  }, `begin-${session}`, userId);
}

test("direct begin returns a local lease and the current Markdown", () => {
  const grant = begin("alice-session");
  assert.equal(grant.type, "noteEditGranted");
  assert.equal(grant.body, "base");
  assert.equal(grant.revision, 0);
  assert.equal(grant.lease.clientSessionId, "alice-session");
  assert.equal(typeof grant.lease.leaseToken, "string");
});

test("a normal save advances the revision and records that session's claim", async () => {
  const grant = begin("alice-save");
  const reply = await handleDirectSave(shared, {
    noteId: page.id,
    lease: grant.lease,
    sequence: 1,
    baseRevision: 0,
    body: "Alice text",
    geometry: null,
    eventIds: []
  }, "save-alice", alice.id);
  assert.equal(reply.type, "noteSaveAck");
  assert.equal(reply.revision, 1);
  assert.equal(page.system.body, "Alice text");
  assert.equal(page.system.saveClaims["alice-save"].body, "Alice text");
  assert.equal(page.system.lastSave.authorId, alice.id);
  assert.equal(Object.values(page.system.directHistory)[0].body, "base");
});

test("a stale save keeps the newer body and preserves the losing text as a claim", async () => {
  const grant = begin("bob-stale", bob.id);
  const reply = await handleDirectSave(shared, {
    noteId: page.id,
    lease: grant.lease,
    sequence: 1,
    baseRevision: 0,
    body: "Bob stale text",
    geometry: null,
    eventIds: []
  }, "save-bob-stale", bob.id);
  assert.equal(reply.type, "noteSaveRejected");
  assert.equal(reply.reason, "staleRevision");
  assert.equal(page.system.body, "Alice text");
  const stale = Object.values(page.system.saveClaims)
    .find(claim => claim.clientSessionId === "bob-stale" && claim.outcome === "stale");
  assert.ok(stale, "the losing attempt has its own claim");
  assert.equal(stale.body, "Bob stale text");
  assert.equal(stale.unresolved, true);
});

test("two simultaneous saves leave both claim bodies on the page", async () => {
  page.system.body = "base";
  page.system.revision = 0;
  page.system.saveClaims = {};
  const aliceGrant = begin("alice-race", alice.id);
  const bobGrant = begin("bob-race", bob.id);
  const originalUpdate = page.update.bind(page);
  page.update = async changes => {
    await Promise.resolve();
    return originalUpdate(changes);
  };
  try {
    const [first, second] = await Promise.all([
      handleDirectSave(shared, {
        noteId: page.id, lease: aliceGrant.lease, sequence: 1, baseRevision: 0,
        body: "Alice race", geometry: null, eventIds: []
      }, "save-alice-race", alice.id),
      handleDirectSave(shared, {
        noteId: page.id, lease: bobGrant.lease, sequence: 1, baseRevision: 0,
        body: "Bob race", geometry: null, eventIds: []
      }, "save-bob-race", bob.id)
    ]);
    const types = [first.type, second.type].sort();
    assert.deepEqual(types, ["noteSaveAck", "noteSaveRejected"]);
    assert.equal(page.system.revision, 1);
    assert.ok(["Alice race", "Bob race"].includes(page.system.body));
    assert.equal(page.system.saveClaims["alice-race"].body, "Alice race");
    assert.equal(page.system.saveClaims["bob-race"].body, "Bob race");
  } finally {
    page.update = originalUpdate;
  }
});

test("end flushes text, releases the local lease, and a later stale token is refused", async () => {
  const grant = begin("alice-end", alice.id);
  const end = await handleDirectEnd(shared, {
    noteId: page.id,
    lease: grant.lease,
    sequence: 2,
    baseRevision: 1,
    body: "Alice ended",
    geometry: null,
    eventIds: []
  }, "end-alice", alice.id);
  assert.equal(end.type, "noteEditEnded");
  assert.equal(end.saved, true);
  assert.equal(end.released, true);
  assert.equal(page.system.body, "Alice ended");

  const stale = await handleDirectSave(shared, {
    noteId: page.id,
    lease: grant.lease,
    sequence: 3,
    baseRevision: 2,
    body: "must not save",
    geometry: null,
    eventIds: []
  }, "save-stale-lease", alice.id);
  assert.equal(stale.type, "noteSaveRejected");
  assert.equal(stale.reason, "leaseLost");
});

test("heartbeat reports a deleted note as ended", async () => {
  const grant = begin("alice-heartbeat", alice.id);
  const deleted = page.system.deleted;
  page.system.deleted = { at: Date.now(), by: bob.id };
  try {
    const reply = handleDirectHeartbeat(shared, {
      noteId: page.id,
      lease: grant.lease
    }, "heartbeat", alice.id);
    assert.equal(reply.type, "noteEditHeartbeatRejected");
    assert.equal(reply.reason, "ended");
  } finally {
    page.system.deleted = deleted;
  }
});
