/**
 * Round 47b: documented shared appearance Undo/Redo through direct canvas history.
 *
 * Drives the real appearance bridge and public facade against fake Foundry documents and checks
 * narrow replay, grouped gestures, inheritance, revisions, locks, lost ownership and peer
 * conflicts. Private workspaces are intentionally untouched by these shared tests.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID } from "../scripts/store/write-mode.mjs";
import { readLinks } from "../scripts/board/link-store.mjs";
import {
  clearDirectHistory, directHistoryState, replayDirectHistory
} from "../scripts/direct-history.mjs";

const gm = makeUser("Round47bGm0000001", { isGM: true, name: "GM" });
const alice = makeUser("Round47bAlice001", { name: "Alice" });
const bob = makeUser("Round47bBob00001", { name: "Bob" });
const env = installFoundry({ user: gm, users: [gm, alice, bob], worldId: "round47b-world" });
foundry.applications = {
  api: {
    DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null }
  }
};
const containers = await makeContainers(env);
await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", true);
assert.equal((await reconcileDirectPermissions()).ok, true);

const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const { startAppearanceRuntime, disposeAppearanceRuntime } =
  await import("../scripts/appearance/runtime.mjs");
await startAppearanceRuntime();
const { createAppearanceBridge } = await import("../scripts/app/journal-app/appearance-bridge.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { grantLease, releaseLease } = await import("../scripts/edit-session.mjs");
const { receiveDirectEditSession, resetDirectEditorForTests } =
  await import("../scripts/socket/direct-editor.mjs");

test.after(() => disposeAppearanceRuntime());

globalThis.game.user = alice;
gm.active = false;
resetDirectEditorForTests();

const SKIN = {
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
};

let shortLeases = 0;
let editor = null;
const canvas = {
  rightInspector: { update() {}, ensureVisible() {} },
  readOnly: false,
  root: { isConnected: false },
  isNoteLocked: () => false
};
const host = {
  _currentView: () => "shared",
  _sharedCanvas: () => canvas,
  _privateWorkspace: () => null,
  _sharedEditor: () => editor,
  _sharedWritable: () => true,
  _noteRecord: noteId => notesStore.getNote(noteId),
  _noteFor: noteId => notesStore.getNote(noteId),
  _noteLocked: () => false,
  _warnIncompatible() {},
  _warnLocked() {},
  _refreshBoard() {},
  _syncSelectionControls() {},
  async _withShortLease(noteId, action) {
    shortLeases += 1;
    const grant = await socket.requestEditReply({
      type: "beginNoteEdit", noteId, clientSessionId: `R47bShortLease${shortLeases}`
    });
    if (grant?.type !== "noteEditGranted" || !grant.lease) return null;
    try {
      return await action(grant.lease);
    } finally {
      await socket.requestEditReply({ type: "endNoteEdit", noteId, lease: grant.lease });
    }
  }
};
const bridge = createAppearanceBridge(host);
const api = game.journalinator.appearance;
const layout = () => containers.shared.pages.get(containers.ids.layoutPage);
const notePage = id => containers.shared.pages.get(id);
const shared = containers.shared;

let created = 0;
async function createNote(body = "# Appearance history", x = 40, y = 60) {
  created += 1;
  const reply = await socket.requestEditReply({
    type: "createNote", body, layout: "plain", skin: { ...SKIN }, x, y,
    requestId: `R47bCreate${String(created).padStart(4, "0")}`
  });
  assert.equal(reply.type, "noteCreated", JSON.stringify(reply));
  clearDirectHistory({ userId: alice.id, shared });
  return reply.noteId;
}

const resetHistory = () => {
  clearDirectHistory({ userId: alice.id, shared });
};
let notices = [];
const undo = () => replayDirectHistory("undo", {
  userId: alice.id, shared, notify: message => notices.push(message)
});
const redo = () => replayDirectHistory("redo", {
  userId: alice.id, shared, notify: message => notices.push(message)
});
const state = () => directHistoryState({ userId: alice.id, shared });

async function quietly(action) {
  const original = console.error;
  console.error = () => {};
  try { return await action(); } finally { console.error = original; }
}

test("ctrl-Z after an unrelated move undoes note text appearance first, then redo restores it", async () => {
  const noteId = await createNote("# Styled note\n\nBody text", 80, 90);
  const page = notePage(noteId);
  const bodyBefore = page.system.body;
  const revisionBefore = page.system.revision;
  await socket.requestWrite({ type: "moveCard", noteId, x: 180, y: 190 });
  assert.equal(layout().system.cards[noteId].x, 180);

  const group = {};
  assert.equal(await bridge.updateNoteAppearance([noteId], {
    note: { material: { font: "serif" } }
  }, { historyGroup: group }), true);
  const stored = page.system.appearance;
  assert.equal(stored.values.note.material.font, "serif");
  assert.equal(stored.revision, 1);
  assert.equal(page.system.body, bodyBefore);
  assert.equal(page.system.revision, revisionBefore, "appearance never changes note text revision");

  const updates = [];
  const originalUpdate = page.update.bind(page);
  page.update = async changes => {
    updates.push(structuredClone(changes));
    return originalUpdate(changes);
  };
  try {
    assert.equal(await undo(), true, "the newest appearance write is the first undo step");
  } finally {
    page.update = originalUpdate;
  }
  assert.equal(page.system.appearance.values.note, undefined,
    "undo restores inherited text appearance");
  assert.deepEqual(page.system.appearance.values, {}, "empty envelope restores inheritance");
  assert.equal(page.system.appearance.revision, 2, "live revision increases on replay");
  assert.equal(page.system.appearance.lastWrite, null, "replay receipt is discarded");
  assert.equal(layout().system.cards[noteId].x, 180, "the unrelated earlier move remains applied");
  assert.equal(page.system.body, bodyBefore, "Markdown text is never restored by canvas Undo");
  assert.equal(page.system.revision, revisionBefore);
  assert.deepEqual(updates.map(changes => Object.keys(changes).sort()), [[
    "system.appearance.lastWrite", "system.appearance.revision",
    "system.appearance.values.-=note"
  ].sort()], "undo writes only the keyed appearance delta");

  assert.equal(await redo(), true);
  assert.equal(page.system.appearance.values.note.material.font, "serif");
  assert.equal(page.system.appearance.revision, 3);
  assert.equal(page.system.appearance.lastWrite, null);
  assert.equal(layout().system.cards[noteId].x, 180);

  // The move is a separate earlier chronological step.
  assert.equal(await undo(), true);
  assert.equal(page.system.appearance.values.note, undefined);
  assert.equal(await undo(), true);
  assert.equal(layout().system.cards[noteId].x, 80);
});

test("stamp and legacy-stamp cleanup are one grouped appearance Undo step", async () => {
  const noteId = await createNote("# Stamped note", 120, 130);
  const page = notePage(noteId);
  await layout().update({
    "system.labels.legacyStamp": {
      noteId, stamp: "skull", corner: "top-right", color: "#b85347"
    }
  });
  resetHistory();
  assert.equal(await bridge.updateStampAppearance(noteId, {
    enabled: true,
    definitionId: "journalinator:stamp-skull",
    ink: { type: "literal", value: "#b85347" },
    size: 108
  }, { legacyLabelId: "legacyStamp" }), true);
  assert.equal(page.system.appearance.values.stamp.definitionId, "journalinator:stamp-skull");
  assert.equal(Object.hasOwn(layout().system.labels, "legacyStamp"), false);

  assert.equal(await undo(), true, "one Undo restores both the stamp and its legacy label");
  assert.equal(page.system.appearance.values.stamp, undefined);
  assert.equal(layout().system.labels.legacyStamp.stamp, "skull");
  assert.equal(state().canUndo, false, "the grouped stamp gesture is one entry");

  assert.equal(await redo(), true);
  assert.equal(page.system.appearance.values.stamp.definitionId, "journalinator:stamp-skull");
  assert.equal(Object.hasOwn(layout().system.labels, "legacyStamp"), false);
  assert.equal(page.system.appearance.revision, 3);
});

test("link thread slider frames share one Undo group and preserve link fields and text", async () => {
  const source = await createNote("# Link source", 200, 220);
  const target = await createNote("# Link target", 400, 220);
  const reply = await socket.requestEditReply({
    type: "createLink", sourceId: source, targetId: target,
    sourceAnchorId: "main", targetAnchorId: "main", requestId: "R47bCreateLink01"
  });
  assert.equal(reply?.applied, true, JSON.stringify(reply));
  const page = notePage(source);
  const link = readLinks(page).find(entry => entry.targetId === target);
  assert.ok(link);
  resetHistory();

  const gesture = {};
  assert.equal((await bridge.updateLinkAppearance(
    { noteId: source, linkId: link.id, historyGroup: gesture }, { thickness: 3.4 }
  )).ok, true);
  assert.equal((await bridge.updateLinkAppearance(
    { noteId: source, linkId: link.id, historyGroup: gesture }, { thickness: 4.2, hang: 0.16 }
  )).ok, true);
  assert.equal(readLinks(page).find(entry => entry.id === link.id)
    .appearance.values.link.thickness, 4.2);
  assert.equal(readLinks(page).find(entry => entry.id === link.id)
    .appearance.values.link.hang, 0.16);
  assert.equal(page.system.body, "# Link source");

  assert.equal(await undo(), true, "the whole slider gesture is one step");
  assert.equal(readLinks(page).find(entry => entry.id === link.id)
    .appearance.values.link, undefined);
  assert.equal(readLinks(page).find(entry => entry.id === link.id).targetId, target,
    "the link object and its fields survive appearance undo");
  assert.equal(layout().system.cards[source].x, 200);
  assert.equal(state().canUndo, false);

  assert.equal(await redo(), true);
  assert.equal(readLinks(page).find(entry => entry.id === link.id)
    .appearance.values.link.thickness, 4.2);
  assert.equal(readLinks(page).find(entry => entry.id === link.id)
    .appearance.values.link.hang, 0.16);
  assert.equal(page.system.body, "# Link source");
  assert.equal(page.system.revision, 0);
});

test("pin, anchor and pin-link appearance share history; a multi-pin gesture is one step", async () => {
  const noteId = await createNote("# Pin host", 300, 320);
  const layoutPage = layout();
  layoutPage.system.cards[noteId].anchors.minorA = {
    kind: "minor", x: 0.25, y: 0.25, createdBy: alice.id, appearance: null
  };
  layoutPage.system.pins.pinA = { x: 500, y: 300, noteId: "", isDefault: false, appearance: null };
  layoutPage.system.pins.pinB = { x: 600, y: 300, noteId: "", isDefault: false, appearance: null };
  layoutPage.system.pinLinks.linkA = {
    source: `n:${noteId}:main`, target: "p:pinA", appearance: null
  };
  resetHistory();

  assert.equal(await bridge.updatePinAppearanceBatch([
    { attached: true, noteId, anchorId: "minorA" },
    { attached: false, pinId: "pinA" }
  ], { definitionId: "journalinator:pin-brass", playerId: null }), true);
  assert.equal(layoutPage.system.cards[noteId].anchors.minorA.appearance.values.pin.definitionId,
    "journalinator:pin-brass");
  assert.equal(layoutPage.system.pins.pinA.appearance.values.pin.definitionId,
    "journalinator:pin-brass");
  assert.equal(await undo(), true, "one batch Undo restores every selected pin appearance");
  assert.equal(layoutPage.system.cards[noteId].anchors.minorA.appearance.values.pin, undefined);
  assert.equal(layoutPage.system.pins.pinA.appearance.values.pin, undefined);
  assert.equal(state().canUndo, false);
  assert.equal(await redo(), true);
  assert.equal(layoutPage.system.cards[noteId].anchors.minorA.appearance.values.pin.definitionId,
    "journalinator:pin-brass");

  resetHistory();
  const linkResult = await bridge.updateLinkAppearance(
    { boardPin: true, linkId: "linkA" }, { thickness: 3.1 }
  );
  assert.equal(linkResult.ok, true);
  assert.equal(layoutPage.system.pinLinks.linkA.appearance.values.link.thickness, 3.1);
  assert.equal(await undo(), true);
  assert.equal(layoutPage.system.pinLinks.linkA.appearance.values.link, undefined);
  assert.equal(layoutPage.system.pinLinks.linkA.source, `n:${noteId}:main`);
  assert.equal(pageNoteStillIntact(noteId), true);

  assert.equal(await redo(), true);
  assert.equal(layoutPage.system.pinLinks.linkA.appearance.values.link.thickness, 3.1);
});

function pageNoteStillIntact(noteId) {
  return notePage(noteId)?.system?.body === "# Pin host";
}

test("legacy saveNoteAppearance layout and skin stay reversible without touching text or revision", async () => {
  const noteId = await createNote("# Legacy skin", 150, 160);
  const page = notePage(noteId);
  const before = structuredClone({
    layout: page.system.layout,
    skin: page.system.skin,
    body: page.system.body,
    revision: page.system.revision
  });
  resetHistory();
  const grant = await socket.requestEditReply({
    type: "beginNoteEdit", noteId, clientSessionId: "R47bLegacySkinEdit"
  });
  assert.equal(grant.type, "noteEditGranted");
  let reply;
  try {
    reply = await socket.requestEditReply({
      type: "saveNoteAppearance",
      noteId,
      lease: grant.lease,
      layout: "profile",
      skin: {
        paper: "parchment", font: "serif", torn: true,
        backgroundImage: "modules/fvtt-journalinator/assets/stylized/cork.svg",
        tiltSeed: 7
      }
    });
  } finally {
    await socket.requestEditReply({ type: "endNoteEdit", noteId, lease: grant.lease });
  }
  assert.equal(reply.type, "noteAppearanceAck");
  assert.equal(state().canUndo, true);
  assert.equal(await undo(), true);
  assert.deepEqual({
    layout: page.system.layout,
    skin: page.system.skin,
    body: page.system.body,
    revision: page.system.revision
  }, before);
  assert.equal(await redo(), true);
  assert.equal(page.system.layout, "profile");
  assert.equal(page.system.skin.paper, "parchment");
  assert.equal(page.system.skin.font, "serif");
  assert.equal(page.system.skin.torn, true);
});

test("public facade shared writes enter the same direct history and restore inheritance", async () => {
  const noteId = await createNote("# Public facade note", 180, 190);
  const page = notePage(noteId);
  resetHistory();
  const target = { kind: "note", board: "shared", noteId };
  const grant = await socket.requestEditReply({
    type: "beginNoteEdit", noteId, clientSessionId: "R47bPublicNoteLease"
  });
  assert.equal(grant.type, "noteEditGranted");
  try {
    const applied = await api.settings.apply({
      target,
      expectedRevision: 0,
      lease: grant.lease,
      patch: { set: { note: { material: { font: "handwritten" } } }, unset: [] }
    });
    assert.equal(applied.ok, true, JSON.stringify(applied.error));
  } finally {
    await socket.requestEditReply({ type: "endNoteEdit", noteId, lease: grant.lease });
  }
  assert.equal(page.system.appearance.values.note.material.font, "handwritten");
  assert.equal(await undo(), true);
  assert.deepEqual(page.system.appearance.values, {});
  assert.equal(page.system.appearance.revision, 2);
  assert.equal(await redo(), true);
  assert.equal(page.system.appearance.values.note.material.font, "handwritten");

  // Pin-link through the public facade is also a reversible target.
  const noteB = await createNote("# Public pin link host", 480, 190);
  const layoutPage = layout();
  layoutPage.system.pins.publicPin = {
    x: 700, y: 190, noteId: "", isDefault: false, appearance: null
  };
  layoutPage.system.pinLinks.publicPinLink = {
    source: `n:${noteB}:main`, target: "p:publicPin", appearance: null
  };
  resetHistory();
  const pinLink = await api.settings.apply({
    target: { kind: "pin-link", board: "shared", linkId: "publicPinLink" },
    expectedRevision: 0,
    patch: { set: { link: { thickness: 3.6 } }, unset: [] }
  });
  assert.equal(pinLink.ok, true, JSON.stringify(pinLink.error));
  assert.equal(layoutPage.system.pinLinks.publicPinLink.appearance.values.link.thickness, 3.6);
  assert.equal(await undo(), true);
  assert.deepEqual(layoutPage.system.pinLinks.publicPinLink.appearance.values, {});
  assert.equal(await redo(), true);
  assert.equal(layoutPage.system.pinLinks.publicPinLink.appearance.values.link.thickness, 3.6);
});

test("noops and failed shared appearance writes create no history entries", async () => {
  const noteId = await createNote("# No-op note", 210, 220);
  const page = notePage(noteId);
  resetHistory();
  assert.equal(await bridge.updateNoteAppearance([noteId], {
    note: { material: { font: "serif" } }
  }), true);
  assert.equal(state().canUndo, true);
  assert.equal(await bridge.updateNoteAppearance([noteId], {
    note: { material: { font: "serif" } }
  }), true, "same-value write is acknowledged");
  assert.equal(await undo(), true);
  assert.equal(state().canUndo, false, "the no-op did not add a duplicate step");

  resetHistory();
  const originalUpdate = page.update;
  page.update = async () => { throw new Error("disk write failed"); };
  try {
    const failed = await quietly(() => bridge.updateNoteAppearance([noteId], {
      note: { material: { font: "display" } }
    }));
    assert.equal(failed, false);
  } finally {
    page.update = originalUpdate;
  }
  assert.equal(state().canUndo, false);
  assert.equal(state().canRedo, false);
  assert.equal(page.system.appearance.values.note, undefined);
  assert.equal(page.system.appearance.revision, 2);

  const layoutPage = layout();
  const beforeLayout = structuredClone(layoutPage.system);
  resetHistory();
  const grant = await socket.requestEditReply({
    type: "beginNoteEdit", noteId, clientSessionId: "R47bNoopSkin"
  });
  try {
    const unchanged = await socket.requestEditReply({
      type: "saveNoteAppearance", noteId, lease: grant.lease,
      layout: "plain", skin: { ...page.system.skin }
    });
    assert.equal(unchanged.type, "noteAppearanceAck");
  } finally {
    await socket.requestEditReply({ type: "endNoteEdit", noteId, lease: grant.lease });
  }
  assert.equal(state().canUndo, false, "an unchanged skin write creates no history step");
  assert.equal(layoutPage.system.appearance, beforeLayout.appearance);
});

test("shared appearance replay refuses locks, lost ownership and same-target peer conflicts", async () => {
  const noteId = await createNote("# Conflict note", 240, 250);
  const page = notePage(noteId);
  resetHistory();
  assert.equal(await bridge.updateNoteAppearance([noteId], {
    note: { material: { font: "serif" } }
  }), true);

  // Another editor's lock refuses replay and retains the step for retry.
  const held = grantLease({
    noteId, userId: bob.id, clientSessionId: "R47bForeignLock"
  });
  notices = [];
  try {
    assert.equal(await undo(), false);
    assert.equal(page.system.appearance.values.note.material.font, "serif");
    assert.equal(state().canUndo, true);
    assert.ok(notices.some(message => /editing/i.test(message)));
  } finally {
    releaseLease(held.lease);
  }

  // A live direct editor peer also blocks replay.
  const token = "b".repeat(32);
  const peer = { noteId, userId: bob.id, clientSessionId: "R47bPeerEdit", token };
  receiveDirectEditSession({ type: "directEditSession", action: "active", ...peer }, bob.id);
  try {
    assert.equal(await undo(), false);
    assert.equal(state().canUndo, true);
  } finally {
    receiveDirectEditSession({ type: "directEditSession", action: "release", ...peer }, bob.id);
  }

  // Lost shared write permission/ownership refuses replay without consuming the step.
  await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", false);
  try {
    assert.equal(await undo(), false);
    assert.equal(page.system.appearance.values.note.material.font, "serif");
    assert.equal(state().canUndo, true);
  } finally {
    await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", true);
  }

  // A peer changing another field on the same page survives a successful appearance undo.
  await page.update({ "system.body": "# Peer text", "system.revision": 9 });
  assert.equal(await undo(), true);
  assert.equal(page.system.appearance.values.note, undefined);
  assert.equal(page.system.body, "# Peer text");
  assert.equal(page.system.revision, 9);
  assert.equal(await redo(), true);

  // A peer changing the same appearance target refuses the replay and preserves the peer value.
  await page.update({
    "system.appearance.values.note.material.font": "display",
    "system.appearance.revision": 4,
    "system.appearance.lastWrite": { requestId: "R47bPeerWrite", actorId: bob.id }
  });
  notices = [];
  assert.equal(await undo(), false, "a later same-target appearance change refuses the whole step");
  assert.equal(page.system.appearance.values.note.material.font, "display");
  assert.equal(state().canUndo, true);
  assert.ok(notices.some(message => /Undo\/Redo skipped/.test(message)));

  // Restoring the recorded value lets the same step retry cleanly.
  await page.update({
    "system.appearance.values.note.material.font": "serif",
    "system.appearance.revision": 5
  });
  assert.equal(await undo(), true);
  assert.equal(page.system.appearance.values.note, undefined);
  assert.equal(page.system.appearance.revision, 6);
});

test("bridge multi-note layout/skin writes are one grouped step and retry after interruption", async () => {
  const first = await createNote("# Bridge skin A", 280, 290);
  const second = await createNote("# Bridge skin B", 380, 290);
  const pageA = notePage(first);
  const pageB = notePage(second);
  const beforeA = structuredClone({ layout: pageA.system.layout, skin: pageA.system.skin });
  const beforeB = structuredClone({ layout: pageB.system.layout, skin: pageB.system.skin });
  resetHistory();
  assert.equal(await bridge.applyAppearance([first, second], {
    layout: "profile", paper: "parchment", font: "serif", torn: true
  }), true);
  assert.equal(pageA.system.layout, "profile");
  assert.equal(pageB.system.layout, "profile");
  assert.equal(pageA.system.skin.paper, "parchment");
  assert.equal(pageB.system.skin.paper, "parchment");
  assert.equal(state().canUndo, true);

  const originalUpdateB = pageB.update;
  let failB = true;
  pageB.update = async changes => {
    if (failB) throw new Error("injected second-note failure");
    return originalUpdateB(changes);
  };
  try {
    assert.equal(await undo(), false, "a partial multi-page undo keeps the step for retry");
  } finally {
    pageB.update = originalUpdateB;
  }
  // The first note may already have restored before the second failed; the retry converges.
  assert.equal(await undo(), true, "the retry applies only the missing page delta");
  assert.equal(state().canUndo, false);
  assert.deepEqual({ layout: pageA.system.layout, skin: pageA.system.skin }, beforeA);
  assert.deepEqual({ layout: pageB.system.layout, skin: pageB.system.skin }, beforeB);
  assert.equal(pageA.system.body, "# Bridge skin A");
  assert.equal(pageB.system.body, "# Bridge skin B");
  assert.equal(await redo(), true);
  assert.equal(pageA.system.layout, "profile");
  assert.equal(pageB.system.layout, "profile");
});

test("GM shared background writes are reversible through the same layout history", async () => {
  const previousUser = game.user;
  game.user = gm;
  try {
    resetHistory();
    const applied = await api.settings.apply({
      target: { kind: "shared-background" },
      expectedRevision: 0,
      patch: { set: { background: { color: { type: "literal", value: "#123456" } } }, unset: [] }
    });
    assert.equal(applied.ok, true, JSON.stringify(applied.error));
    assert.equal(layout().system.appearance.values.background.color.value, "#123456");
    const undoGm = () => replayDirectHistory("undo", {
      userId: gm.id, shared, notify: message => notices.push(message)
    });
    const redoGm = () => replayDirectHistory("redo", {
      userId: gm.id, shared, notify: message => notices.push(message)
    });
    assert.equal(await undoGm(), true);
    assert.deepEqual(layout().system.appearance.values, {});
    assert.equal(layout().system.appearance.revision, 2);
    assert.equal(await redoGm(), true);
    assert.equal(layout().system.appearance.values.background.color.value, "#123456");
  } finally {
    game.user = previousUser;
  }
});

test("multi-note appearance selection writes are one undo step", async () => {
  const first = await createNote("# First selected", 260, 270);
  const second = await createNote("# Second selected", 360, 270);
  const pageA = notePage(first);
  const pageB = notePage(second);
  resetHistory();
  assert.equal(await bridge.updateNoteAppearance([first, second], {
    note: { material: { ink: { type: "literal", value: "#112233" } } }
  }), true);
  assert.equal(pageA.system.appearance.values.note.material.ink.value, "#112233");
  assert.equal(pageB.system.appearance.values.note.material.ink.value, "#112233");
  assert.equal(await undo(), true);
  assert.deepEqual(pageA.system.appearance.values, {});
  assert.deepEqual(pageB.system.appearance.values, {});
  assert.equal(state().canUndo, false);
  assert.equal(await redo(), true);
  assert.equal(pageA.system.appearance.values.note.material.ink.value, "#112233");
  assert.equal(pageB.system.appearance.values.note.material.ink.value, "#112233");
});
