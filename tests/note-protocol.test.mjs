/**
 * Direct shared-note protocol.
 *
 * Round 39a retired the GM-relayed note protocol. These tests keep the live independent-editing
 * invariants: narrow note creation, peer edit leases, previews, saves, end flushes and the
 * explicit incompatible-data gate. Relay-only cases from the old suite (GM ack replay, short-lease
 * sequence high-water seeds, server rollback, legacy pasteNote/router and permanent emptyTrash)
 * are covered by the direct suites or intentionally unsupported in independent editing.
 */
import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Hooks, JournalEntryPage, installFoundry, makeContainers, makeUser
} from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import {
  resetDirectEditorForTests, setDirectSaveSettleMsForTests
} from "../scripts/socket/direct-editor.mjs";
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
await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", true);
assert.equal((await reconcileDirectPermissions()).ok, true);
resetDirectEditorForTests();
setDirectSaveSettleMsForTests(0);
const socket = await import("../scripts/socket.mjs");
socket.registerSocket();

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

function setUser(user) { game.user = user; }

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitForSocket(check, timeoutMs = 1000) {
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

async function gmRequest(message, options = { timeoutMs: 2000 }) {
  setUser(gm);
  return socket.requestEditReply(message, options);
}

async function playerRequest(user, message, { timeoutMs = 2000 } = {}) {
  setUser(user);
  return { result: await socket.requestEditReply(message, { timeoutMs }) };
}

async function createNote(fields = {}) {
  return gmRequest({
    type: "createNote", body: "", layout: "plain", skin: skin(), x: 10, y: 20, ...fields
  });
}

async function createLegacyNote() {
  return JournalEntryPage.create({
    name: "legacy-note", type: NOTE_TYPE,
    system: { schemaVersion: 1, body: "legacy body", revision: 0 }
  }, { parent: containers.shared });
}

test("malformed socket payloads are ignored instead of aborting the listener", () => {
  setUser(gm);
  assert.doesNotThrow(() => env.deliver(null, player.id));
  assert.doesNotThrow(() => env.deliver({}, player.id));
  assert.doesNotThrow(() => env.deliver({ type: 42 }, player.id));
});

test("createNote writes a v2 page, stable name, duplicate bodies and a sized card without a lease", async () => {
  const first = await createNote({ body: "# Same", x: 40, y: 50, requestEdit: true });
  const second = await createNote({ body: "# Same", x: 0, y: 0 });
  assert.equal(first.type, "noteCreated");
  assert.equal(second.type, "noteCreated");
  assert.notEqual(first.noteId, second.noteId);
  assert.equal(Object.hasOwn(first, "lease"), false,
    "independent creation opens editing through a separate peer lease");

  const page = containers.shared.pages.get(first.noteId);
  assert.equal(page.name, `jn-note-${first.noteId}`);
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
  assert.equal(card.anchors.main.kind, "main");
  assert.equal(card.anchors.main.createdBy, gm.id);

  assert.equal(first.authorId, gm.id);
  assert.equal(first.createdAt, page.system.createdAt);
  assert.equal(first.updatedAt, page.system.updatedAt);
  assert.deepEqual(first.attachment, page.system.attachment);
  assert.deepEqual(first.links, []);
  assert.equal(first.deleted, false);
  assert.equal(first.lastSave, null);

  const profile = await createNote({ layout: "profile", x: 100, y: 10 });
  assert.equal(profile.type, "noteCreated");
  const profileCard = layoutPage.system.cards[profile.noteId];
  assert.deepEqual(profileCard.autoSizeOrigin,
    initialOrigin(100, 10, "profile", profileCard.rotation));
});

test("a failed card write retains a receipt-bearing page for retry and no card", async () => {
  const before = notes().length;
  const original = layoutPage.update;
  let failures = 1;
  layoutPage.update = async function update(changes) {
    if (failures > 0 && Object.keys(changes).some(key => key.startsWith("system.cards."))) {
      failures -= 1;
      throw new Error("card failure");
    }
    return original.call(this, changes);
  };
  const requestId = "FailedCardCreate01";
  let result;
  try {
    result = await quietErrors(() => createNote({
      body: "orphan", requestId, x: 60, y: 70
    }));
  } finally {
    layoutPage.update = original;
  }
  assert.equal(result.type, "noteCreateRejected");
  assert.equal(result.reason, "invalid");
  assert.equal(notes().length, before + 1);
  const pending = notes().find(page => page.system.body === "orphan");
  assert.ok(pending);
  assert.equal(pending.flags?.[MODULE_ID]?.creationRequest?.id, requestId);
  assert.equal(layoutPage.system.cards[pending.id], undefined);

  const retry = await createNote({ body: "orphan", requestId, x: 60, y: 70 });
  assert.equal(retry.type, "noteCreated");
  assert.equal(retry.noteId, pending.id, "the retry repairs the existing receipt-bearing page");
  assert.ok(layoutPage.system.cards[pending.id], "the missing card is created on retry");
  assert.equal(notes().length, before + 1);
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

  const { result: otherUser } = await playerRequest(player2, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "other-tab"
  });
  assert.equal(otherUser.type, "noteEditDenied");
  assert.equal(otherUser.reason, "locked");
  await playerRequest(player, {
    type: "endNoteEdit", noteId: created.noteId, lease: granted.lease
  });
});

test("heartbeat acknowledges a live lease and rejects an old token locally", async () => {
  const created = await createNote({ body: "heartbeat" });
  const { result: granted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "beat-tab"
  });
  const { result: ack } = await playerRequest(player, {
    type: "noteEditHeartbeat", noteId: created.noteId, lease: granted.lease
  });
  assert.equal(ack.type, "noteEditHeartbeatAck");
  assert.equal(ack.leaseToken, granted.lease.leaseToken);
  assert.equal(ack.gmEpoch, granted.lease.gmEpoch);
  assert.ok(ack.expiresAt > Date.now());

  const oldLease = { ...granted.lease };
  await playerRequest(player, {
    type: "endNoteEdit", noteId: created.noteId, lease: granted.lease
  });
  const { result: rejected } = await playerRequest(player, {
    type: "noteEditHeartbeat", requestId: "old-beat", noteId: created.noteId, lease: oldLease
  });
  assert.equal(rejected.type, "noteEditHeartbeatRejected");
  assert.equal(rejected.leaseToken, oldLease.leaseToken);
  assert.equal(rejected.reason, "leaseLost");
});

test("preview broadcasts directNotePreview without writing the note and ignores oversize bodies", async () => {
  const created = await createNote({ body: "preview" });
  const { result: granted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "preview-tab"
  });
  const page = containers.shared.pages.get(created.noteId);
  const revision = page.system.revision;
  const mark = env.socketLog.length;
  await socket.requestWrite({
    type: "previewNoteBody", noteId: created.noteId, lease: granted.lease,
    sequence: 1, body: "live text"
  });
  assert.equal(await waitForSocket(() => env.socketLog.slice(mark)
    .some(entry => entry.message.type === "directNotePreview")), true);
  const preview = env.socketLog.slice(mark).map(entry => entry.message)
    .find(item => item.type === "directNotePreview");
  assert.equal(preview.body, "live text");
  assert.equal(preview.sequence, 1);
  assert.equal(preview.userId, player.id);
  assert.equal(page.system.revision, revision);
  assert.equal(page.system.body, "preview");

  const beforeInvalid = env.socketLog.length;
  await socket.requestWrite({
    type: "previewNoteBody", noteId: created.noteId, lease: granted.lease,
    sequence: -1, body: "older"
  });
  await socket.requestWrite({
    type: "previewNoteBody", noteId: created.noteId, lease: granted.lease,
    sequence: 2, body: "x".repeat(200001)
  });
  await sleep(20);
  assert.equal(env.socketLog.slice(beforeInvalid)
    .some(entry => entry.message.type === "directNotePreview"), false,
  "invalid previews emit no peer packet and still never write the note");
  assert.equal(page.system.revision, revision);
  assert.equal(page.system.body, "preview");
  await playerRequest(player, {
    type: "endNoteEdit", noteId: created.noteId, lease: granted.lease
  });
});

test("body save acknowledges, no-ops, rejects stale and oversize bodies, and fires one saved hook", async () => {
  const created = await createNote({ body: "start" });
  const { result: granted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "save-tab"
  });
  const lease = granted.lease;
  const page = containers.shared.pages.get(created.noteId);

  let saves = 0;
  const savedHook = Hooks.on("journalinatorNoteSaved", () => { saves++; });
  const body = "edited body";
  const first = (await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease, sequence: 1,
    baseRevision: 0, body
  })).result;
  assert.equal(first.type, "noteSaveAck");
  assert.equal(first.revision, 1);
  assert.equal(first.sequence, 1);
  assert.equal(first.bodyHash, socket.noteBodyHash(body));
  assert.equal(first.receipt.sequence, 1);
  assert.equal(page.system.body, body);
  assert.equal(page.system.revision, 1);
  assert.equal(page.system.lastSave.requestId, first.requestId);
  assert.equal(saves, 1);

  const noOp = (await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease, sequence: 2,
    baseRevision: 1, body
  })).result;
  assert.equal(noOp.type, "noteSaveAck");
  assert.equal(noOp.revision, 1);
  assert.equal(page.system.lastSave.requestId, first.requestId);
  assert.equal(saves, 1, "a no-op save does not fire the saved hook again");

  const stale = (await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease, sequence: 3,
    baseRevision: 0, body: "stale write"
  })).result;
  assert.equal(stale.type, "noteSaveRejected");
  assert.equal(stale.reason, "staleRevision");
  assert.equal(stale.revision, 1);
  assert.equal(page.system.body, body);

  const oversize = (await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease, sequence: 3,
    baseRevision: 1, body: "x".repeat(200001)
  })).result;
  assert.equal(oversize.type, "noteSaveRejected");
  assert.equal(oversize.reason, "tooLarge");
  assert.equal(page.system.revision, 1);
  Hooks.off("journalinatorNoteSaved", savedHook);
  await playerRequest(player, {
    type: "endNoteEdit", noteId: created.noteId, lease
  });
});

test("end flushes the body, releases the lease, and rejects later saves", async () => {
  const created = await createNote({ body: "end start" });
  const { result: granted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "end-tab"
  });
  const page = containers.shared.pages.get(created.noteId);
  const ended = (await playerRequest(player, {
    type: "endNoteEdit", noteId: created.noteId, lease: granted.lease,
    sequence: 1, baseRevision: 0, body: "end body"
  })).result;
  assert.equal(ended.type, "noteEditEnded");
  assert.equal(ended.saved, true);
  assert.equal(ended.released, true);
  assert.equal(ended.revision, 1);
  assert.equal(page.system.body, "end body");

  const after = (await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: granted.lease,
    sequence: 2, baseRevision: 1, body: "after end"
  })).result;
  assert.equal(after.type, "noteSaveRejected");
  assert.equal(after.reason, "leaseLost");
});

test("state request returns the authoritative body, revision and peer lease null", async () => {
  const created = await createNote({ body: "state" });
  const { result: granted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "state-tab"
  });
  const state = (await playerRequest(player, {
    type: "requestNoteEditState", noteId: created.noteId
  })).result;
  assert.equal(state.type, "noteEditState");
  assert.equal(state.partial, true);
  const entry = state.notes.find(note => note.noteId === created.noteId);
  assert.equal(entry.revision, 0);
  assert.equal(entry.deleted, false);
  assert.equal(entry.body, "state");
  assert.equal(entry.layout, "plain");
  assert.equal(entry.lease, null);
  await playerRequest(player, {
    type: "endNoteEdit", noteId: created.noteId, lease: granted.lease
  });
});

test("incompatible legacy data blocks every shared note write read-only", async () => {
  const current = await createNote({ body: "current world" });
  assert.equal(current.type, "noteCreated");
  const legacy = await createLegacyNote();
  const legacyBefore = JSON.stringify(legacy.system);
  const countBefore = notes().length;

  const blockedCreate = await createNote({ body: "blocked create" });
  assert.equal(blockedCreate.type, "noteCreateRejected");
  assert.equal(blockedCreate.reason, "incompatible");

  const { result: blockedBegin } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: current.noteId, clientSessionId: "legacy-tab"
  });
  assert.equal(blockedBegin.type, "writeRejected");
  assert.equal(blockedBegin.reason, "incompatible");

  const blockedSave = await gmRequest({
    type: "saveNoteBody", noteId: current.noteId, lease: null, sequence: 1,
    baseRevision: 0, body: "blocked"
  });
  assert.equal(blockedSave.type, "noteSaveRejected");
  assert.equal(blockedSave.reason, "leaseLost",
    "no lease is granted while the shared world is incompatible");

  const blockedAppearance = await gmRequest({
    type: "saveNoteAppearance", noteId: current.noteId, lease: null,
    layout: "plain", skin: skin()
  });
  assert.equal(blockedAppearance.type, "writeRejected");
  assert.equal(blockedAppearance.reason, "incompatible");
  assert.equal(notes().length, countBefore);
  assert.equal(JSON.stringify(legacy.system), legacyBefore, "legacy data stays byte-identical");

  await legacy.delete();
  const after = await createNote({ body: "after legacy" });
  assert.equal(after.type, "noteCreated");
  const { result: granted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: after.noteId, clientSessionId: "post-legacy-tab"
  });
  assert.equal(granted.type, "noteEditGranted");
  const saved = (await playerRequest(player, {
    type: "saveNoteBody", noteId: after.noteId, lease: granted.lease,
    sequence: 1, baseRevision: 0, body: "current world works"
  })).result;
  assert.equal(saved.type, "noteSaveAck");
  await playerRequest(player, {
    type: "endNoteEdit", noteId: after.noteId, lease: granted.lease
  });
});

test("noteCreated carries enough state for a non-GM creator to render at once with no lease", async () => {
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

test("journalinatorNoteCreated fires once per create and never on a failed card", async () => {
  const events = [];
  const hookId = Hooks.on("journalinatorNoteCreated", payload => events.push(payload));
  try {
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

    const before = events.length;
    const original = layoutPage.update;
    let failed = false;
    layoutPage.update = async function update(changes) {
      if (!failed && Object.keys(changes).some(key => key.startsWith("system.cards."))) {
        failed = true;
        throw new Error("card failure");
      }
      return original.call(this, changes);
    };
    try {
      const rejected = await quietErrors(() => createNote({ body: "hook failure" }));
      assert.equal(rejected.type, "noteCreateRejected");
    } finally {
      layoutPage.update = original;
    }
    assert.equal(events.length, before);
  } finally {
    Hooks.off("journalinatorNoteCreated", hookId);
  }
});

test("a repeated create request returns the first note instead of creating twice", async () => {
  const requestId = "RepeatedCreate01";
  const first = await createNote({ body: "create once", requestId, x: 120, y: 140 });
  assert.equal(first.type, "noteCreated");
  const count = notes().length;
  const second = await createNote({ body: "create once", requestId, x: 120, y: 140 });
  assert.equal(second.type, "noteCreated");
  assert.equal(second.noteId, first.noteId);
  assert.equal(notes().length, count);
});
