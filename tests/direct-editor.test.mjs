import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID } from "../scripts/store/write-mode.mjs";
import {
  directEditBlocked, directEditOwner, handleDirectBegin, handleDirectEnd,
  handleDirectHeartbeat, handleDirectSave, receiveDirectEditSession,
  resetDirectEditorForTests, setDirectSaveSettleMsForTests
} from "../scripts/socket/direct-editor.mjs";
import { handleDirectDeleteNotes } from "../scripts/socket/direct-notes.mjs";

const gm = makeUser("EditorGM00000001", { isGM: true, name: "GM" });
const alice = makeUser("EditorAlice00001", { name: "Alice" });
const bob = makeUser("EditorBob0000001", { name: "Bob" });
const env = installFoundry({ user: gm, users: [gm, alice, bob] });
const containers = await makeContainers(env);
await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", true);
await reconcileDirectPermissions();
setDirectSaveSettleMsForTests(0);
const shared = containers.shared;

async function note() {
  return JournalEntryPage.create({
    name: "editor-note", type: `${MODULE_ID}.note`,
    system: { schemaVersion: 2, body: "base", revision: 0, layout: "plain",
      skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
      attachment: { mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default" },
      links: [], authorId: alice.id, createdAt: Date.now(), updatedAt: Date.now(), deleted: null }
  }, { parent: shared });
}
function begin(page, session, user = alice) {
  return handleDirectBegin(shared, { noteId: page.id, clientSessionId: session }, `begin-${session}`, user.id);
}
function end(page, lease, user = alice) {
  return handleDirectEnd(shared, { noteId: page.id, lease }, "end", user.id);
}

test("one editor owns a note; another note remains independent; release permits the next editor", async () => {
  resetDirectEditorForTests();
  const first = await note();
  const second = await note();
  const grant = await begin(first, "alice-session");
  assert.equal(grant.type, "noteEditGranted");
  assert.equal(grant.body, "base");
  assert.equal(directEditOwner(first.id)?.userId, alice.id);
  assert.equal(directEditBlocked(first.id), true);
  assert.equal((await begin(first, "bob-session", bob)).type, "noteEditDenied");
  const independent = await begin(second, "bob-second", bob);
  assert.equal(independent.type, "noteEditGranted");
  const saved = await handleDirectSave(shared, {
    noteId: first.id, lease: grant.lease, sequence: 1, baseRevision: 0,
    body: "Alice text", geometry: null, eventIds: []
  }, "save-alice", alice.id);
  assert.equal(saved.type, "noteSaveAck");
  assert.equal(first.system.body, "Alice text");
  assert.equal(first.system.saveClaims["alice-session"].body, "Alice text");
  assert.equal((await end(first, grant.lease)).released, true);
  assert.equal(directEditBlocked(first.id), false);
  const next = await begin(first, "bob-next", bob);
  assert.equal(next.type, "noteEditGranted");
  assert.equal(next.revision, 1);
  await end(first, next.lease, bob);
  await end(second, independent.lease, bob);
});

test("verified peer identity, late release, and established owner", async () => {
  resetDirectEditorForTests();
  const page = await note();
  const token = "a".repeat(32);
  const remote = { type: "directEditSession", noteId: page.id, userId: bob.id,
    clientSessionId: "bob-peer", token, action: "active" };
  receiveDirectEditSession(remote, alice.id); // spoofed sender
  assert.equal(directEditBlocked(page.id), false);
  receiveDirectEditSession(remote, bob.id);
  assert.equal(directEditOwner(page.id)?.userId, bob.id);
  const denied = await begin(page, "alice-late");
  assert.equal(denied.type, "noteEditDenied");
  assert.equal(denied.editorName, "Bob");
  receiveDirectEditSession({ ...remote, action: "release" }, bob.id);
  assert.equal(directEditBlocked(page.id), false);
  receiveDirectEditSession(remote, bob.id); // delayed active packet cannot resurrect
  assert.equal(directEditBlocked(page.id), false);
});

test("direct saves preserve leading and trailing Markdown whitespace", async () => {
  resetDirectEditorForTests();
  const page = await note();
  const grant = await begin(page, "alice-whitespace");
  const firstBody = "# Heading\n\nBody with trailing newline and space \n";
  const saved = await handleDirectSave(shared, {
    noteId: page.id, lease: grant.lease, sequence: 1, baseRevision: 0,
    baseBody: "base", body: firstBody, geometry: null, eventIds: []
  }, "save-whitespace-1", alice.id);
  assert.equal(saved.type, "noteSaveAck");
  assert.equal(page.system.body, firstBody);
  assert.equal(page.system.saveClaims["alice-whitespace"].body, firstBody);

  const secondBody = "\n  Indented continuation\n";
  const next = await handleDirectSave(shared, {
    noteId: page.id, lease: grant.lease, sequence: 2, baseRevision: saved.revision,
    baseBody: firstBody, body: secondBody, geometry: null, eventIds: []
  }, "save-whitespace-2", alice.id);
  assert.equal(next.type, "noteSaveAck");
  assert.equal(page.system.body, secondBody);
  assert.equal(page.system.saveClaims["alice-whitespace"].body, secondBody);
  assert.ok(Object.values(page.system.directHistory ?? {}).some(entry => entry.body === firstBody),
    "the previous exact body is retained in note history");
  await end(page, grant.lease);
});

test("heartbeat and save require the exact live session token", async () => {
  resetDirectEditorForTests();
  const page = await note();
  const grant = await begin(page, "alice-live");
  assert.equal(handleDirectHeartbeat(shared, { noteId: page.id, lease: grant.lease },
    "heartbeat", alice.id).type, "noteEditHeartbeatAck");
  const stale = { ...grant.lease, leaseToken: "f".repeat(32) };
  assert.equal((await handleDirectSave(shared, {
    noteId: page.id, lease: stale, sequence: 1, baseRevision: 0,
    body: "forbidden", geometry: null, eventIds: []
  }, "stale", alice.id)).reason, "leaseLost");
  assert.equal(page.system.body, "base");
  await end(page, grant.lease);
  assert.equal(handleDirectHeartbeat(shared, { noteId: page.id, lease: grant.lease },
    "late-heartbeat", alice.id).reason, "leaseLost");
});

test("batch deletion preflights every note before writing any page", async () => {
  resetDirectEditorForTests();
  const first = await note(), second = await note();
  const grant = await begin(second, "held-second");
  const result = await handleDirectDeleteNotes(shared, { noteIds: [first.id, second.id] }, bob.id);
  assert.equal(result.ok, false);
  assert.equal(result.failed[0].reason, "locked");
  assert.equal(first.system.deleted, null);
  assert.equal(second.system.deleted, null);
  await end(second, grant.lease);
});
