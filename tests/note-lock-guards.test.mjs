import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Hooks, JournalEntryPage, installFoundry, makeContainers, makeUser
} from "./fake-foundry.mjs";

const MODULE_ID = "fvtt-journalinator";
const NOTE_TYPE = `${MODULE_ID}.note`;

const gm = makeUser("GMuser0000000001", { isGM: true, name: "GM" });
const gm2 = makeUser("GMuser0000000002", { isGM: true, name: "GM Two", active: false });
const player = makeUser("Player0000000001", { name: "Player One" });
const player2 = makeUser("Player0000000002", { name: "Player Two" });

const env = installFoundry({ user: gm, users: [gm, gm2, player, player2] });
const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
const socket = await import("../scripts/socket.mjs");
const { readLinks } = await import("../scripts/board/link-store.mjs");
const edit = await import("../scripts/edit-session.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { t } = await import("../scripts/i18n.mjs");
const { reconcileDirectPermissions } = await import("../scripts/store/direct-permissions.mjs");
const { readDirectOutbox } = await import("../scripts/store/private-store/direct-transfers.mjs");

containers.private.ownership = { default: 0 };
await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", true);
assert.equal((await reconcileDirectPermissions()).ok, true);
edit.initializeAuthority();
assert.deepEqual((await privateStore.provisionEligible()).failures, []);

socket.registerSocket();

const layoutPage = containers.shared.pages.get(containers.ids.layoutPage);

const skin = () => ({
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
});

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

async function gmRequest(message, options = { timeoutMs: 2000 }) {
  setUser(gm);
  return socket.requestEditReply(message, options);
}

async function createNote(fields = {}) {
  const reply = await gmRequest({
    type: "createNote", body: "", layout: "plain", skin: skin(), x: 0, y: 0, ...fields
  });
  assert.equal(reply.type, "noteCreated", JSON.stringify(reply));
  return reply;
}

async function gmWrite(message) {
  setUser(gm);
  return socket.requestWrite(message);
}

async function playerRequest(user, message, { timeoutMs = 2000 } = {}) {
  setUser(user);
  const result = await socket.requestEditReply(message, { timeoutMs });
  return { result, replies: [], sent: message };
}

/** Runs one local player write and reports any user-facing rejection notices. */
async function playerWrite(user, message) {
  setUser(user);
  const start = env.notifications.length;
  await socket.requestWrite(message);
  return env.notifications.slice(start)
    .map(([level, text]) => ({ type: level === "warn" ? "writeRejected" : level, reason: text }));
}

function outboxState(user) {
  const binding = privateStore.provisioningRegistry()[user.id];
  const page = binding?.outboxPageId
    ? game.journal.get(game.settings.get("fvtt-journalinator", "containerIds").private)
      ?.pages?.get?.(binding.outboxPageId) ?? null
    : null;
  return readDirectOutbox(page);
}

function grant(noteId, user = player, session = "lock-tab") {
  return edit.grantLease({
    noteId,
    userId: user.id,
    userName: user.name,
    userColor: user.color,
    clientSessionId: session,
    requestId: "lock-request",
    revision: 0
  });
}

function release(noteId) {
  const lease = edit.leaseFor(noteId);
  if (lease) edit.releaseLease(lease, "test-cleanup");
}

function snapshot() {
  return JSON.stringify({
    pages: [...containers.shared.pages.values()].map(page => ({
      id: page.id, type: page.type, system: page.system
    })),
    layout: layoutPage.system
  });
}

function noteCount() {
  return [...containers.shared.pages.values()].filter(page => page.type === NOTE_TYPE).length;
}

function warnings() {
  return env.notifications.filter(entry => entry[0] === "warn").length;
}

async function expectRejected(fn) {
  const before = warnings();
  await fn();
  assert.ok(warnings() > before, "expected a user-facing rejection");
}

function seedCardFields(noteId, fields) {
  const changes = {};
  for (const [key, value] of Object.entries(fields)) {
    changes[`system.cards.${noteId}.${key}`] = value;
  }
  return layoutPage.update(changes);
}

test("any live lease blocks every GM structural/pin/route mutation without writes", async () => {
  edit.initializeAuthority();
  const a = await createNote({ body: "A", x: 10, y: 10 });
  const b = await createNote({ body: "B", x: 300, y: 10 });
  const c = await createNote({ body: "C", x: 600, y: 10 });

  const linkId = "LinkLock00000001";
  await seedCardFields(a.noteId, {
    anchors: {
      main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id },
      minor000000000001: { kind: "minor", x: 0.5, y: 1, createdBy: gm.id }
    }
  });
  await containers.shared.pages.get(a.noteId).update({
    "system.links": [{
      id: linkId, targetId: b.noteId, label: "", direction: "one", color: "",
      lineStyle: "solid", origin: "drawn", edited: false, createdBy: gm.id,
      sourceAnchorId: "", targetAnchorId: "",
      routeAnchors: [{ noteId: c.noteId, anchorId: "main" }],
      pins: [{ x: 120, y: 80 }]
    }]
  });
  await layoutPage.update({
    "system.pins.freepin00000001": { noteId: "", x: 50, y: 50, isDefault: false },
    "system.pins.attachedpin00001": { noteId: a.noteId, x: 0.5, y: 0.5, isDefault: false }
  });
  await gmWrite({
    type: "addLabel", noteId: a.noteId, stamp: "sun-shield", x: 0, y: 0
  });
  const labelId = Object.keys(layoutPage.system.labels).find(id =>
    layoutPage.system.labels[id].noteId === a.noteId);

  const before = snapshot();
  const lease = grant(a.noteId);
  assert.ok(lease.lease);
  const blocked = [
    ["moveCard", () => gmWrite({ type: "moveCard", noteId: a.noteId, x: 999, y: 999 })],
    ["setCardPorts", () => gmWrite({ type: "setCardPorts", noteId: a.noteId, ports: ["left"] })],
    ["setCardSizing", () => gmWrite({
      type: "setCardSizing", noteId: a.noteId,
      sizing: { mode: "manual", width: 320, minHeight: 200 }
    })],
    ["setNoteAttachment", () => gmWrite({
      type: "setNoteAttachment", noteIds: [a.noteId],
      fields: { pinStyle: "brass" }
    })],
    ["addLabel", () => gmWrite({
      type: "addLabel", noteId: a.noteId, stamp: "compass", x: 5, y: 5
    })],
    ["updateLabel", () => gmWrite({ type: "updateLabel", labelId, text: "changed" })],
    ["removeLabel", () => gmWrite({ type: "removeLabel", labelId })],
    ["boardPinAction connect", () => gmWrite({
      type: "boardPinAction",
      action: { type: "connect", source: "p:freepin00000001", target: "p:attachedpin00001" }
    })],
    ["boardPinAction delete", () => gmWrite({
      type: "boardPinAction", action: { type: "delete", ref: "p:attachedpin00001" }
    })],
    ["addCardAnchor", () => gmWrite({
      type: "addCardAnchor", noteId: a.noteId, kind: "minor", x: 0.5, y: 1
    })],
    ["moveCardAnchor", () => gmWrite({
      type: "moveCardAnchor", noteId: a.noteId, anchorId: "minor000000000001", x: 0.4, y: 1
    })],
    ["removeCardAnchor", () => gmWrite({
      type: "removeCardAnchor", noteId: a.noteId, anchorId: "minor000000000001"
    })],
    ["createLink", () => gmWrite({
      type: "createLink", sourceId: a.noteId, targetId: c.noteId
    })],
    ["updateLink", () => gmWrite({
      type: "updateLink", noteId: a.noteId, linkId, fields: { label: "edited" }
    })],
    ["deleteLink", () => gmWrite({ type: "deleteLink", noteId: a.noteId, linkId })],
    ["routeNoteOnLink route", () => gmWrite({
      type: "routeNoteOnLink", sourceId: a.noteId, noteId: c.noteId, linkId, mode: "route"
    })],
    ["routeNoteOnLink split", () => gmWrite({
      type: "routeNoteOnLink", sourceId: a.noteId, noteId: c.noteId, linkId, mode: "split"
    })],
    ["clearThreadPins", () => gmWrite({
      type: "clearThreadPins", noteId: a.noteId, linkId
    })],
    ["detachRouteNote", () => gmWrite({
      type: "detachRouteNote", sourceId: a.noteId, noteId: c.noteId, linkId
    })],
    ["deleteNote", () => gmWrite({ type: "deleteNote", noteId: a.noteId })]
  ];

  try {
    for (const [label, run] of blocked) {
      await run();
      assert.equal(snapshot(), before, `${label} must not write`);
    }
  } finally {
    release(a.noteId);
  }
});

test("a hub main pin remains enabled with an incoming link", async () => {
  edit.initializeAuthority();
  const hub=await createNote({body:"pin hub",x:100,y:100});
  const source=await createNote({body:"pin source",x:400,y:100});
  await gmWrite({type:"createLink",sourceId:source.noteId,targetId:hub.noteId,
    sourcePoint:{x:1,y:0.5},targetAnchorId:"main"});
  const before=snapshot();
  await gmWrite({type:"setMainPinEnabled",noteId:hub.noteId,enabled:false});
  assert.equal(snapshot(),before);
  assert.equal(containers.shared.pages.get(hub.noteId).system.attachment.mainPinEnabled,true);
  assert.equal(readLinks(containers.shared.pages.get(source.noteId))[0].targetAnchorId,"main");
});

test("sendSharedToPrivate refuses incompatible shared worlds without a transfer or private write", async () => {
  edit.initializeAuthority();
  const current = await createNote({ body: "transfer source", x: 10, y: 10 });
  await privateStore.createFor(gm);
  const legacy = await JournalEntryPage.create({
    name: "legacy-transfer-note", type: NOTE_TYPE,
    system: { schemaVersion: 1, body: "legacy body", revision: 0 }
  }, { parent: containers.shared });
  const legacyBefore = JSON.stringify(legacy.system);
  const workspaceBefore = privateStore.flags(privateStore.findActive(gm.id)).workspace;
  const offerCount = Object.keys(outboxState(player).offers).length;
  const recipientPage = privateStore.activeFor(player2.id);
  const recipientNotes = JSON.stringify(privateStore.read(recipientPage).notes);
  try {
    await expectRejected(() => gmWrite({
      type: "sendSharedToPrivate", toUserId: gm.id, noteIds: [current.noteId]
    }));
    assert.equal(privateStore.flags(privateStore.findActive(gm.id)).workspace, workspaceBefore,
      "a self-copy performs no private workspace write");
    assert.equal(JSON.stringify(legacy.system), legacyBefore, "legacy data stays byte-identical");

    setUser(player);
    const refused = await socket.requestEditReply({
      type: "sendSharedToPrivate", toUserId: player2.id, noteIds: [current.noteId],
      operationId: "IncompatibleOffer01"
    });
    assert.equal(refused.type, "privateTransferRejected");
    assert.equal(refused.reason, "incompatible");
    assert.equal(Object.keys(outboxState(player).offers).length, offerCount,
      "no outbox offer is built for another user");
    assert.equal(JSON.stringify(privateStore.read(recipientPage).notes), recipientNotes);
  } finally {
    await legacy.delete();
  }
  setUser(player);
  const after = await socket.requestEditReply({
    type: "sendSharedToPrivate", toUserId: player2.id, noteIds: [current.noteId],
    operationId: "IncompatibleOffer01"
  });
  assert.equal(after.type, "privateTransferApplied");
  assert.equal(Object.keys(outboxState(player).offers).length, offerCount + 1,
    "the same request works again once the shared world is current");
});

test("the lease holder can save body/appearance but cannot move, resize or pin", async () => {
  edit.initializeAuthority();
  const created = await createNote({ body: "holder body", x: 20, y: 30 });
  const page = containers.shared.pages.get(created.noteId);

  const { result: granted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "holder-tab"
  });
  assert.equal(granted.type, "noteEditGranted");

  const saved = await playerRequest(player, {
    type: "saveNoteBody", noteId: created.noteId, lease: granted.lease,
    sequence: 1, baseRevision: 0, body: "holder edit"
  });
  assert.equal(saved.result.type, "noteSaveAck");
  assert.equal(page.system.body, "holder edit");

  const appearance = await playerRequest(player, {
    type: "saveNoteAppearance", noteId: created.noteId, lease: granted.lease,
    layout: "profile", skin: { ...skin(), paper: "parchment" }
  });
  assert.equal(appearance.result.type, "noteAppearanceAck");

  const before = snapshot();
  for (const action of [
    { type: "moveCard", noteId: created.noteId, x: 500, y: 500 },
    { type: "setCardSizing", noteId: created.noteId,
      sizing: { mode: "manual", width: 400, minHeight: 300 } },
    { type: "addCardAnchor", noteId: created.noteId, kind: "minor", x: 0.5, y: 1 }
  ]) {
    const rejected = await playerWrite(player, action);
    assert.equal(snapshot(), before, `${action.type} must be rejected without writes`);
    if (rejected.length) {
      assert.equal(rejected.some(item => item.reason.includes(t("JN.Socket.LockedByOther"))), true,
        `${action.type} reports the lock when it warns`);
    }
  }

  const { result: ended } = await playerRequest(player, {
    type: "endNoteEdit", noteId: created.noteId, lease: granted.lease
  });
  assert.equal(ended.type, "noteEditEnded");
  assert.equal(ended.released, true);
});

test("free pins and unrelated notes stay usable while another note is leased", async () => {
  edit.initializeAuthority();
  const locked = await createNote({ body: "locked", x: 0, y: 0 });
  const free = await createNote({ body: "free", x: 400, y: 0 });
  const lease = grant(locked.noteId);
  assert.ok(lease.lease);

  const freeBefore = { ...layoutPage.system.cards[free.noteId].autoSizeOrigin };
  await gmWrite({ type: "moveCard", noteId: free.noteId, x: 450, y: 30 });
  assert.equal(layoutPage.system.cards[free.noteId].x, 450);
  assert.equal(layoutPage.system.cards[free.noteId].y, 30);
  assert.equal(layoutPage.system.cards[free.noteId].autoSizeOrigin.x,
    freeBefore.x + 50);
  assert.equal(layoutPage.system.cards[free.noteId].autoSizeOrigin.y,
    freeBefore.y + 30);

  await gmWrite({
    type: "boardPinAction", action: { type: "add", noteId: "", x: 700, y: 700 }
  });
  const pinId = Object.keys(layoutPage.system.pins)
    .find(id => layoutPage.system.pins[id].noteId === "" && layoutPage.system.pins[id].x === 700);
  assert.ok(pinId, "free pin was added");

  await gmWrite({
    type: "boardPinAction",
    action: { type: "move", ref: `p:${pinId}`, noteId: "", x: 750, y: 725 }
  });
  assert.equal(layoutPage.system.pins[pinId].x, 750);

  await gmWrite({
    type: "boardPinAction", action: { type: "delete", ref: `p:${pinId}` }
  });
  assert.equal(layoutPage.system.pins[pinId], undefined);

  // The locked card itself never moved.
  assert.equal(layoutPage.system.cards[locked.noteId].x, 0);
  release(locked.noteId);
});

test("group move/delete rejects the whole selection while one note is leased", async () => {
  edit.initializeAuthority();
  const a = await createNote({ body: "group A", x: 10, y: 10 });
  const b = await createNote({ body: "group B", x: 300, y: 10 });
  const c = await createNote({ body: "group C", x: 600, y: 10 });
  const lease = grant(a.noteId);
  assert.ok(lease.lease);

  const before = snapshot();
  await expectRejected(() => gmWrite({
    type: "moveCards",
    moves: [{ noteId: a.noteId, x: 50, y: 50 }, { noteId: b.noteId, x: 350, y: 50 }]
  }));
  assert.equal(snapshot(), before);

  await expectRejected(() => gmWrite({
    type: "deleteNotes", noteIds: [a.noteId, b.noteId]
  }));
  assert.equal(snapshot(), before);
  assert.equal(containers.shared.pages.get(a.noteId).system.deleted, null);
  assert.equal(containers.shared.pages.get(b.noteId).system.deleted, null);

  release(a.noteId);
  await gmWrite({
    type: "moveCards",
    moves: [{ noteId: a.noteId, x: 80, y: 80 }, { noteId: b.noteId, x: 380, y: 80 }]
  });
  assert.equal(layoutPage.system.cards[a.noteId].x, 80);
  assert.equal(layoutPage.system.cards[b.noteId].x, 380);

  await gmWrite({ type: "deleteNotes", noteIds: [a.noteId, b.noteId] });
  assert.ok(containers.shared.pages.get(a.noteId).system.deleted);
  assert.ok(containers.shared.pages.get(b.noteId).system.deleted);
  assert.equal(layoutPage.system.cards[a.noteId], undefined);
  assert.equal(layoutPage.system.cards[b.noteId], undefined);
  assert.ok(layoutPage.system.cards[c.noteId], "unselected note keeps its card");
});

test("a failed group delete reports applied and failed notes without rolling back and retry completes", async () => {
  edit.initializeAuthority();
  const a = await createNote({ body: "rollback A", x: 10, y: 10 });
  const b = await createNote({ body: "rollback B", x: 300, y: 10 });
  const link = {
    id: "LinkRollback0001", targetId: b.noteId, label: "", direction: "one",
    color: "", lineStyle: "solid", origin: "drawn", edited: false, createdBy: gm.id,
    sourceAnchorId: "", targetAnchorId: "",
    routeAnchors: [{ noteId: b.noteId, anchorId: "main" }]
  };
  await containers.shared.pages.get(a.noteId).update({ "system.links": [link] });
  const pageB = containers.shared.pages.get(b.noteId);
  const original = pageB.update;
  pageB.update = async () => { throw new Error("forced write failure"); };
  let outcome;
  try {
    const originalError = console.error;
    console.error = () => {};
    try {
      outcome = await gmRequest({ type: "deleteNotes", noteIds: [a.noteId, b.noteId],
        undoId: "UndoGroupDelete001" });
    } finally {
      console.error = originalError;
    }
  } finally {
    pageB.update = original;
  }
  assert.equal(outcome.type, "noteDeletePartial");
  assert.deepEqual(outcome.applied, [a.noteId]);
  assert.deepEqual(outcome.failed.map(entry => entry.noteId), [b.noteId]);
  assert.ok(containers.shared.pages.get(a.noteId).system.deleted,
    "the first note stays trashed instead of rolling back");
  assert.equal(containers.shared.pages.get(b.noteId).system.deleted, null,
    "the failed note remains live");
  assert.equal(layoutPage.system.cards[a.noteId], undefined);
  assert.ok(layoutPage.system.cards[b.noteId], "the failed note keeps its card for retry");
  assert.deepEqual(readLinks(containers.shared.pages.get(a.noteId))[0].routeAnchors, [
    { noteId: b.noteId, anchorId: "main" }
  ], "direct trash never rewrites stored route arrays");

  const retry = await gmRequest({ type: "deleteNotes", noteIds: [a.noteId, b.noteId],
    undoId: "UndoGroupDelete002" });
  assert.ok(["noteDeleteApplied", "noteDeletePartial"].includes(retry.type));
  assert.ok(containers.shared.pages.get(b.noteId).system.deleted);
  assert.equal(layoutPage.system.cards[b.noteId], undefined);
  assert.equal(layoutPage.system.cards[a.noteId], undefined);
});

test("the same group succeeds after the lease expires", async () => {
  edit.initializeAuthority();
  const a = await createNote({ body: "expiry A", x: 10, y: 10 });
  const b = await createNote({ body: "expiry B", x: 300, y: 10 });
  grant(a.noteId);
  const before = snapshot();

  await expectRejected(() => gmWrite({
    type: "moveCards", moves: [{ noteId: a.noteId, x: 40, y: 40 }, { noteId: b.noteId, x: 340, y: 40 }]
  }));
  assert.equal(snapshot(), before);

  edit.expireLeases(Date.now() + edit.LEASE_MS + 1);
  await gmWrite({
    type: "moveCards", moves: [{ noteId: a.noteId, x: 40, y: 40 }, { noteId: b.noteId, x: 340, y: 40 }]
  });
  assert.equal(layoutPage.system.cards[a.noteId].x, 40);
  assert.equal(layoutPage.system.cards[b.noteId].x, 340);
});

test("incompatible data blocks structural writes but lease close commands still work", async () => {
  edit.initializeAuthority();
  const created = await createNote({ body: "still current", x: 20, y: 20 });
  const { result: granted } = await playerRequest(player, {
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "incompatible-tab"
  });
  assert.equal(granted.type, "noteEditGranted");

  const legacy = await JournalEntryPage.create({
    name: "legacy-note", type: NOTE_TYPE,
    system: { schemaVersion: 1, body: "legacy body", revision: 0 }
  }, { parent: containers.shared });
  const legacyBefore = JSON.stringify(legacy.system);
  const pageBefore = JSON.stringify(containers.shared.pages.get(created.noteId).system);
  const cardBefore = JSON.stringify(layoutPage.system.cards[created.noteId]);
  const pinsBefore = JSON.stringify(layoutPage.system.pins);

  try {
    for (const action of [
      { type: "moveCard", noteId: created.noteId, x: 900, y: 900 },
      { type: "deleteNote", noteId: created.noteId },
      { type: "boardPinAction", action: { type: "add", noteId: created.noteId, x: 0.5, y: 0.5 } },
      { type: "setCardSizing", noteId: created.noteId,
        sizing: { mode: "manual", width: 300, minHeight: 200 } }
    ]) {
      const reply = await gmRequest(action);
      assert.notEqual(reply?.ok, true, `${action.type} is refused while data is incompatible`);
      assert.ok(!String(reply?.type ?? "").endsWith("Applied"),
        `${action.type} reports a refusal: ${JSON.stringify(reply)}`);
    }

    assert.equal(JSON.stringify(legacy.system), legacyBefore, "legacy data stays byte-identical");
    assert.equal(JSON.stringify(containers.shared.pages.get(created.noteId).system), pageBefore);
    assert.equal(JSON.stringify(layoutPage.system.cards[created.noteId]), cardBefore);
    assert.equal(JSON.stringify(layoutPage.system.pins), pinsBefore);

    // Closing the already-open session is allowed even though the world is read-only.
    const { result: ended } = await playerRequest(player, {
      type: "endNoteEdit", noteId: created.noteId, lease: granted.lease
    });
    assert.equal(ended.type, "noteEditEnded");
    assert.equal(ended.released, true);

    // Force-unlock and state reads stay explicit refusals/reads without writing.
    const state = await gmRequest({ type: "requestNoteEditState", noteId: created.noteId });
    assert.equal(state.type, "noteEditState");
    const forced = await gmRequest({ type: "forceUnlockNote", noteId: created.noteId });
    assert.equal(forced.type, "noteEditDenied");
    assert.equal(forced.reason, "unsupportedDirect");
  } finally {
    await legacy.delete();
  }
  await gmWrite({ type: "moveCard", noteId: created.noteId, x: 70, y: 70 });
  assert.equal(layoutPage.system.cards[created.noteId].x, 70);
});

test("thread hooks fire once per new relationship and direct mode keeps permanent deletion unavailable", async () => {
  edit.initializeAuthority();
  const a = await createNote({ body: "hook A", x: 0, y: 0 });
  const b = await createNote({ body: "hook B", x: 300, y: 0 });
  const c = await createNote({ body: "hook C", x: 600, y: 0 });

  const threads = [];
  const threadHook = Hooks.on("journalinatorThreadCreated", payload => threads.push(payload));

  await gmWrite({ type: "createLink", sourceId: a.noteId, targetId: b.noteId });
  assert.equal(threads.length, 1);
  assert.deepEqual(threads[0], {
    noteId: a.noteId, linkId: threads[0].linkId, targetId: b.noteId,
    authorId: gm.id, kind: "note-link", board: false
  });
  assert.ok(threads[0].linkId);
  const originalLink = readLinks(containers.shared.pages.get(a.noteId))
    .find(link => link.targetId === b.noteId);

  // Repeating the same relationship is an update/no-op, not a new thread.
  await gmWrite({ type: "createLink", sourceId: a.noteId, targetId: b.noteId });
  assert.equal(threads.length, 1);

  // A route split commits two replacement links.
  await gmWrite({
    type: "routeNoteOnLink", sourceId: a.noteId, noteId: c.noteId,
    linkId: originalLink.id, mode: "split"
  });
  assert.equal(threads.length, 3);
  const replacements = threads.slice(1);
  assert.ok(replacements.every(event => event.replacesLinkId === originalLink.id));
  assert.deepEqual(replacements.map(event => [event.noteId, event.targetId]), [
    [a.noteId, c.noteId], [c.noteId, b.noteId]
  ]);

  const pinsBefore = new Set(Object.keys(layoutPage.system.pins));
  await gmWrite({
    type: "boardPinAction", action: { type: "add", noteId: "", x: 800, y: 900 }
  });
  await gmWrite({
    type: "boardPinAction", action: { type: "add", noteId: "", x: 850, y: 900 }
  });
  const pinIds = Object.keys(layoutPage.system.pins)
    .filter(id => !pinsBefore.has(id));
  assert.equal(pinIds.length, 2);
  await gmWrite({
    type: "boardPinAction",
    action: { type: "connect", source: `p:${pinIds[0]}`, target: `p:${pinIds[1]}` }
  });
  assert.equal(threads.length, 4);
  assert.equal(threads[3].kind, "pin-link");
  assert.equal(threads[3].board, true);
  assert.equal(threads[3].noteId, "");
  assert.equal(threads[3].targetId, "");
  assert.ok(threads[3].linkId);

  // A duplicate pin connection is a no-op and must not fire again.
  await gmWrite({
    type: "boardPinAction",
    action: { type: "connect", source: `p:${pinIds[0]}`, target: `p:${pinIds[1]}` }
  });
  assert.equal(threads.length, 4);

  const deleted = [];
  const deleteHook = Hooks.on("journalinatorNotesPermanentlyDeleted", payload => deleted.push(payload));
  await gmWrite({ type: "deleteNotes", noteIds: [a.noteId, b.noteId],
    undoId: "UndoHookDelete0001" });
  const refused = await gmRequest({ type: "emptyTrash" });
  assert.equal(refused.type, "writeRejected");
  assert.equal(refused.reason, "unsupportedDirect");
  assert.equal(deleted.length, 0,
    "independent mode has no permanent-deletion relay hook");
  assert.ok(containers.shared.pages.get(a.noteId).system.deleted,
    "soft-deleted notes remain recoverable in the trash");
  assert.ok(containers.shared.pages.get(b.noteId).system.deleted);

  Hooks.off("journalinatorThreadCreated", threadHook);
  Hooks.off("journalinatorNotesPermanentlyDeleted", deleteHook);
  void c;
});

test("incidental anchor cleanup skips a leased note and defers it until unlock", async () => {
  edit.initializeAuthority();
  const a = await createNote({ body: "cleanup A", x: 10, y: 10 });
  const b = await createNote({ body: "cleanup B", x: 300, y: 10 });
  const c = await createNote({ body: "cleanup C", x: 600, y: 10 });

  // Two links to B: the second createLink is an update, which is the path that runs cleanup.
  await gmWrite({
    type: "createLink", sourceId: a.noteId, targetId: b.noteId,
    sourceAnchorId: "main", targetAnchorId: "main"
  });

  // C has an unreferenced minor anchor and a legacy point-only link that cleanup would normally
  // prune/promote. Both must survive untouched while C is leased.
  const staleAnchor = "stale000000000001";
  await seedCardFields(c.noteId, {
    anchors: {
      main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id },
      [staleAnchor]: { kind: "minor", x: 1, y: 1, createdBy: gm.id }
    }
  });
  await containers.shared.pages.get(c.noteId).update({
    "system.links": [{
      id: "LinkLockedClean01", targetId: b.noteId, label: "", direction: "one", color: "",
      lineStyle: "solid", origin: "drawn", edited: false, createdBy: gm.id,
      sourcePoint: { x: 0, y: 0.5 }, targetPoint: { x: 0, y: 0.5 }
    }]
  });
  const cLinksBefore = JSON.stringify(readLinks(containers.shared.pages.get(c.noteId)));
  const cCardBefore = JSON.stringify(layoutPage.system.cards[c.noteId]);

  const lease = grant(c.noteId);
  assert.ok(lease.lease);

  await gmWrite({
    type: "createLink", sourceId: a.noteId, targetId: b.noteId,
    sourceAnchorId: "main", targetAnchorId: "main"
  });

  // A's relationship update commits, while the locked note is byte-identical.
  const aLink = readLinks(containers.shared.pages.get(a.noteId))
    .find(link => link.targetId === b.noteId);
  assert.ok(aLink);
  assert.equal(aLink.edited, true, "the A to B update commits");
  assert.equal(aLink.sourceAnchorId, "main");
  assert.equal(JSON.stringify(readLinks(containers.shared.pages.get(c.noteId))), cLinksBefore,
    "the leased note's links are not rewritten");
  assert.equal(JSON.stringify(layoutPage.system.cards[c.noteId]), cCardBefore,
    "the leased note's stale anchor is not pruned");

  release(c.noteId);

  // Once unlocked, an explicit cleanup performs the deferred legacy-endpoint promotion (which
  // adds the anchor to C's card that the locked pass had to skip).
  await gmWrite({ type: "normalizePins" });
  const cleaned = readLinks(containers.shared.pages.get(c.noteId))
    .find(link => link.id === "LinkLockedClean01");
  assert.ok(cleaned);
  assert.ok(cleaned.sourceAnchorId, "the deferred legacy endpoint is promoted after unlock");
  assert.ok(
    Object.keys(layoutPage.system.cards[c.noteId].anchors).length >
      Object.keys(JSON.parse(cCardBefore).anchors).length,
    "the promoted endpoint anchor is created after unlock"
  );
});

test("moving an anchor respects its note lease and writes only keyed anchor fields", async () => {
  edit.initializeAuthority();
  const a = await createNote({ body: "anchor A", x: 10, y: 10 });
  const b = await createNote({ body: "anchor B", x: 400, y: 10 });
  await seedCardFields(a.noteId, {
    anchors: {
      main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id },
      minor000000000001: { kind: "minor", x: 0.5, y: 1, createdBy: gm.id }
    }
  });
  await seedCardFields(b.noteId, {
    anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } }
  });
  const link = {
    id: "AnchorGuard000001", targetId: b.noteId, label: "", direction: "one",
    color: "", lineStyle: "solid", origin: "drawn", edited: false, createdBy: gm.id,
    sourceAnchorId: "minor000000000001", targetAnchorId: "main",
    sourcePoint: { x: 0.5, y: 1 }, targetPoint: { x: 0.5, y: 0 }
  };
  const pageA = containers.shared.pages.get(a.noteId);
  const pageB = containers.shared.pages.get(b.noteId);
  await pageA.update({ "system.links": [link] });
  await pageB.update({
    "system.links": [{
      ...link, id: "AnchorGuard000002", targetId: a.noteId,
      sourceAnchorId: "main", targetAnchorId: "minor000000000001",
      sourcePoint: { x: 0.5, y: 0 }, targetPoint: { x: 0.5, y: 1 }
    }]
  });
  const anchorsBefore = structuredClone(layoutPage.system.cards[a.noteId].anchors);
  const linksBefore = structuredClone(readLinks(pageA));
  const bLinksBefore = structuredClone(readLinks(pageB));

  const lease = grant(a.noteId, player);
  assert.ok(lease.lease);
  await gmWrite({
    type: "moveCardAnchor", noteId: a.noteId, anchorId: "minor000000000001", x: 0.2, y: 1
  });
  assert.deepEqual(layoutPage.system.cards[a.noteId].anchors, anchorsBefore,
    "a leased note blocks its own anchor move");
  release(a.noteId);

  const originalUpdate = pageB.update;
  pageB.update = async () => { throw new Error("forced page failure"); };
  try {
    await gmWrite({
      type: "moveCardAnchor", noteId: a.noteId, anchorId: "minor000000000001", x: 0.2, y: 1
    });
  } finally {
    pageB.update = originalUpdate;
  }
  assert.equal(layoutPage.system.cards[a.noteId].anchors.minor000000000001.x, 0.2,
    "the keyed anchor coordinate moves");
  assert.deepEqual(readLinks(pageA), linksBefore,
    "anchor ids stay stable so linked notes are never rewritten");
  assert.deepEqual(readLinks(pageB), bLinksBefore);
});

test("setNoteAttachment reports a later page failure partially without rolling back earlier fields", async () => {
  edit.initializeAuthority();
  const a = await createNote({ body: "attachment A", x: 10, y: 10 });
  const b = await createNote({ body: "attachment B", x: 400, y: 10 });
  const pageA = containers.shared.pages.get(a.noteId);
  const pageB = containers.shared.pages.get(b.noteId);
  const beforeB = structuredClone(pageB.system.attachment);
  const originalUpdate = pageB.update;
  pageB.update = async () => { throw new Error("forced attachment failure"); };
  let result;
  const originalError = console.error;
  console.error = () => {};
  try {
    result = await gmRequest({
      type: "setNoteAttachment", noteIds: [a.noteId, b.noteId], fields: { pinStyle: "brass" }
    });
  } finally {
    pageB.update = originalUpdate;
    console.error = originalError;
  }
  assert.equal(result.type, "noteAttachmentPartial");
  assert.equal(result.partial, true);
  assert.deepEqual(result.applied, [a.noteId]);
  assert.deepEqual(result.failed.map(entry => entry.noteId), [b.noteId]);
  assert.equal(pageA.system.attachment.pinStyle, "brass",
    "the applied field remains durable rather than rolling back");
  assert.deepEqual(pageB.system.attachment, beforeB);
});

test("retired main-pin disable and pin undo commands are refused without a layout change", async () => {
  edit.initializeAuthority();
  const hub = await createNote({ body: "undo hub", x: 100, y: 100 });
  const before = snapshot();
  const undoId = "UndoPinScope0000001";
  setUser(gm);
  const disable = await socket.requestEditReply({
    type: "setMainPinEnabled", noteId: hub.noteId, enabled: false, undoId
  });
  assert.equal(disable.reason, "unsupportedDirect");
  const playerAttempt = await playerRequest(player, { type: "undoPinChange", undoId });
  assert.equal(playerAttempt.result.reason, "unsupportedDirect");
  const gmAttempt = await gmRequest({ type: "undoPinChange", undoId });
  assert.equal(gmAttempt.reason, "unsupportedDirect");
  assert.equal(snapshot(), before);
});

test("pin conversion rolls back the rewired pin link and new pin on failure", async () => {
  edit.initializeAuthority();
  const a = await createNote({ body: "convert A", x: 10, y: 10 });
  const b = await createNote({ body: "convert B", x: 400, y: 10 });
  await seedCardFields(a.noteId, {
    anchors: {
      main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id },
      minor000000000002: { kind: "minor", x: 0.5, y: 1, createdBy: gm.id }
    }
  });
  const pageB = containers.shared.pages.get(b.noteId);
  await pageB.update({
    "system.links": [{
      id: "ConvertLink000001", targetId: a.noteId, label: "", direction: "one",
      color: "", lineStyle: "solid", origin: "drawn", edited: false, createdBy: gm.id,
      sourceAnchorId: "main", targetAnchorId: "minor000000000002",
      sourcePoint: { x: 0.5, y: 0 }, targetPoint: { x: 0.5, y: 1 }
    }]
  });
  await layoutPage.update({
    "system.pinLinks.convertLinkEdge": {
      source: `n:${a.noteId}:minor000000000002`, target: "p:freeConvertPin",
      color: "#6b5137", material: "thread", thickness: 1, slack: 1,
      pattern: "solid", ends: "none"
    },
    "system.pins.freeConvertPin": { noteId: "", x: 700, y: 300, isDefault: false }
  });
  const anchorsBefore = structuredClone(layoutPage.system.cards[a.noteId].anchors);
  const pinsBefore = structuredClone(layoutPage.system.pins ?? {});
  const pinLinksBefore = structuredClone(layoutPage.system.pinLinks ?? {});
  const linksBefore = structuredClone(readLinks(pageB));

  const originalUpdate = pageB.update;
  pageB.update = async () => { throw new Error("forced conversion failure"); };
  const originalError = console.error;
  console.error = () => {};
  try {
    await gmWrite({
      type: "boardPinAction",
      action: { type: "move", ref: "n:" + a.noteId + ":minor000000000002", noteId: "", x: 800, y: 400 }
    });
  } finally {
    pageB.update = originalUpdate;
    console.error = originalError;
  }
  assert.deepEqual(layoutPage.system.cards[a.noteId].anchors, anchorsBefore,
    "the converted anchor is restored");
  assert.deepEqual(layoutPage.system.pins ?? {}, pinsBefore, "the new board pin is removed");
  assert.deepEqual(layoutPage.system.pinLinks ?? {}, pinLinksBefore,
    "the rewired pin link is restored");
  assert.deepEqual(readLinks(pageB), linksBefore, "the pin-link reference is restored");
});

test("attachment partial failures keep fields added earlier in the failed batch", async () => {
  edit.initializeAuthority();
  const a = await createNote({ body: "attachment add A", x: 10, y: 10 });
  const b = await createNote({ body: "attachment add B", x: 400, y: 10 });
  const pageA = containers.shared.pages.get(a.noteId);
  const pageB = containers.shared.pages.get(b.noteId);
  await pageA.update({ "system.attachment": { mainPinEnabled: true, pinStyle: "default" } });
  delete pageA.system.attachment.minorSnapRadius;
  assert.equal(Object.hasOwn(pageA.system.attachment, "minorSnapRadius"), false);
  const originalUpdate = pageB.update;
  pageB.update = async () => { throw new Error("forced attachment failure"); };
  let result;
  const originalError = console.error;
  console.error = () => {};
  try {
    result = await gmRequest({
      type: "setNoteAttachment", noteIds: [a.noteId, b.noteId], fields: { minorSnapRadius: 7 }
    });
  } finally {
    pageB.update = originalUpdate;
    console.error = originalError;
  }
  assert.equal(result.type, "noteAttachmentPartial");
  assert.deepEqual(result.applied, [a.noteId]);
  assert.equal(pageA.system.attachment.minorSnapRadius, 7,
    "direct partial writes never delete a newly added field back out");
});

test("extreme card coordinates are clamped and never produce a non-finite origin", async () => {
  edit.initializeAuthority();
  const a = await createNote({ body: "extreme", x: 10, y: 10 });
  // Keep these cards unassigned so arbitrary coordinates are allowed and only the numeric
  // clamp contract is under test.
  delete layoutPage.system.cards[a.noteId].boardId;
  await gmWrite({ type: "moveCard", noteId: a.noteId, x: 1e308, y: -1e308 });
  const card = layoutPage.system.cards[a.noteId];
  assert.equal(card.x, 1000000);
  assert.equal(card.y, -1000000);
  assert.ok(Math.abs(card.autoSizeOrigin.x) <= 1000000);
  assert.ok(Math.abs(card.autoSizeOrigin.y) <= 1000000);

  const b = await createNote({ body: "extreme group", x: 400, y: 10 });
  delete layoutPage.system.cards[b.noteId].boardId;
  await gmWrite({
    type: "moveCards",
    moves: [{ noteId: a.noteId, x: 1e307, y: 1e307 }, { noteId: b.noteId, x: -1e307, y: -1e307 }]
  });
  for (const id of [a.noteId, b.noteId]) {
    const moved = layoutPage.system.cards[id];
    assert.ok(Math.abs(moved.x) <= 1000000);
    assert.ok(Math.abs(moved.y) <= 1000000);
    assert.ok(Math.abs(moved.autoSizeOrigin.x) <= 1000000);
    assert.ok(Math.abs(moved.autoSizeOrigin.y) <= 1000000);
  }
});

test("a cosmetic link edit ignores unbounded client route anchors", async () => {
  edit.initializeAuthority();
  const a = await createNote({ body: "route A", x: 10, y: 10 });
  const b = await createNote({ body: "route B", x: 400, y: 10 });
  const leased = await createNote({ body: "route leased", x: 800, y: 10 });
  await gmWrite({
    type: "createLink", sourceId: a.noteId, targetId: b.noteId,
    sourcePoint: { x: 1, y: 0.5 }, targetAnchorId: "main"
  });
  const page = containers.shared.pages.get(a.noteId);
  const link = readLinks(page).find(item => item.targetId === b.noteId);
  const lease = grant(leased.noteId);
  assert.ok(lease.lease);
  const huge = Array.from({ length: 500 }, (_, index) => ({ noteId: leased.noteId, anchorId: `a${index}` }));
  const reply = await gmWrite({
    type: "updateLink", noteId: a.noteId, linkId: link.id,
    fields: { label: "cosmetic", routeAnchors: huge }
  });
  const updated = readLinks(containers.shared.pages.get(a.noteId))
    .find(item => item.id === link.id);
  assert.equal(updated.label, "cosmetic", "the cosmetic edit is not blocked by route input");
  assert.equal((updated.routeAnchors ?? []).length, 0, "client route anchors are ignored");
  release(leased.noteId);
  void reply;
});
