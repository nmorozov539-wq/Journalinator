import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import {
  ALLOW_PLAYERS_EDIT_SETTING, DIRECT_BACKUP_SETTING, directModeWritable,
  reconcileDirectPermissions, revokeDirectPermissions
} from "../scripts/store/direct-permissions.mjs";
import { ownershipLevel } from "../scripts/store/write-mode.mjs";
import * as writeMode from "../scripts/store/write-mode.mjs";
import * as admin from "../scripts/socket/private-admin.mjs";

const MODULE_ID = "fvtt-journalinator";
const gm = makeUser("Round39aGM000001", { isGM: true, name: "GM" });
const alice = makeUser("Round39aAlice001", { name: "Alice" });
const bob = makeUser("Round39aBob000001", { name: "Bob" });
const env = installFoundry({ user: gm, users: [gm, alice, bob] });
const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
const socket = await import("../scripts/socket.mjs");
const edit = await import("../scripts/edit-session.mjs");
const { setDirectSaveSettleMsForTests } = await import("../scripts/socket/direct-editor.mjs");
socket.registerSocket();
setDirectSaveSettleMsForTests(0);

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const layout = () => containers.shared.pages.get(containers.ids.layoutPage);

test("Round 39a removes the mode selector, upgrade prompt and relay settings", () => {
  assert.equal(Object.hasOwn(writeMode, "isDirectWriteMode"), false,
    "the always-true direct-mode predicate is removed");
  assert.deepEqual(Object.keys(writeMode).filter(name => /mode/i.test(name)), [],
    "no write-mode predicate or setting read/write helpers remain");
  assert.equal(Object.hasOwn(writeMode, "WRITE_MODE_SETTING"), false);
  assert.equal(typeof socket.bindMessageHandler, "undefined", "no broad relay handler binding remains");
  assert.equal(typeof socket.installPrivateSaveTransport, "undefined");
  assert.equal(typeof socket.handlePrivateSave, "undefined");
  assert.equal(typeof socket.installWriteMode, "undefined");
  assert.equal(typeof edit.installPrivateSaveTransport, "undefined");
});

test("setup warning copy and locales contain no retired mode/upgrade choices", () => {
  const en = JSON.parse(readFileSync(new URL("../lang/en.json", import.meta.url), "utf8"));
  const ru = JSON.parse(readFileSync(new URL("../lang/ru.json", import.meta.url), "utf8"));
  for (const locale of [en, ru]) {
    const writeModeKeys = Object.keys(locale).filter(key => /WriteMode/.test(key)).sort();
    assert.deepEqual(writeModeKeys, [
      "JN.Settings.WriteModeParticipants", "JN.Settings.WriteModeWarning"
    ]);
    assert.equal(Object.keys(locale).some(key =>
      /(WriteMode(Choice|Mode|Upgrade|Relay|Hint|Direct|Option)|RelayMode|UpgradePrompt)/.test(key)), false);
  }
  assert.match(en["JN.Settings.WriteModeWarning"], /Independent editing/);
  assert.doesNotMatch(en["JN.Settings.WriteModeWarning"], /relay|select a mode|upgrade i/i);
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.match(readme, /Independent editing is the only shared-writing path/);
  assert.match(readme, /no separate relay mode/i);
});

test("fresh setup grants independent access, refuses writes before setup, and revoke restores it", async () => {
  assert.equal(directModeWritable(alice), false, "a newly installed world has no player grants yet");
  game.user = alice;
  const before = containers.shared.pages.size;
  const refused = await socket.requestWrite({
    type: "createNote", body: "before setup", layout: "plain", skin: SKIN, x: 20, y: 20
  });
  assert.equal(refused, false);
  assert.equal(containers.shared.pages.size, before, "no note is written before setup");

  game.user = gm;
  await game.settings.set(MODULE_ID, ALLOW_PLAYERS_EDIT_SETTING, true);
  const setup = await reconcileDirectPermissions();
  assert.equal(setup.ok, true);
  assert.ok(game.settings.get(MODULE_ID, DIRECT_BACKUP_SETTING), "prior ownership is backed up");
  assert.equal(ownershipLevel(containers.shared.ownership, alice.id), 3);
  assert.equal(ownershipLevel(layout().ownership, alice.id), 3);
  assert.equal(directModeWritable(alice), true);

  game.user = alice;
  const created = await socket.requestEditReply({
    type: "createNote", body: "after setup", layout: "plain", skin: SKIN, x: 20, y: 20
  });
  assert.equal(created.type, "noteCreated");
  assert.equal(ownershipLevel(containers.shared.pages.get(created.noteId).ownership, alice.id), 3);

  game.user = gm;
  const revoked = await revokeDirectPermissions();
  assert.equal(revoked.restored, true);
  assert.equal(directModeWritable(alice), false);
});

test("no active GM still allows independent create, edit, move and delete without relays", async () => {
  game.user = gm;
  await game.settings.set(MODULE_ID, ALLOW_PLAYERS_EDIT_SETTING, true);
  const restored = await reconcileDirectPermissions();
  assert.equal(restored.ok, true);
  gm.active = false;
  try {
    assert.equal(game.users.activeGM, null);
    game.user = alice;
    const beforeSockets = env.socketLog.length;
    const created = await socket.requestEditReply({
      type: "createNote", body: "offline", layout: "plain", skin: SKIN, x: 40, y: 60
    });
    assert.equal(created.type, "noteCreated");
    const moved = await socket.requestEditReply({
      type: "moveCard", noteId: created.noteId, x: 222, y: 333
    });
    assert.equal(moved.type, "writeApplied");
    assert.equal(moved.applied, true);
    assert.equal(layout().system.cards[created.noteId].x, 222);

    const grant = await socket.requestEditReply({
      type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "round39a-offline"
    });
    assert.equal(grant.type, "noteEditGranted");
    const saved = await socket.requestEditReply({
      type: "saveNoteBody", noteId: created.noteId, lease: grant.lease,
      sequence: 1, baseRevision: 0, body: "edited offline"
    });
    assert.equal(saved.type, "noteSaveAck");
    const ended = await socket.requestEditReply({
      type: "endNoteEdit", noteId: created.noteId, lease: grant.lease
    });
    assert.equal(ended.type, "noteEditEnded");
    const removed = await socket.requestEditReply({
      type: "deleteNotes", noteIds: [created.noteId], undoId: "Round39aDelete001"
    });
    assert.equal(removed.type, "noteDeleteApplied");
    assert.ok(containers.shared.pages.get(created.noteId).system.deleted);
    const emitted = env.socketLog.slice(beforeSockets);
    assert.equal(emitted.filter(entry => entry.message?.type !== "directEditSession").length, 0,
      "no shared document write waits for or emits to a GM; only direct peer lease packets travel");
  } finally {
    gm.active = true;
  }
});

test("relayed shared writes are refused and never mutate local documents", async () => {
  game.user = gm;
  const pageCount = containers.shared.pages.size;
  const layoutBefore = structuredClone(layout().system);
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    env.deliver({ type: "createNote", body: "remote relay", layout: "plain", skin: SKIN, x: 10, y: 10 }, bob.id);
    env.deliver({ type: "moveCard", noteId: "NoteRelay0000001", x: 99, y: 99 }, bob.id);
    env.deliver({ type: "privateSave", pageId: "RelayPage0000001" }, bob.id);
    env.deliver({ type: "writeApplied", kind: "forged" }, bob.id);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(containers.shared.pages.size, pageCount);
  assert.deepEqual(layout().system, layoutBefore);
  assert.ok(warnings.some(line => line.includes("ignored relayed write 'createNote'")));
  assert.ok(warnings.some(line => line.includes("ignored relayed write 'privateSave'")));

  game.user = alice;
  const beforeSockets = env.socketLog.length;
  const refused = await socket.requestEditReply({
    type: "applyAppearance", target: { kind: "note", board: "shared", noteId: "Note00000000001" }
  });
  assert.equal(refused.type, "appearanceRejected");
  assert.equal(refused.reason, "unsupportedDirect");
  assert.equal(env.socketLog.length, beforeSockets);
});

test("the narrow private-admin queue accepts only the three desk lifecycle commands", async () => {
  assert.deepEqual([...admin.PRIVATE_ADMIN_TYPES].sort(),
    ["privateAccept", "privateCreate", "privateDecline"]);
  for (const message of [
    null, { type: "moveCard" }, { type: "createNote" }, { type: "privateSave" },
    { type: "publishPrivateNotes" }, { type: "writeApplied" }
  ]) {
    assert.equal(admin.isPrivateAdminCommand(message), false);
    assert.equal(await admin.enqueuePrivateAdmin(message, alice.id), false);
    assert.equal(admin.receivePrivateAdmin(message, alice.id), false);
  }
  assert.equal(admin.isPrivateAdminCommand({ type: "privateCreate" }), true);
  assert.equal(admin.isPrivateAdminCommand({ type: "privateAccept" }), true);
  assert.equal(admin.isPrivateAdminCommand({ type: "privateDecline" }), true);

  game.user = gm;
  gm.active = true;
  const before = env.socketLog.length;
  await socket.requestWrite({ type: "privateCreate" });
  assert.equal(env.socketLog.length, before, "an active GM handles the allowlisted command locally");
});
