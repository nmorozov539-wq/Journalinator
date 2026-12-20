import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import {
  MODULE_ID, WRITE_MODE_DIRECT, WRITE_MODE_SETTING
} from "../scripts/store/write-mode.mjs";

const gm = makeUser("DirectStampGM0001", { isGM: true, name: "GM" });
const alice = makeUser("DirectStampAlice1", { name: "Alice" });
const env = installFoundry({ user: gm, users: [gm, alice] });
foundry.applications = {
  api: {
    DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null }
  }
};
const containers = await makeContainers(env);
await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
assert.equal((await reconcileDirectPermissions()).ok, true);
const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const { startAppearanceRuntime, disposeAppearanceRuntime } =
  await import("../scripts/appearance/runtime.mjs");
await startAppearanceRuntime();
const { createAppearanceBridge } = await import("../scripts/app/journal-app/appearance-bridge.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");

test.after(() => disposeAppearanceRuntime());

globalThis.game.user = alice;
gm.active = false;

const canvas = {
  rightInspector: { update() {}, ensureVisible() {} },
  isNoteLocked: () => false
};
let shortLeases = 0;
let editor = null;
const host = {
  _currentView: () => "shared",
  _sharedCanvas: () => canvas,
  _privateWorkspace: () => null,
  _sharedEditor: () => editor,
  _noteRecord: noteId => notesStore.getNote(noteId),
  _noteFor: noteId => notesStore.getNote(noteId),
  _noteLocked: () => false,
  _warnIncompatible() {},
  _warnLocked() {},
  async _withShortLease(noteId, action) {
    shortLeases += 1;
    const grant = await socket.requestEditReply({
      type: "beginNoteEdit", noteId, clientSessionId: "DirectStampShortLease"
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

async function createNote(body = "# Stamp target", x = 40, y = 60) {
  const reply = await socket.requestEditReply({
    type: "createNote",
    body,
    layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    x, y, requestEdit: false
  });
  assert.equal(reply.type, "noteCreated");
  return reply.noteId;
}

const storedStamp = noteId => notesStore.getNote(noteId)?.system?.appearance?.values?.stamp ?? null;
const layout = () => containers.shared.pages.get(containers.ids.layoutPage);

async function quietly(action) {
  const original = console.error;
  console.error = () => {};
  try { return await action(); } finally { console.error = original; }
}

test("direct shared stamp writes persist through the leased note writer without a relay", async () => {
  const noteId = await createNote();
  const page = notesStore.getNote(noteId);
  const revisionBefore = page.system.revision;
  const bodyBefore = page.system.body;
  const directHistoryBefore = structuredClone(page.system.directHistory ?? null);
  const socketsBefore = env.socketLog.length;
  const warningsBefore = env.notifications.length;

  const result = await bridge.updateStampAppearance(noteId, {
    enabled: true,
    definitionId: "journalinator:stamp-skull",
    ink: { type: "literal", value: "#b85347" },
    size: 108
  });

  assert.equal(result, true, "a shared stamp control succeeds in direct mode");
  assert.equal(storedStamp(noteId).enabled, true);
  assert.equal(storedStamp(noteId).definitionId, "journalinator:stamp-skull");
  assert.equal(storedStamp(noteId).size, 108);
  assert.equal(shortLeases, 1, "the selected note uses one short direct lease");
  assert.equal(page.system.revision, revisionBefore, "styling never bumps the body revision");
  assert.equal(page.system.body, bodyBefore, "stamp styling never touches note text");
  assert.deepEqual(page.system.directHistory ?? null, directHistoryBefore,
    "stamp styling never changes text history");
  assert.equal(env.socketLog.slice(socketsBefore)
    .filter(entry => entry.message?.type !== "directEditSession").length, 0,
  "no relay request is sent");
  assert.equal(env.notifications.slice(warningsBefore)
    .some(([level, text]) => level === "warn" && /not available/i.test(text)), false,
  "a supported stamp action never shows the generic unavailable warning");
});

test("shared stamp writes borrow the open editor lease and remove legacy labels after success", async () => {
  const noteId = await createNote("# Editor stamp target", 120, 140);
  const grant = await socket.requestEditReply({
    type: "beginNoteEdit", noteId, clientSessionId: "DirectStampEditorLease"
  });
  assert.equal(grant.type, "noteEditGranted");
  editor = { noteId, appearanceLease: grant.lease, isEditing: () => true };
  const leasesBefore = shortLeases;
  try {
    assert.equal(await bridge.updateStampAppearance(noteId, {
      enabled: true,
      definitionId: "journalinator:stamp-compass",
      ink: { type: "literal", value: "#c79848" },
      size: 160
    }), true);
    assert.equal(shortLeases, leasesBefore, "the open editor lease is reused");
    assert.equal(storedStamp(noteId).definitionId, "journalinator:stamp-compass");
    assert.equal(storedStamp(noteId).size, 160);
  } finally {
    editor = null;
    await socket.requestEditReply({ type: "endNoteEdit", noteId, lease: grant.lease });
  }

  await layout().update({
    "system.labels.legacyStamp": {
      noteId, stamp: "skull", corner: "top-right", color: "#b85347"
    }
  });
  assert.equal(await bridge.updateStampAppearance(noteId, {
    enabled: false,
    definitionId: null,
    ink: { type: "literal", value: "#b85347" },
    size: 108
  }, { legacyLabelId: "legacyStamp" }), true);
  assert.equal(storedStamp(noteId).enabled, false);
  assert.equal(Object.hasOwn(layout().system.labels, "legacyStamp"), false,
    "legacy cleanup removes the label only after the disabled stamp landed");
});

test("a failed shared stamp write leaves legacy labels and stored appearance untouched", async () => {
  const noteId = await createNote("# Failed stamp target", 180, 220);
  await layout().update({
    "system.labels.keepLegacy": {
      noteId, stamp: "skull", corner: "top-left", color: "#b85347"
    }
  });
  const page = notesStore.getNote(noteId);
  const originalUpdate = page.update;
  page.update = async () => { throw new Error("disk write failed"); };
  try {
    const result = await quietly(() => bridge.updateStampAppearance(noteId, {
      enabled: true,
      definitionId: "journalinator:stamp-skull",
      ink: { type: "literal", value: "#b85347" },
      size: 108
    }, { legacyLabelId: "keepLegacy" }));
    assert.equal(result, false);
  } finally {
    page.update = originalUpdate;
  }
  assert.equal(storedStamp(noteId), null);
  assert.ok(layout().system.labels.keepLegacy,
    "the legacy label remains when the canonical write failed");
});
